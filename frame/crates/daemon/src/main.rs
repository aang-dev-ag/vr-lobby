//! `vr-lobby-daemon`: persistent background networking, spatial voice, and
//! PipeWire per-game voice handoff daemon for Valve Steam Frame.
//!
//! Survives `vr-lobby-xr` exiting when a VR game launches so lobby voice stays
//! alive for games without native voice chat and auto-disables when a game opens
//! the microphone.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use clap::Parser;
use tokio::io::AsyncWriteExt;
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;
use vr_lobby_avatar::{FaceDriver, MinimalDspFaceDriver};
use vr_lobby_net::webrtc::spawn_webrtc_peer;
use vr_lobby_net::{
    clear_stored_lobby, default_lobby_store_path, parse_invite, read_stored_lobby,
    role_for_invite, start_tailcat_guest, start_tailcat_host, Role, SignalingHandle, WebRtcConfig,
    WebRtcEvent,
};
use vr_lobby_proto::ipc::{
    decode_sidecar_to_daemon, decode_xr_to_daemon, default_daemon_sock_path,
    default_moonlight_sock_path, encode_daemon_to_sidecar, encode_daemon_to_xr,
    read_ipc_frame_async, DaemonToSidecar, DaemonToXr, LocalFacePayload, ProtocolNoticePayload,
    SessionStatusPayload, SidecarToDaemon, XrToDaemon,
};
use vr_lobby_proto::{
    decode_avatar_packet, decode_eye_gaze_deg, encode_avatar_packet, pack_blink_flags,
    parse_world_message, ControlMessage, IceServer, IceUrls, LobbyLayout, ParsedWorldMessage,
    Platform, RoomToolKind, WorldStore, AVATAR_FLAG_HAS_EYE_GAZE, AVATAR_FLAG_HAS_FACE,
    AVATAR_FLAG_SPEAKING,
};
use vr_lobby_voice::{
    default_handoff_config_path, load_or_create_handoff_config, start_pipewire_worker,
    HandoffState, OpusDecoder, OpusEncoder, PwEvent, SpatialPlayback, OPUS_FRAME_SAMPLES,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LocalShareSource {
    None,
    SteamUi,
    Moonlight,
}

#[derive(Parser, Debug)]
#[command(name = "vr-lobby-daemon")]
struct Args {
    #[arg(long)]
    host: bool,
    #[arg(long)]
    join: Option<String>,
    #[arg(long, default_value = "Steam Frame")]
    name: String,
    #[arg(long)]
    reset_link: bool,
    #[arg(long)]
    sock: Option<PathBuf>,
    #[arg(long)]
    moonlight_sock: Option<PathBuf>,
    #[arg(long)]
    turn_url: Option<String>,
    #[arg(long)]
    turn_user: Option<String>,
    #[arg(long)]
    turn_pass: Option<String>,
    #[arg(long)]
    no_mic: bool,
    #[arg(long)]
    self_check: bool,
}

fn build_ice_servers(args: &Args) -> Vec<IceServer> {
    let mut servers = vec![IceServer {
        urls: IceUrls::Multiple(vec![
            "stun:stun.cloudflare.com:3478".into(),
            "stun:stun.l.google.com:19302".into(),
        ]),
        username: None,
        credential: None,
    }];
    if let Some(ref url) = args.turn_url {
        servers.push(IceServer {
            urls: IceUrls::Single(url.clone()),
            username: args.turn_user.clone(),
            credential: args.turn_pass.clone(),
        });
    }
    servers
}

#[tokio::main]
async fn main() -> Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let args = Args::parse();

    let store_path = default_lobby_store_path();
    if args.reset_link {
        clear_stored_lobby(&store_path)?;
        log::info!("Cleared stored lobby key at {}", store_path.display());
    }

    let role = if let Some(ref raw_join) = args.join {
        let invite = parse_invite(raw_join).context("invalid --join invite URL/address")?;
        let stored = read_stored_lobby(&store_path);
        role_for_invite(&invite, stored.as_ref())
    } else {
        Role::Host
    };
    let sock_path = args.sock.clone().unwrap_or_else(default_daemon_sock_path);
    let moonlight_sock_path = args
        .moonlight_sock
        .clone()
        .unwrap_or_else(default_moonlight_sock_path);

    // Initialize PipeWire worker (AEC metadata check + per-game handoff watcher + optional mic capture).
    let handoff_cfg = load_or_create_handoff_config(&default_handoff_config_path());
    let (mut pw_worker, pw_rx_std) = start_pipewire_worker(handoff_cfg, !args.no_mic);
    let (pw_tx, mut pw_rx) = mpsc::channel::<PwEvent>(64);
    std::thread::Builder::new()
        .name("vr-lobby-pw-bridge".into())
        .spawn(move || {
            while let Ok(ev) = pw_rx_std.recv() {
                let _ = pw_tx.try_send(ev);
            }
        })?;

    // Initialize NEON libopus + OpenAL Soft HRTF.
    let mut opus_enc = OpusEncoder::new_voip(40_000).context("creating Opus encoder")?;
    let mut opus_dec = OpusDecoder::new().context("creating Opus decoder")?;
    let mut playback = match SpatialPlayback::open() {
        Ok(p) => {
            log::info!(
                "OpenAL Soft opened (hrtf_status={}, hrtf_enabled={})",
                p.hrtf_status,
                p.hrtf_enabled()
            );
            Some(p)
        }
        Err(e) => {
            log::warn!("OpenAL Soft unavailable ({e}); continuing without spatial playback");
            None
        }
    };

    // Start tailcat-rs signaling.
    let (sig_tx, sig_rx) = mpsc::channel(64);
    let signaling = if role == Role::Host {
        let h = start_tailcat_host(&store_path, None, sig_tx).await?;
        Arc::new(SignalingHandle::Tailcat(Box::new(h)))
    } else {
        let invite = parse_invite(args.join.as_deref().unwrap()).unwrap();
        let h = start_tailcat_guest(&invite, None, sig_tx).await?;
        Arc::new(SignalingHandle::Tailcat(Box::new(h)))
    };

    println!("vr-lobby-daemon role={} invite={}", role.as_str(), signaling.invite_addr());

    if args.self_check {
        let mut aec_seen = false;
        let mut aec_active = None;
        let mut handoff_paused = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline && !aec_seen {
            tokio::select! {
                Some(ev) = pw_rx.recv() => match ev {
                    PwEvent::AecUpdated { system_aec_active, settings, post_open_verified } => {
                        aec_seen = true;
                        aec_active = Some((system_aec_active, settings, post_open_verified));
                    }
                    PwEvent::HandoffChanged(st) => {
                        handoff_paused = st.paused;
                    }
                    PwEvent::Status(s) => log::info!("self-check pw: {s}"),
                    PwEvent::MicFrame(_) => {}
                },
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
        }
        println!(
            "SELF_CHECK OK role={} store={} addr_len={} hrtf_enabled={} aec={:?} handoff_paused={}",
            role.as_str(),
            store_path.display(),
            signaling.invite_addr().len(),
            playback.as_ref().is_some_and(SpatialPlayback::hrtf_enabled),
            aec_active,
            handoff_paused
        );
        signaling.close().await;
        pw_worker.stop();
        return Ok(());
    }

    // Start str0m WebRTC peer.
    let mut rtc_cfg = WebRtcConfig::new(role, args.name.clone());
    rtc_cfg.platform = Platform::SteamFrame;
    rtc_cfg.ice_servers = build_ice_servers(&args);
    let (webrtc_ev_tx, mut webrtc_ev_rx) = mpsc::channel(256);
    let webrtc = spawn_webrtc_peer(rtc_cfg, Arc::clone(&signaling), sig_rx, webrtc_ev_tx).await?;

    // Listen on Unix domain socket for vr-lobby-xr (reconnections allowed across game launches).
    if sock_path.exists() {
        let _ = std::fs::remove_file(&sock_path);
    }
    if let Some(parent) = sock_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let listener = UnixListener::bind(&sock_path)
        .with_context(|| format!("binding daemon socket {}", sock_path.display()))?;
    log::info!("Listening for vr-lobby-xr on {}", sock_path.display());

    // Listen on a separate Unix domain socket for the standalone GPLv3 vr-lobby-moonlight sidecar.
    if moonlight_sock_path.exists() {
        let _ = std::fs::remove_file(&moonlight_sock_path);
    }
    if let Some(parent) = moonlight_sock_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let moonlight_listener = UnixListener::bind(&moonlight_sock_path)
        .with_context(|| format!("binding moonlight sidecar socket {}", moonlight_sock_path.display()))?;
    log::info!(
        "Listening for vr-lobby-moonlight sidecar on {}",
        moonlight_sock_path.display()
    );

    let (xr_in_tx, mut xr_in_rx) = mpsc::channel::<XrToDaemon>(128);
    let (xr_out_tx_slot, mut xr_out_rx) = mpsc::channel::<mpsc::Sender<Vec<u8>>>(4);
    let (xr_disc_tx, mut xr_disc_rx) = mpsc::channel::<()>(4);

    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    log::info!("vr-lobby-xr connected");
                    let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>(256);
                    let _ = xr_out_tx_slot.send(out_tx).await;
                    let in_tx = xr_in_tx.clone();
                    let disc_tx = xr_disc_tx.clone();
                    tokio::spawn(handle_xr_client(stream, in_tx, out_rx, disc_tx));
                }
                Err(e) => {
                    log::warn!("IPC accept error: {e}");
                    break;
                }
            }
        }
    });

    let (sidecar_in_tx, mut sidecar_in_rx) = mpsc::channel::<SidecarToDaemon>(128);
    let (sidecar_out_tx_slot, mut sidecar_out_rx) =
        mpsc::channel::<(u64, mpsc::Sender<Vec<u8>>)>(4);
    let (sidecar_disc_tx, mut sidecar_disc_rx) = mpsc::channel::<u64>(4);

    tokio::spawn(async move {
        let mut next_sidecar_id = 1u64;
        loop {
            match moonlight_listener.accept().await {
                Ok((stream, _)) => {
                    let conn_id = next_sidecar_id;
                    next_sidecar_id += 1;
                    log::info!("vr-lobby-moonlight sidecar connected (conn_id={conn_id})");
                    let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>(64);
                    let _ = sidecar_out_tx_slot.send((conn_id, out_tx)).await;
                    let in_tx = sidecar_in_tx.clone();
                    let disc_tx = sidecar_disc_tx.clone();
                    tokio::spawn(handle_sidecar_client(conn_id, stream, in_tx, out_rx, disc_tx));
                }
                Err(e) => {
                    log::warn!("Moonlight sidecar accept error: {e}");
                    break;
                }
            }
        }
    });

    let mut xr_out: Option<mpsc::Sender<Vec<u8>>> = None;
    let mut sidecar_out: Option<mpsc::Sender<Vec<u8>>> = None;
    let mut active_sidecar_id: Option<u64> = None;
    let mut local_share_source = LocalShareSource::None;
    let mut local_screen_state: Option<(u32, u32, Option<String>)> = None;
    let mut local_video_aus_sent = 0u64;
    let mut world_store = WorldStore::new(role.peer_id(), vec!["none".into()]);
    let mut world_connected = false;
    let mut active_notices: BTreeMap<String, ProtocolNoticePayload> = BTreeMap::new();
    let mut latest_layout: Option<LobbyLayout> = None;
    let mut latest_backdrop: Option<String> = None;
    let mut game_table_on = false;
    let mut remote_game_library: Option<ControlMessage> = None;
    let mut face_driver = MinimalDspFaceDriver::new();
    let start_instant = Instant::now();
    let mut last_face_ms = 0.0f64;
    let mut latest_face = face_driver.update(0.0, 0);
    let mut user_muted = false;
    let mut handoff = HandoffState::default();
    let mut connection_state = "connecting".to_string();
    let mut remote_display_name = "Friend".to_string();
    let mut opus_buf = vec![0u8; 4000];
    let mut pcm_dec = vec![0i16; OPUS_FRAME_SAMPLES * 2];
    let mut face_tick = tokio::time::interval(Duration::from_millis(33));

    let send_status = |out: &Option<mpsc::Sender<Vec<u8>>>,
                       conn: &str,
                       remote_name: &str,
                       muted: bool,
                       ho: &HandoffState| {
        if let Some(ref tx) = out {
            let msg = DaemonToXr::SessionStatus(SessionStatusPayload {
                role: role.as_str().into(),
                local_peer_id: role.peer_id(),
                remote_peer_id: 1 - role.peer_id(),
                invite_addr: signaling.invite_addr().to_string(),
                connection_state: conn.to_string(),
                display_name: args.name.clone(),
                remote_display_name: remote_name.to_string(),
                mic_muted: muted,
                handoff_reason: ho.reason.clone(),
                game_name: ho.game_name.clone(),
            });
            if let Ok(bytes) = encode_daemon_to_xr(&msg) {
                let _ = tx.try_send(bytes);
            }
        }
    };

    let send_voice_state = |muted: bool, ho: &HandoffState| {
        let msg = ControlMessage::VoiceState {
            peer_id: role.peer_id(),
            muted: muted || ho.paused,
            handoff_reason: ho.reason.clone(),
            game_name: ho.game_name.clone(),
        };
        let tx = webrtc.cmd_tx.clone();
        tokio::spawn(async move {
            let _ = tx.send(vr_lobby_net::webrtc::WebRtcCommand::SendControl(msg)).await;
        });
    };

    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                log::info!("Shutting down vr-lobby-daemon");
                break;
            }
            Some(new_out) = xr_out_rx.recv() => {
                xr_out = Some(new_out);
                send_status(&xr_out, &connection_state, &remote_display_name, user_muted || handoff.paused, &handoff);
                if let Some(ref tx) = xr_out {
                    if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::WorldSync(
                        world_store.snapshot_sync_payload(world_connected),
                    )) {
                        let _ = tx.try_send(bytes);
                    }
                    if let Some(layout) = latest_layout {
                        if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::Control(
                            ControlMessage::LayoutChange { layout },
                        )) {
                            let _ = tx.try_send(bytes);
                        }
                    }
                    if let Some(ref backdrop) = latest_backdrop {
                        if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::Control(
                            ControlMessage::BackdropChange {
                                backdrop: backdrop.clone(),
                            },
                        )) {
                            let _ = tx.try_send(bytes);
                        }
                    }
                    if game_table_on {
                        if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::Control(
                            ControlMessage::RoomTool {
                                peer_id: 0,
                                tool: RoomToolKind::GameTable,
                                on: true,
                            },
                        )) {
                            let _ = tx.try_send(bytes);
                        }
                    }
                    if let Some(ref lib_msg) = remote_game_library {
                        if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::Control(lib_msg.clone())) {
                            let _ = tx.try_send(bytes);
                        }
                    }
                    for notice in active_notices.values() {
                        if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::ProtocolNotice(notice.clone())) {
                            let _ = tx.try_send(bytes);
                        }
                    }
                    if local_share_source == LocalShareSource::Moonlight {
                        if let Some((w, h, ref label)) = local_screen_state {
                            if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::LocalVideoState {
                                active: true,
                                width: w,
                                height: h,
                                label: label.clone(),
                            }) {
                                let _ = tx.try_send(bytes);
                            }
                            if let Some(ref sc_tx) = sidecar_out {
                                if let Ok(kf) = encode_daemon_to_sidecar(&DaemonToSidecar::RequestKeyframe) {
                                    let _ = sc_tx.try_send(kf);
                                }
                            }
                        }
                    }
                }
            }
            Some((conn_id, new_sc_out)) = sidecar_out_rx.recv() => {
                active_sidecar_id = Some(conn_id);
                sidecar_out = Some(new_sc_out);
            }
            Some(disc_id) = sidecar_disc_rx.recv() => {
                if active_sidecar_id != Some(disc_id) {
                    log::info!(
                        "Ignoring disconnect of superseded moonlight sidecar (conn_id={disc_id}, active={active_sidecar_id:?})"
                    );
                    continue;
                }
                active_sidecar_id = None;
                sidecar_out = None;
                if local_share_source == LocalShareSource::Moonlight {
                    log::info!("Moonlight sidecar disconnected; stopping local screen share");
                    local_share_source = LocalShareSource::None;
                    local_screen_state = None;
                    webrtc.stop_video_send_track().await;
                    webrtc
                        .send_control(ControlMessage::ScreenState {
                            peer_id: role.peer_id(),
                            sharing: false,
                            width: 0,
                            height: 0,
                            label: None,
                        })
                        .await;
                    if let Some(ref tx) = xr_out {
                        if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::LocalVideoEnded) {
                            let _ = tx.try_send(bytes);
                        }
                    }
                }
            }
            Some(sc_msg) = sidecar_in_rx.recv() => {
                match sc_msg {
                    SidecarToDaemon::StreamStarted { width, height, fps, label } => {
                        log::info!("Moonlight stream started ({width}x{height} @ {fps} fps, label={label})");
                        local_share_source = LocalShareSource::Moonlight;
                        local_screen_state = Some((width, height, Some(label.clone())));
                        webrtc.start_video_send_track().await;
                        webrtc
                            .send_control(ControlMessage::ScreenState {
                                peer_id: role.peer_id(),
                                sharing: true,
                                width,
                                height,
                                label: Some(label.clone()),
                            })
                            .await;
                        if let Some(ref tx) = xr_out {
                            if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::LocalVideoState {
                                active: true,
                                width,
                                height,
                                label: Some(label),
                            }) {
                                let _ = tx.try_send(bytes);
                            }
                        }
                    }
                    SidecarToDaemon::VideoAccessUnit { pts_us, keyframe, data } => {
                        if local_share_source == LocalShareSource::Moonlight {
                            let pts_90k = ((pts_us as u128 * 90) / 1000) as u64;
                            webrtc.try_send_video_au(pts_90k, keyframe, data.clone());
                            if let Some(ref tx) = xr_out {
                                if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::LocalVideoAccessUnit {
                                    pts_us,
                                    keyframe,
                                    data,
                                }) {
                                    let _ = tx.try_send(bytes);
                                }
                            }
                            local_video_aus_sent += 1;
                            if local_video_aus_sent == 1 || local_video_aus_sent.is_multiple_of(150) {
                                log::info!(
                                    "Moonlight video AUs fanned out: {local_video_aus_sent} (last keyframe={keyframe})"
                                );
                            }
                        }
                    }
                    SidecarToDaemon::StreamStopped => {
                        if local_share_source == LocalShareSource::Moonlight {
                            log::info!("Moonlight stream stopped");
                            local_share_source = LocalShareSource::None;
                            local_screen_state = None;
                            webrtc.stop_video_send_track().await;
                            webrtc
                                .send_control(ControlMessage::ScreenState {
                                    peer_id: role.peer_id(),
                                    sharing: false,
                                    width: 0,
                                    height: 0,
                                    label: None,
                                })
                                .await;
                            if let Some(ref tx) = xr_out {
                                if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::LocalVideoEnded) {
                                    let _ = tx.try_send(bytes);
                                }
                            }
                        }
                    }
                }
            }
            Some(()) = xr_disc_rx.recv() => {
                if local_share_source == LocalShareSource::SteamUi && local_screen_state.take().is_some() {
                    log::info!("Local Steam UI sharing stopped (vr-lobby-xr disconnected)");
                    local_share_source = LocalShareSource::None;
                    webrtc.stop_video_send_track().await;
                    webrtc
                        .send_control(ControlMessage::ScreenState {
                            peer_id: role.peer_id(),
                            sharing: false,
                            width: 0,
                            height: 0,
                            label: None,
                        })
                        .await;
                }
            }
            _ = face_tick.tick() => {
                let now_ms = start_instant.elapsed().as_secs_f64() * 1000.0;
                let dt_ms = (now_ms - last_face_ms).clamp(1.0, 100.0) as f32;
                last_face_ms = now_ms;
                latest_face = face_driver.update(dt_ms, now_ms as u32);
                if let Some(ref tx) = xr_out {
                    if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::LocalFace(LocalFacePayload {
                        arkit52: latest_face.arkit52,
                        rms: latest_face.rms,
                        speaking: latest_face.speaking,
                        openness: latest_face.openness,
                        left_blink: latest_face.left_blink,
                        right_blink: latest_face.right_blink,
                    })) {
                        let _ = tx.try_send(bytes);
                    }
                }
            }
            Some(ev) = pw_rx.recv() => {
                match ev {
                    PwEvent::MicFrame(samples) => {
                        if !user_muted && !handoff.paused {
                            face_driver.push_pcm(&samples);
                            if let Ok(n) = opus_enc.encode_f32(&samples, &mut opus_buf) {
                                webrtc.try_send_opus(opus_buf[..n].to_vec());
                            }
                        }
                    }
                    PwEvent::AecUpdated { system_aec_active, post_open_verified, .. } => {
                        log::info!("PipeWire AEC status: system_aec_active={system_aec_active} post_open_verified={post_open_verified}");
                    }
                    PwEvent::HandoffChanged(new_ho) => {
                        log::info!("Per-game voice handoff changed: paused={} reason={:?} game={:?}", new_ho.paused, new_ho.reason, new_ho.game_name);
                        handoff = new_ho;
                        if let Some(ref mut p) = playback {
                            p.set_silenced(handoff.paused);
                        }
                        send_voice_state(user_muted, &handoff);
                        send_status(&xr_out, &connection_state, &remote_display_name, user_muted || handoff.paused, &handoff);
                    }
                    PwEvent::Status(s) => log::info!("PipeWire: {s}"),
                }
            }
            Some(msg) = xr_in_rx.recv() => {
                match msg {
                    XrToDaemon::AvatarRaw(raw) => {
                        if let Some(mut pkt) = decode_avatar_packet(&raw) {
                            if (pkt.flags & AVATAR_FLAG_HAS_EYE_GAZE) != 0 {
                                face_driver.set_eye_gaze(
                                    decode_eye_gaze_deg(pkt.eye_gaze[0]),
                                    decode_eye_gaze_deg(pkt.eye_gaze[1]),
                                    true,
                                );
                            } else {
                                face_driver.set_eye_gaze(0.0, 0.0, false);
                            }
                            pkt.flags |= AVATAR_FLAG_HAS_FACE;
                            if latest_face.speaking && !user_muted && !handoff.paused {
                                pkt.flags |= AVATAR_FLAG_SPEAKING;
                            } else {
                                pkt.flags &= !AVATAR_FLAG_SPEAKING;
                            }
                            pkt.arkit52 = Some(latest_face.arkit52);
                            pkt.blink_flags = pack_blink_flags(
                                latest_face.left_blink,
                                latest_face.right_blink,
                                latest_face.openness,
                            );
                            if let Ok(encoded) = encode_avatar_packet(&pkt) {
                                webrtc.try_send_avatar(encoded);
                            }
                        } else {
                            webrtc.try_send_avatar(raw);
                        }
                    }
                    XrToDaemon::HrtfPose(p) => {
                        if let Some(ref mut pb) = playback {
                            pb.set_pose(p.listener_pos, p.listener_fwd, p.listener_up, p.remote_mouth_pos);
                        }
                    }
                    XrToDaemon::Control(ctrl) => {
                        webrtc.send_control(ctrl).await;
                    }
                    XrToDaemon::SetUserMute(m) => {
                        user_muted = m;
                        send_voice_state(user_muted, &handoff);
                        send_status(&xr_out, &connection_state, &remote_display_name, user_muted || handoff.paused, &handoff);
                    }
                    XrToDaemon::RequestVideoKeyframe => {
                        webrtc.request_keyframe().await;
                    }
                    XrToDaemon::SetScreenShare {
                        sharing,
                        width,
                        height,
                        label,
                    } => {
                        if sharing {
                            log::info!("Local Steam UI sharing started ({width}x{height})");
                            local_share_source = LocalShareSource::SteamUi;
                            local_screen_state = Some((width, height, label.clone()));
                            webrtc.start_video_send_track().await;
                            webrtc
                                .send_control(ControlMessage::ScreenState {
                                    peer_id: role.peer_id(),
                                    sharing: true,
                                    width,
                                    height,
                                    label,
                                })
                                .await;
                        } else if local_share_source == LocalShareSource::SteamUi {
                            log::info!("Local Steam UI sharing stopped");
                            local_share_source = LocalShareSource::None;
                            local_screen_state = None;
                            webrtc.stop_video_send_track().await;
                            webrtc
                                .send_control(ControlMessage::ScreenState {
                                    peer_id: role.peer_id(),
                                    sharing: false,
                                    width: 0,
                                    height: 0,
                                    label: None,
                                })
                                .await;
                        }
                    }
                    XrToDaemon::LocalVideoAccessUnit {
                        pts_us,
                        keyframe,
                        data,
                    } => {
                        if local_share_source == LocalShareSource::SteamUi {
                            let pts_90k = ((pts_us as u128 * 90) / 1000) as u64;
                            webrtc.try_send_video_au(pts_90k, keyframe, data);
                            local_video_aus_sent += 1;
                            if local_video_aus_sent == 1 || local_video_aus_sent.is_multiple_of(150) {
                                log::info!(
                                    "Local Steam UI video AUs forwarded: {local_video_aus_sent} (last keyframe={keyframe})"
                                );
                            }
                        }
                    }
                    XrToDaemon::Ping => {}
                }
            }
            Some(ev) = webrtc_ev_rx.recv() => {
                match ev {
                    WebRtcEvent::Status(s) => log::info!("{s}"),
                    WebRtcEvent::ConnectionState(st) => {
                        connection_state = st;
                        send_status(&xr_out, &connection_state, &remote_display_name, user_muted || handoff.paused, &handoff);
                    }
                    WebRtcEvent::Control(ctrl) => {
                        match ctrl {
                            ControlMessage::PeerInfo { ref display_name, .. } => {
                                remote_display_name = display_name.clone();
                                send_voice_state(user_muted, &handoff);
                                send_status(&xr_out, &connection_state, &remote_display_name, user_muted || handoff.paused, &handoff);
                                if let Some((w, h, ref label)) = local_screen_state {
                                    webrtc.start_video_send_track().await;
                                    webrtc
                                        .send_control(ControlMessage::ScreenState {
                                            peer_id: role.peer_id(),
                                            sharing: true,
                                            width: w,
                                            height: h,
                                            label: label.clone(),
                                        })
                                        .await;
                                }
                            }
                            ControlMessage::LayoutChange { layout } => {
                                latest_layout = Some(layout);
                            }
                            ControlMessage::BackdropChange { ref backdrop } => {
                                latest_backdrop = Some(backdrop.clone());
                            }
                            ControlMessage::RoomTool {
                                tool: RoomToolKind::GameTable,
                                on,
                                ..
                            } => {
                                game_table_on = on;
                            }
                            ControlMessage::GameLibrary { ref games, .. } => {
                                log::info!("Remote game_library received ({} games; shelf not implemented on Frame)", games.len());
                                remote_game_library = Some(ctrl.clone());
                            }
                            _ => {}
                        }
                        if let Some(ref tx) = xr_out {
                            if let Ok(bytes) = encode_daemon_to_xr(&DaemonToXr::Control(ctrl)) {
                                let _ = tx.try_send(bytes);
                            }
                        }
                    }
                    WebRtcEvent::AvatarPacket { recv_ms, bytes } => {
                        if let Some(ref tx) = xr_out {
                            if let Ok(frame) = encode_daemon_to_xr(&DaemonToXr::RemoteAvatarRaw { recv_ms, bytes }) {
                                let _ = tx.try_send(frame);
                            }
                        }
                    }
                    WebRtcEvent::RemoteOpus(pkt) => {
                        if !handoff.paused {
                            if let Ok(n) = opus_dec.decode_i16(&pkt, &mut pcm_dec) {
                                if let Some(ref mut pb) = playback {
                                    pb.push_pcm_i16(&pcm_dec[..n]);
                                }
                            }
                        }
                    }
                    WebRtcEvent::VideoAccessUnit { pts_us, keyframe, data } => {
                        if let Some(ref tx) = xr_out {
                            if let Ok(frame) = encode_daemon_to_xr(&DaemonToXr::VideoAccessUnit {
                                pts_us,
                                keyframe,
                                data,
                            }) {
                                let _ = tx.try_send(frame);
                            }
                        }
                    }
                    WebRtcEvent::VideoEnded => {
                        if let Some(ref tx) = xr_out {
                            if let Ok(frame) = encode_daemon_to_xr(&DaemonToXr::VideoEnded) {
                                let _ = tx.try_send(frame);
                            }
                        }
                    }
                    WebRtcEvent::KeyframeRequested => {
                        if local_share_source == LocalShareSource::Moonlight {
                            if let Some(ref sc_tx) = sidecar_out {
                                if let Ok(frame) = encode_daemon_to_sidecar(&DaemonToSidecar::RequestKeyframe) {
                                    let _ = sc_tx.try_send(frame);
                                }
                            }
                        } else if let Some(ref tx) = xr_out {
                            if let Ok(frame) = encode_daemon_to_xr(&DaemonToXr::ForceLocalKeyframe) {
                                let _ = tx.try_send(frame);
                            }
                        }
                    }
                    WebRtcEvent::WorldOpen => {
                        world_connected = true;
                        log::info!("Agent world channel opened");
                        let outgoing = world_store.peer_opened();
                        for msg in outgoing {
                            webrtc.send_world(msg).await;
                        }
                        if let Some(ref tx) = xr_out {
                            if let Ok(frame) = encode_daemon_to_xr(&DaemonToXr::WorldSync(
                                world_store.snapshot_sync_payload(true),
                            )) {
                                let _ = tx.try_send(frame);
                            }
                        }
                    }
                    WebRtcEvent::WorldClose => {
                        world_connected = false;
                        log::info!("Agent world channel closed");
                        let _deltas = world_store.peer_closed();
                        let cleared_keys: Vec<String> = active_notices
                            .keys()
                            .filter(|k| *k == "world:version" || k.starts_with("world:msg:"))
                            .cloned()
                            .collect();
                        for key in cleared_keys {
                            if let Some(mut notice) = active_notices.remove(&key) {
                                notice.active = false;
                                if let Some(ref tx) = xr_out {
                                    if let Ok(frame) = encode_daemon_to_xr(&DaemonToXr::ProtocolNotice(notice)) {
                                        let _ = tx.try_send(frame);
                                    }
                                }
                            }
                        }
                        if let Some(ref tx) = xr_out {
                            if let Ok(frame) = encode_daemon_to_xr(&DaemonToXr::WorldSync(
                                world_store.snapshot_sync_payload(false),
                            )) {
                                let _ = tx.try_send(frame);
                            }
                        }
                    }
                    WebRtcEvent::WorldAssetsOpen => {
                        log::info!("Agent world-assets channel opened (asset downloads not implemented on Frame)");
                    }
                    WebRtcEvent::WorldAssetsClose => {
                        log::info!("Agent world-assets channel closed");
                    }
                    WebRtcEvent::WorldRawJson(raw) => match parse_world_message(&raw) {
                        Ok(ParsedWorldMessage::Message(msg)) => {
                            let (outgoing, deltas) = world_store.handle_message(*msg);
                            for out_msg in outgoing {
                                webrtc.send_world(out_msg).await;
                            }
                            if let Some(ref tx) = xr_out {
                                for delta in deltas {
                                    if let Ok(frame) = encode_daemon_to_xr(&DaemonToXr::WorldDelta(Box::new(delta))) {
                                        let _ = tx.try_send(frame);
                                    }
                                }
                            }
                        }
                        Ok(ParsedWorldMessage::UnsupportedVersion { version }) => {
                            log::warn!("Unsupported world protocol version: {version}");
                            let notice = ProtocolNoticePayload {
                                key: "world:version".into(),
                                active: true,
                                title: format!("WORLD PROTOCOL v{version}"),
                                detail: "UNSUPPORTED VERSION - UPDATE FRAME CLIENT".into(),
                            };
                            active_notices.insert(notice.key.clone(), notice.clone());
                            if let Some(ref tx) = xr_out {
                                if let Ok(frame) = encode_daemon_to_xr(&DaemonToXr::ProtocolNotice(notice)) {
                                    let _ = tx.try_send(frame);
                                }
                            }
                        }
                        Ok(ParsedWorldMessage::UnknownType { msg_type }) => {
                            log::warn!("Unknown world message type: {msg_type}");
                            let notice = ProtocolNoticePayload {
                                key: format!("world:msg:{msg_type}"),
                                active: true,
                                title: format!("WORLD MSG '{msg_type}'"),
                                detail: "UNSUPPORTED MESSAGE - UPDATE FRAME CLIENT".into(),
                            };
                            active_notices.insert(notice.key.clone(), notice.clone());
                            if let Some(ref tx) = xr_out {
                                if let Ok(frame) = encode_daemon_to_xr(&DaemonToXr::ProtocolNotice(notice)) {
                                    let _ = tx.try_send(frame);
                                }
                            }
                        }
                        Err(e) => {
                            log::warn!("Dropped invalid world message: {e}");
                        }
                    },
                    WebRtcEvent::WorldStateRaw { recv_ms, bytes } => {
                        if let Some(ref tx) = xr_out {
                            if let Ok(frame) = encode_daemon_to_xr(&DaemonToXr::WorldStateRaw {
                                recv_ms,
                                bytes,
                            }) {
                                let _ = tx.try_send(frame);
                            }
                        }
                    }
                    WebRtcEvent::ProtocolNotice {
                        key,
                        active,
                        title,
                        detail,
                    } => {
                        let notice = ProtocolNoticePayload {
                            key: key.clone(),
                            active,
                            title,
                            detail,
                        };
                        if active {
                            active_notices.insert(key, notice.clone());
                        } else {
                            active_notices.remove(&key);
                        }
                        if let Some(ref tx) = xr_out {
                            if let Ok(frame) = encode_daemon_to_xr(&DaemonToXr::ProtocolNotice(notice)) {
                                let _ = tx.try_send(frame);
                            }
                        }
                    }
                }
            }
        }
    }

    if let Some(ref sc_tx) = sidecar_out {
        if let Ok(frame) = encode_daemon_to_sidecar(&DaemonToSidecar::Shutdown) {
            let _ = sc_tx.try_send(frame);
        }
    }
    webrtc.close().await;
    signaling.close().await;
    pw_worker.stop();
    let _ = std::fs::remove_file(&sock_path);
    let _ = std::fs::remove_file(&moonlight_sock_path);
    Ok(())
}

async fn handle_sidecar_client(
    conn_id: u64,
    stream: UnixStream,
    in_tx: mpsc::Sender<SidecarToDaemon>,
    mut out_rx: mpsc::Receiver<Vec<u8>>,
    disc_tx: mpsc::Sender<u64>,
) {
    let (mut reader, mut writer) = tokio::io::split(stream);
    let write_task = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if writer.write_all(&frame).await.is_err() {
                break;
            }
        }
    });
    while let Ok(Some(body)) = read_ipc_frame_async(&mut reader).await {
        if let Ok(msg) = decode_sidecar_to_daemon(&body) {
            if in_tx.send(msg).await.is_err() {
                break;
            }
        }
    }
    write_task.abort();
    let _ = disc_tx.try_send(conn_id);
    log::info!("vr-lobby-moonlight sidecar disconnected (conn_id={conn_id})");
}

async fn handle_xr_client(
    stream: UnixStream,
    in_tx: mpsc::Sender<XrToDaemon>,
    mut out_rx: mpsc::Receiver<Vec<u8>>,
    disc_tx: mpsc::Sender<()>,
) {
    let (mut reader, mut writer) = tokio::io::split(stream);
    let write_task = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if writer.write_all(&frame).await.is_err() {
                break;
            }
        }
    });
    while let Ok(Some(body)) = read_ipc_frame_async(&mut reader).await {
        if let Ok(msg) = decode_xr_to_daemon(&body) {
            if in_tx.send(msg).await.is_err() {
                break;
            }
        }
    }
    write_task.abort();
    let _ = disc_tx.try_send(());
    log::info!("vr-lobby-xr disconnected");
}
