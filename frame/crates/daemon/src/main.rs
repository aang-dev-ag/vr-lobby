//! `vr-lobby-daemon`: persistent background networking, spatial voice, asset transfer,
//! SteamOS game library scanner/launcher, lobby bridge agent link, and PipeWire per-game
//! voice handoff daemon for Valve Steam Frame.
//!
//! Survives `vr-lobby-xr` exiting when a VR game launches so lobby voice stays alive for games
//! without native voice chat and auto-disables when a game opens the microphone.

mod parity;

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use clap::Parser;
use serde_json::json;
use tokio::io::AsyncWriteExt;
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;
use vr_lobby_assets::{
    decode_audio_pcm48k, default_asset_cache_dir, AcceptError, AssetCache, AssetTransfer,
    TransferRequest,
};
use vr_lobby_avatar::{FaceDriver, MinimalDspFaceDriver};
use vr_lobby_games::{
    build_launch_command, default_choices_path, load_choices, load_cover_art_b64, save_choices,
    scan_steam_library, GameEntry, ShelfChoices, SteamScanConfig, SteamScanResult,
};
use vr_lobby_net::webrtc::spawn_webrtc_peer;
use vr_lobby_net::{
    clear_stored_lobby, default_lobby_store_path, default_turn_config_path, load_turn_config,
    mint_cloudflare_turn_credentials, parse_invite, read_stored_lobby, role_for_invite,
    start_tailcat_guest, start_tailcat_host, Role, SignalingHandle, WebRtcConfig, WebRtcEvent,
    WebRtcHandle,
};
use vr_lobby_proto::ipc::{
    decode_sidecar_to_daemon, decode_xr_to_daemon, default_daemon_sock_path,
    default_moonlight_sock_path, encode_daemon_to_sidecar, encode_daemon_to_xr,
    read_ipc_frame_async, DaemonToSidecar, DaemonToXr, GameShelfIpcAction, LocalFacePayload,
    ProtocolNoticePayload, SessionStatusPayload, SidecarToDaemon, SoundIpcCmd, XrToDaemon,
};
use vr_lobby_proto::world::{WorldAssetMime, WorldMessage};
use vr_lobby_proto::{
    decode_avatar_packet, decode_eye_gaze_deg, encode_avatar_packet, pack_blink_flags,
    parse_world_message, ControlMessage, IceServer, IceUrls, LobbyLayout, ParsedWorldMessage,
    Platform, RoomToolKind, WorldStore, AVATAR_FLAG_HAS_EYE_GAZE, AVATAR_FLAG_HAS_FACE,
    AVATAR_FLAG_SPEAKING,
};
use vr_lobby_rules::{
    spawn_agent_link, AgentLinkEvent, OpError, PageMessage, PlayerHead, TranscriptResult,
    WorldNotice,
};
use vr_lobby_voice::{
    decode_ogg_opus_pcm48k, default_handoff_config_path, load_or_create_handoff_config,
    start_pipewire_worker, HandoffState, OpusDecoder, OpusEncoder, PwEvent, SpatialPlayback,
    OPUS_FRAME_SAMPLES,
};

use crate::parity::{
    accept_remote_asset, agent_link_state_str, asset_list_json, build_shelf_state,
    handle_asset_put, in_use_hashes, is_path_inside_cache, read_cache_file_safe,
    resolve_bridge_target, want_state_str, PendingPlay, SoundDecodeQueue, SpeechCapture,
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

struct SoundDecodeResult {
    hash: String,
    result: Result<(Vec<i16>, u16), String>,
}

struct ShelfScanDone {
    scan: SteamScanResult,
    arts: Vec<(u32, String)>,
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

fn is_lossy_xr_msg(msg: &DaemonToXr) -> bool {
    matches!(
        msg,
        DaemonToXr::RemoteAvatarRaw { .. }
            | DaemonToXr::LocalFace(_)
            | DaemonToXr::VideoAccessUnit { .. }
            | DaemonToXr::LocalVideoAccessUnit { .. }
            | DaemonToXr::WorldStateRaw { .. }
    )
}

fn xr_msg_kind(msg: &DaemonToXr) -> &'static str {
    match msg {
        DaemonToXr::SessionStatus(_) => "SessionStatus",
        DaemonToXr::RemoteAvatarRaw { .. } => "RemoteAvatarRaw",
        DaemonToXr::LocalFace(_) => "LocalFace",
        DaemonToXr::Control(_) => "Control",
        DaemonToXr::VideoAccessUnit { .. } => "VideoAccessUnit",
        DaemonToXr::VideoEnded => "VideoEnded",
        DaemonToXr::ForceLocalKeyframe => "ForceLocalKeyframe",
        DaemonToXr::WorldSync(_) => "WorldSync",
        DaemonToXr::WorldDelta(_) => "WorldDelta",
        DaemonToXr::WorldStateRaw { .. } => "WorldStateRaw",
        DaemonToXr::ProtocolNotice(_) => "ProtocolNotice",
        DaemonToXr::LocalVideoState { .. } => "LocalVideoState",
        DaemonToXr::LocalVideoAccessUnit { .. } => "LocalVideoAccessUnit",
        DaemonToXr::LocalVideoEnded => "LocalVideoEnded",
        DaemonToXr::WorldAssetReady { .. } => "WorldAssetReady",
        DaemonToXr::WorldAssetStatus { .. } => "WorldAssetStatus",
        DaemonToXr::BridgeStatus { .. } => "BridgeStatus",
        DaemonToXr::BridgeOpRequest { .. } => "BridgeOpRequest",
        DaemonToXr::BridgeTranscript { .. } => "BridgeTranscript",
        DaemonToXr::LocalGameShelf { .. } => "LocalGameShelf",
        DaemonToXr::LocalGameArt { .. } => "LocalGameArt",
        DaemonToXr::ShutdownForGameLaunch { .. } => "ShutdownForGameLaunch",
        DaemonToXr::WorldScriptMessage(_) => "WorldScriptMessage",
    }
}

fn send_xr(out: &Option<mpsc::Sender<Vec<u8>>>, msg: &DaemonToXr) {
    if let Some(ref tx) = out {
        match encode_daemon_to_xr(msg) {
            Ok(bytes) => {
                if let Err(err) = tx.try_send(bytes) {
                    if !is_lossy_xr_msg(msg) {
                        let reason = match err {
                            mpsc::error::TrySendError::Full(_) => "channel full",
                            mpsc::error::TrySendError::Closed(_) => "channel closed",
                        };
                        log::warn!(
                            "Dropped reliable IPC message to vr-lobby-xr ({reason}): {}",
                            xr_msg_kind(msg)
                        );
                    }
                }
            }
            Err(err) => {
                log::warn!(
                    "Failed to encode IPC message to vr-lobby-xr ({}): {err}",
                    xr_msg_kind(msg)
                );
            }
        }
    }
}

fn prepare_unix_listener(path: &Path) -> Result<UnixListener> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.file_type().is_socket() {
                anyhow::bail!("refusing to remove non-socket path {}", path.display());
            }
            std::fs::remove_file(path)
                .with_context(|| format!("removing stale socket {}", path.display()))?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(e).with_context(|| format!("inspecting socket path {}", path.display()));
        }
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("creating socket parent dir {}", parent.display()))?;
        }
    }
    let listener = UnixListener::bind(path)
        .with_context(|| format!("binding Unix socket {}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .with_context(|| format!("setting mode 0600 on socket {}", path.display()))?;
    Ok(listener)
}

#[allow(clippy::too_many_arguments)]
async fn drain_asset_transfer(
    transfer: &mut AssetTransfer,
    cache: &mut AssetCache,
    world_store: &WorldStore,
    webrtc: &WebRtcHandle,
    xr_out: &Option<mpsc::Sender<Vec<u8>>>,
    world_open: bool,
    world_assets_open: bool,
    now_ms: u64,
) {
    loop {
        let outgoing_msgs = transfer.drain_messages();
        let reqs = transfer.drain_requests();
        if outgoing_msgs.is_empty() && reqs.is_empty() {
            break;
        }
        if world_open {
            for msg in outgoing_msgs {
                webrtc.send_world(msg).await;
            }
        }
        for req in reqs {
            match req {
                TransferRequest::Load { hash, connection } => {
                    let loaded = cache
                        .get(&hash)
                        .map(|m| m.mime)
                        .and_then(|mime| cache.read(&hash).map(|bytes| (mime, bytes)));
                    transfer.complete_load(&hash, connection, loaded);
                }
                TransferRequest::Accept {
                    hash,
                    mime,
                    bytes,
                    connection,
                } => {
                    let in_use = in_use_hashes(world_store.entities());
                    match accept_remote_asset(cache, &hash, mime, &bytes, &in_use) {
                        Ok((meta, path)) => {
                            transfer.complete_accept(
                                &hash,
                                connection,
                                None,
                                world_assets_open,
                                now_ms,
                            );
                            send_xr(
                                xr_out,
                                &DaemonToXr::WorldAssetReady {
                                    hash: meta.hash,
                                    path: path.to_string_lossy().into_owned(),
                                    mime: meta.mime,
                                },
                            );
                        }
                        Err(err) => {
                            let retry = !matches!(
                                err.code,
                                vr_lobby_assets::AssetErrorCode::Limit
                                    | vr_lobby_assets::AssetErrorCode::Invalid
                            );
                            transfer.complete_accept(
                                &hash,
                                connection,
                                Some(AcceptError {
                                    problem: err.message,
                                    retry,
                                }),
                                world_assets_open,
                                now_ms,
                            );
                        }
                    }
                }
                TransferRequest::Announce { hash } => {
                    let found = cache.get(&hash).map(|m| (m.mime, m.size));
                    transfer.complete_announce(&hash, found);
                }
                TransferRequest::Changed { hash } => {
                    if let Some(st) = transfer.state_of(&hash) {
                        let problem = (!st.problem.is_empty()).then_some(st.problem);
                        send_xr(
                            xr_out,
                            &DaemonToXr::WorldAssetStatus {
                                hash,
                                state: want_state_str(st.state).to_string(),
                                problem,
                            },
                        );
                    }
                }
            }
        }
    }
    if world_assets_open {
        transfer.pump(webrtc.world_assets_buffered_bytes(), |chunk| {
            webrtc.try_send_world_asset_chunk(chunk)
        });
    }
}

#[allow(clippy::too_many_arguments)]
fn send_local_shelf(
    xr_out: &Option<mpsc::Sender<Vec<u8>>>,
    scan: &SteamScanResult,
    approved: &[GameEntry],
    candidates: &[(GameEntry, Option<bool>)],
    problem: &Option<String>,
) {
    send_xr(
        xr_out,
        &DaemonToXr::LocalGameShelf {
            games: approved.to_vec(),
            candidates: candidates.to_vec(),
            hidden_count: scan.hidden_count,
            hidden_unknown: scan.hidden_unknown,
            problem: problem.clone(),
        },
    );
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

    // Initialize NEON libopus + OpenAL Soft HRTF (voice + 16 world voices + earcons).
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

    println!(
        "vr-lobby-daemon role={} invite={}",
        role.as_str(),
        signaling.invite_addr()
    );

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
            playback
                .as_ref()
                .is_some_and(SpatialPlayback::hrtf_enabled),
            aec_active,
            handoff_paused
        );
        signaling.close().await;
        pw_worker.stop();
        return Ok(());
    }

    // Build ICE servers (STUN + optional CLI TURN or host-minted Cloudflare Realtime TURN).
    let mut ice_servers = build_ice_servers(&args);
    if role == Role::Host && args.turn_url.is_none() {
        let turn_path = default_turn_config_path();
        if let Some(turn_cfg) = load_turn_config(&turn_path) {
            match mint_cloudflare_turn_credentials(&turn_cfg).await {
                Ok(mut minted) => {
                    log::info!(
                        "Minted {} Cloudflare Realtime TURN ICE server entries",
                        minted.len()
                    );
                    ice_servers.append(&mut minted);
                }
                Err(e) => {
                    log::warn!("Cloudflare TURN minting failed ({e}); continuing with STUN");
                }
            }
        }
    }

    // Start str0m WebRTC peer.
    let mut local_display_name = args.name.clone();
    let mut rtc_cfg = WebRtcConfig::new(role, local_display_name.clone());
    rtc_cfg.platform = Platform::SteamFrame;
    rtc_cfg.ice_servers = ice_servers;
    let (webrtc_ev_tx, mut webrtc_ev_rx) = mpsc::channel(256);
    let webrtc = spawn_webrtc_peer(rtc_cfg, Arc::clone(&signaling), sig_rx, webrtc_ev_tx).await?;

    // Open persistent SHA-256 LRU asset cache and start P2P transfer state machine.
    let start_instant = Instant::now();
    let asset_cache_dir = default_asset_cache_dir();
    let mut asset_cache = AssetCache::open(&asset_cache_dir)
        .with_context(|| format!("opening asset cache at {}", asset_cache_dir.display()))?;
    let mut asset_transfer = AssetTransfer::new(0);
    let mut world_assets_open = false;

    // Start the background lobby bridge link.
    let (agent_link, mut agent_ev_rx) = spawn_agent_link();
    let mut bridge_state = "off".to_string();
    let mut bridge_agents = 0usize;
    let mut speech_capture: Option<SpeechCapture> = None;

    // Async sound decoding and SteamOS library scanning channels.
    let (sound_dec_tx, mut sound_dec_rx) = mpsc::channel::<SoundDecodeResult>(32);
    let mut sound_queue = SoundDecodeQueue::default();
    let (shelf_scan_tx, mut shelf_scan_rx) = mpsc::channel::<ShelfScanDone>(4);
    let choices_path = default_choices_path();
    let mut shelf_choices: ShelfChoices = load_choices(&choices_path);
    let mut steam_scan: Option<SteamScanResult> = None;
    let mut approved_games: Vec<GameEntry> = Vec::new();
    let mut approved_steam_ids: BTreeSet<u32> = BTreeSet::new();
    let mut shelf_candidates: Vec<(GameEntry, Option<bool>)> = Vec::new();
    let mut shelf_problem: Option<String> = None;
    let mut local_art_cache: BTreeMap<u32, String> = BTreeMap::new();

    // Listen on Unix domain socket for vr-lobby-xr (reconnections allowed across game launches).
    let listener = prepare_unix_listener(&sock_path)
        .with_context(|| format!("binding daemon socket {}", sock_path.display()))?;
    log::info!("Listening for vr-lobby-xr on {}", sock_path.display());

    // Listen on a separate Unix domain socket for the standalone GPLv3 vr-lobby-moonlight sidecar.
    let moonlight_listener = prepare_unix_listener(&moonlight_sock_path).with_context(|| {
        format!(
            "binding moonlight sidecar socket {}",
            moonlight_sock_path.display()
        )
    })?;
    log::info!(
        "Listening for vr-lobby-moonlight sidecar on {}",
        moonlight_sock_path.display()
    );

    let (xr_in_tx, mut xr_in_rx) = mpsc::channel::<XrToDaemon>(128);
    let (xr_out_tx_slot, mut xr_out_rx) = mpsc::channel::<(u64, mpsc::Sender<Vec<u8>>)>(4);
    let (xr_disc_tx, mut xr_disc_rx) = mpsc::channel::<u64>(4);

    tokio::spawn(async move {
        let mut next_xr_id = 1u64;
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let conn_id = next_xr_id;
                    next_xr_id += 1;
                    log::info!("vr-lobby-xr connected (conn_id={conn_id})");
                    let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>(2048);
                    let _ = xr_out_tx_slot.send((conn_id, out_tx)).await;
                    let in_tx = xr_in_tx.clone();
                    let disc_tx = xr_disc_tx.clone();
                    tokio::spawn(handle_xr_client(conn_id, stream, in_tx, out_rx, disc_tx));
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
                    tokio::spawn(handle_sidecar_client(
                        conn_id, stream, in_tx, out_rx, disc_tx,
                    ));
                }
                Err(e) => {
                    log::warn!("Moonlight sidecar accept error: {e}");
                    break;
                }
            }
        }
    });

    let mut xr_out: Option<mpsc::Sender<Vec<u8>>> = None;
    let mut active_xr_id: Option<u64> = None;
    let mut loaded_sound_buffers: HashSet<String> = HashSet::new();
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
    let mut last_face_ms = 0.0f64;
    let mut latest_face = face_driver.update(0.0, 0);
    let mut user_muted = false;
    let mut handoff = HandoffState::default();
    let mut connection_state = "connecting".to_string();
    let mut remote_display_name = "Friend".to_string();
    let mut opus_buf = vec![0u8; 4000];
    let mut pcm_dec = vec![0i16; OPUS_FRAME_SAMPLES * 2];
    let mut face_tick = tokio::time::interval(Duration::from_millis(33));
    let mut maintenance_tick = tokio::time::interval(Duration::from_millis(250));

    let send_status = |out: &Option<mpsc::Sender<Vec<u8>>>,
                       local_name: &str,
                       conn: &str,
                       remote_name: &str,
                       muted: bool,
                       ho: &HandoffState| {
        send_xr(
            out,
            &DaemonToXr::SessionStatus(SessionStatusPayload {
                role: role.as_str().into(),
                local_peer_id: role.peer_id(),
                remote_peer_id: 1 - role.peer_id(),
                invite_addr: signaling.invite_addr().to_string(),
                connection_state: conn.to_string(),
                display_name: local_name.to_string(),
                remote_display_name: remote_name.to_string(),
                mic_muted: muted,
                handoff_reason: ho.reason.clone(),
                game_name: ho.game_name.clone(),
            }),
        );
    };

    let send_voice_state = |muted: bool, ho: &HandoffState| {
        let msg = ControlMessage::VoiceState {
            peer_id: role.peer_id(),
            muted: muted || ho.paused,
            handoff_reason: ho.reason.clone(),
            game_name: ho.game_name.clone(),
        };
        let _ = webrtc
            .cmd_tx
            .send(vr_lobby_net::webrtc::WebRtcCommand::SendControl(msg));
    };

    loop {
        let now_ms = start_instant.elapsed().as_millis() as u64;
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                log::info!("Shutting down vr-lobby-daemon");
                break;
            }
            Some((conn_id, new_out)) = xr_out_rx.recv() => {
                active_xr_id = Some(conn_id);
                xr_out = Some(new_out);
                send_status(
                    &xr_out,
                    &local_display_name,
                    &connection_state,
                    &remote_display_name,
                    user_muted || handoff.paused,
                    &handoff,
                );
                send_xr(
                    &xr_out,
                    &DaemonToXr::WorldSync(world_store.snapshot_sync_payload(world_connected)),
                );
                send_xr(
                    &xr_out,
                    &DaemonToXr::BridgeStatus {
                        state: bridge_state.clone(),
                        agents: bridge_agents,
                    },
                );
                if let Some(ref scan) = steam_scan {
                    send_local_shelf(&xr_out, scan, &approved_games, &shelf_candidates, &shelf_problem);
                    for g in &approved_games {
                        if let Some(b64) = local_art_cache.get(&g.app_id) {
                            send_xr(&xr_out, &DaemonToXr::LocalGameArt { app_id: g.app_id, jpeg_b64: b64.clone() });
                        }
                    }
                }
                if let Some(layout) = latest_layout {
                    send_xr(&xr_out, &DaemonToXr::Control(ControlMessage::LayoutChange { layout }));
                }
                if let Some(ref backdrop) = latest_backdrop {
                    send_xr(
                        &xr_out,
                        &DaemonToXr::Control(ControlMessage::BackdropChange {
                            backdrop: backdrop.clone(),
                        }),
                    );
                }
                if game_table_on {
                    send_xr(
                        &xr_out,
                        &DaemonToXr::Control(ControlMessage::RoomTool {
                            peer_id: 0,
                            tool: RoomToolKind::GameTable,
                            on: true,
                        }),
                    );
                }
                if let Some(ref lib_msg) = remote_game_library {
                    send_xr(&xr_out, &DaemonToXr::Control(lib_msg.clone()));
                }
                for notice in active_notices.values() {
                    send_xr(&xr_out, &DaemonToXr::ProtocolNotice(notice.clone()));
                }
                if local_share_source == LocalShareSource::Moonlight {
                    if let Some((w, h, ref label)) = local_screen_state {
                        send_xr(
                            &xr_out,
                            &DaemonToXr::LocalVideoState {
                                active: true,
                                width: w,
                                height: h,
                                label: label.clone(),
                            },
                        );
                        if let Some(ref sc_tx) = sidecar_out {
                            if let Ok(kf) = encode_daemon_to_sidecar(&DaemonToSidecar::RequestKeyframe) {
                                let _ = sc_tx.try_send(kf);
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
                    send_xr(&xr_out, &DaemonToXr::LocalVideoEnded);
                }
            }
            Some(sc_msg) = sidecar_in_rx.recv() => {
                match sc_msg {
                    SidecarToDaemon::StreamStarted { width, height, fps, label, .. } => {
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
                        send_xr(
                            &xr_out,
                            &DaemonToXr::LocalVideoState {
                                active: true,
                                width,
                                height,
                                label: Some(label),
                            },
                        );
                    }
                    SidecarToDaemon::VideoAccessUnit { pts_us, keyframe, data } => {
                        if local_share_source == LocalShareSource::Moonlight {
                            let pts_90k = ((pts_us as u128 * 90) / 1000) as u64;
                            webrtc.try_send_video_au(pts_90k, keyframe, data.clone());
                            send_xr(
                                &xr_out,
                                &DaemonToXr::LocalVideoAccessUnit {
                                    pts_us,
                                    keyframe,
                                    data,
                                },
                            );
                            local_video_aus_sent += 1;
                            if local_video_aus_sent == 1 || local_video_aus_sent.is_multiple_of(150) {
                                log::info!(
                                    "Moonlight video AUs fanned out: {local_video_aus_sent} (last keyframe={keyframe})"
                                );
                            }
                        }
                    }
                    // The host's sound is not played or passed on here yet.
                    SidecarToDaemon::AudioPacket { .. } => {}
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
                            send_xr(&xr_out, &DaemonToXr::LocalVideoEnded);
                        }
                    }
                }
            }
            Some(disc_id) = xr_disc_rx.recv() => {
                if active_xr_id != Some(disc_id) {
                    log::info!(
                        "Ignoring disconnect of superseded vr-lobby-xr (conn_id={disc_id}, active={active_xr_id:?})"
                    );
                    continue;
                }
                active_xr_id = None;
                // Revert advertised engines to ["none"] so the peer seamlessly simulates physics
                // while vr-lobby-xr is exited (e.g., during a VR game launch).
                xr_out = None;
                if let Some(msg) = world_store.set_engines(vec!["none".into()]) {
                    if world_connected {
                        webrtc.send_world(msg).await;
                    }
                }
                if let Some(ref mut pb) = playback {
                    pb.clear_world_buffers();
                    pb.set_silenced(handoff.paused);
                }
                loaded_sound_buffers.clear();
                sound_queue.clear();
                if speech_capture.take().is_some() && world_connected {
                    webrtc.send_world(WorldMessage::WorldTalk { on: false }).await;
                }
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
                let f_now_ms = start_instant.elapsed().as_secs_f64() * 1000.0;
                let dt_ms = (f_now_ms - last_face_ms).clamp(1.0, 100.0) as f32;
                last_face_ms = f_now_ms;
                latest_face = face_driver.update(dt_ms, f_now_ms as u32);
                send_xr(
                    &xr_out,
                    &DaemonToXr::LocalFace(LocalFacePayload {
                        arkit52: latest_face.arkit52,
                        rms: latest_face.rms,
                        speaking: latest_face.speaking,
                        openness: latest_face.openness,
                        left_blink: latest_face.left_blink,
                        right_blink: latest_face.right_blink,
                    }),
                );
            }
            _ = maintenance_tick.tick() => {
                if let Some(ref mut pb) = playback {
                    let _ = pb.poll_finished_world_sounds();
                }
                let buf_bytes = webrtc.world_assets_buffered_bytes();
                asset_transfer.poll(world_assets_open, now_ms, buf_bytes, |chunk| {
                    webrtc.try_send_world_asset_chunk(chunk)
                });
                drain_asset_transfer(
                    &mut asset_transfer,
                    &mut asset_cache,
                    &world_store,
                    &webrtc,
                    &xr_out,
                    world_connected,
                    world_assets_open,
                    now_ms,
                ).await;
            }
            Some(decoded) = sound_dec_rx.recv() => {
                match decoded.result {
                    Ok((pcm, channels)) => {
                        if active_xr_id.is_some() {
                            if let Some(ref mut pb) = playback {
                                if let Err(e) = pb.load_world_buffer(&decoded.hash, &pcm, channels) {
                                    log::warn!("OpenAL load_world_buffer failed for {}: {e}", decoded.hash);
                                } else {
                                    loaded_sound_buffers.insert(decoded.hash.clone());
                                    for pending in sound_queue.finish(&decoded.hash) {
                                        let _ = pb.play_world_sound(
                                            &pending.id,
                                            &decoded.hash,
                                            pending.pos,
                                            pending.volume,
                                            pending.looping,
                                            pending.ref_distance,
                                            pending.offset_sec,
                                        );
                                    }
                                    continue;
                                }
                            }
                        }
                        let _ = sound_queue.finish(&decoded.hash);
                    }
                    Err(e) => {
                        log::warn!("World sound decode failed for {}: {e}", decoded.hash);
                        let _ = sound_queue.finish(&decoded.hash);
                    }
                }
            }
            Some(done) = shelf_scan_rx.recv() => {
                for (app_id, b64) in done.arts {
                    local_art_cache.insert(app_id, b64);
                }
                let shelf = build_shelf_state(&done.scan, &shelf_choices);
                approved_games = shelf.approved;
                approved_steam_ids = shelf.approved_ids;
                shelf_candidates = shelf.candidates;
                shelf_problem = shelf.problem;
                steam_scan = Some(done.scan);
                if let Some(ref scan) = steam_scan {
                    send_local_shelf(&xr_out, scan, &approved_games, &shelf_candidates, &shelf_problem);
                }
                webrtc
                    .send_control(ControlMessage::GameLibrary {
                        peer_id: role.peer_id(),
                        games: approved_games.clone(),
                    })
                    .await;
                for g in &approved_games {
                    if let Some(b64) = local_art_cache.get(&g.app_id) {
                        send_xr(
                            &xr_out,
                            &DaemonToXr::LocalGameArt {
                                app_id: g.app_id,
                                jpeg_b64: b64.clone(),
                            },
                        );
                        webrtc
                            .send_control(ControlMessage::GameArt {
                                app_id: g.app_id,
                                jpeg_b64: b64.clone(),
                            })
                            .await;
                    }
                }
            }
            Some(ev) = agent_ev_rx.recv() => {
                match ev {
                    AgentLinkEvent::Status { state, agents } => {
                        bridge_state = agent_link_state_str(state).to_string();
                        bridge_agents = agents as usize;
                        send_xr(
                            &xr_out,
                            &DaemonToXr::BridgeStatus {
                                state: bridge_state.clone(),
                                agents: bridge_agents,
                            },
                        );
                    }
                    AgentLinkEvent::Transcript(res) => {
                        let (text, error) = match res {
                            TranscriptResult::Text { text } => (Some(text), None),
                            TranscriptResult::Error { error } => (None, Some(error.message)),
                        };
                        send_xr(&xr_out, &DaemonToXr::BridgeTranscript { text, error });
                    }
                    AgentLinkEvent::OpRequest { conn_id, id, op, args } => {
                        match op.as_str() {
                            "asset_put" => {
                                let in_use = in_use_hashes(world_store.entities());
                                match handle_asset_put(&mut asset_cache, &args, &in_use) {
                                    Ok((meta, path, info)) => {
                                        asset_transfer.arrived(&meta.hash, world_assets_open, now_ms);
                                        drain_asset_transfer(
                                            &mut asset_transfer,
                                            &mut asset_cache,
                                            &world_store,
                                            &webrtc,
                                            &xr_out,
                                            world_connected,
                                            world_assets_open,
                                            now_ms,
                                        ).await;
                                        send_xr(
                                            &xr_out,
                                            &DaemonToXr::WorldAssetReady {
                                                hash: meta.hash,
                                                path: path.to_string_lossy().into_owned(),
                                                mime: meta.mime,
                                            },
                                        );
                                        agent_link.send_reply(
                                            conn_id,
                                            PageMessage::OpOk { id, result: info },
                                        );
                                    }
                                    Err(err) => {
                                        agent_link.send_reply(
                                            conn_id,
                                            PageMessage::OpErr { id, error: err },
                                        );
                                    }
                                }
                            }
                            "asset_list" => {
                                agent_link.send_reply(
                                    conn_id,
                                    PageMessage::OpOk {
                                        id,
                                        result: asset_list_json(&asset_cache),
                                    },
                                );
                            }
                            _ => {
                                if xr_out.is_some() {
                                    let op_json = json!({ "id": id, "op": op, "args": args }).to_string();
                                    send_xr(
                                        &xr_out,
                                        &DaemonToXr::BridgeOpRequest {
                                            conn_id,
                                            id,
                                            op_json,
                                        },
                                    );
                                } else {
                                    agent_link.send_reply(
                                        conn_id,
                                        PageMessage::OpErr {
                                            id,
                                            error: OpError::new(
                                                "unavailable",
                                                "vr-lobby-xr is not running",
                                            ),
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
            }
            Some(ev) = pw_rx.recv() => {
                match ev {
                    PwEvent::MicFrame(samples) => {
                        if let Some(ref mut cap) = speech_capture {
                            if !handoff.paused {
                                cap.push(&samples);
                            }
                        }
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
                        if handoff.paused && speech_capture.take().is_some() && world_connected {
                            webrtc.send_world(WorldMessage::WorldTalk { on: false }).await;
                        }
                        if let Some(ref mut p) = playback {
                            p.set_silenced(handoff.paused);
                        }
                        send_voice_state(user_muted, &handoff);
                        send_status(
                            &xr_out,
                            &local_display_name,
                            &connection_state,
                            &remote_display_name,
                            user_muted || handoff.paused,
                            &handoff,
                        );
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
                        send_status(
                            &xr_out,
                            &local_display_name,
                            &connection_state,
                            &remote_display_name,
                            user_muted || handoff.paused,
                            &handoff,
                        );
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
                    XrToDaemon::WorldEngines(engines) => {
                        if let Some(msg) = world_store.set_engines(engines) {
                            if world_connected {
                                webrtc.send_world(msg).await;
                            }
                        }
                    }
                    XrToDaemon::WorldOp(op) => {
                        world_store.apply_local_outbound(&op);
                        if world_connected {
                            webrtc.send_world(*op).await;
                        }
                    }
                    XrToDaemon::WorldStateRaw(raw) => {
                        if world_connected {
                            webrtc.try_send_world_state(raw);
                        }
                    }
                    XrToDaemon::WorldAssetsWanted(hashes) => {
                        for hash in hashes {
                            if let Some(meta) = asset_cache.get(&hash) {
                                let path = asset_cache.root().join(&hash);
                                send_xr(
                                    &xr_out,
                                    &DaemonToXr::WorldAssetReady {
                                        hash,
                                        path: path.to_string_lossy().into_owned(),
                                        mime: meta.mime,
                                    },
                                );
                            } else {
                                asset_transfer.want(hash, world_assets_open, now_ms);
                            }
                        }
                        drain_asset_transfer(
                            &mut asset_transfer,
                            &mut asset_cache,
                            &world_store,
                            &webrtc,
                            &xr_out,
                            world_connected,
                            world_assets_open,
                            now_ms,
                        ).await;
                    }
                    XrToDaemon::WorldSoundCommands(cmds) => {
                        for cmd in cmds {
                            match cmd {
                                SoundIpcCmd::LoadBuffer { hash, path, mime } => {
                                    let p = PathBuf::from(&path);
                                    if !is_path_inside_cache(asset_cache.root(), &p) {
                                        log::warn!("Rejected world sound path outside cache or invalid: {path}");
                                        continue;
                                    }
                                    if loaded_sound_buffers.contains(&hash)
                                        || sound_queue.is_decoding(&hash)
                                    {
                                        continue;
                                    }
                                    sound_queue.mark_decoding(hash.clone());
                                    let cache_root = asset_cache.root().to_path_buf();
                                    let tx = sound_dec_tx.clone();
                                    tokio::task::spawn_blocking(move || {
                                        let result = read_cache_file_safe(&cache_root, &p).and_then(
                                            |bytes| match decode_audio_pcm48k(&bytes) {
                                                Ok(dec) => Ok((dec.samples, dec.channels)),
                                                Err(err) if mime == WorldAssetMime::AudioOgg => {
                                                    decode_ogg_opus_pcm48k(&bytes).map_err(|oe| {
                                                        format!("{err}; opus fallback: {oe}")
                                                    })
                                                }
                                                Err(err) => Err(err.message),
                                            },
                                        );
                                        let _ = tx.blocking_send(SoundDecodeResult { hash, result });
                                    });
                                }
                                SoundIpcCmd::Play {
                                    id,
                                    hash,
                                    pos,
                                    volume,
                                    looping,
                                    ref_distance,
                                    offset_sec,
                                } => {
                                    sound_queue.cancel_entity(&id);
                                    let played = playback.as_mut().is_some_and(|pb| {
                                        pb.play_world_sound(
                                            &id,
                                            &hash,
                                            pos,
                                            volume,
                                            looping,
                                            ref_distance,
                                            offset_sec,
                                        )
                                    });
                                    if !played && sound_queue.is_decoding(&hash) {
                                        sound_queue.defer_play(
                                            &hash,
                                            PendingPlay {
                                                id,
                                                pos,
                                                volume,
                                                looping,
                                                ref_distance,
                                                offset_sec,
                                            },
                                        );
                                    }
                                }
                                SoundIpcCmd::Stop { id } => {
                                    sound_queue.cancel_entity(&id);
                                    if let Some(ref mut pb) = playback {
                                        pb.stop_world_sound(&id);
                                    }
                                }
                                SoundIpcCmd::SetPose { id, pos } => {
                                    sound_queue.update_pose(&id, pos);
                                    if let Some(ref mut pb) = playback {
                                        pb.set_world_sound_pose(&id, pos);
                                    }
                                }
                                SoundIpcCmd::StopAll => {
                                    sound_queue.clear();
                                    if let Some(ref mut pb) = playback {
                                        pb.stop_all_world_sounds();
                                    }
                                }
                            }
                        }
                    }
                    XrToDaemon::PlayEarcon { start } => {
                        if let Some(ref mut pb) = playback {
                            pb.play_earcon(start);
                        }
                    }
                    XrToDaemon::AgentTalk {
                        active,
                        pointing_at,
                        head_pos,
                        head_rot,
                    } => {
                        if active {
                            if !handoff.paused && speech_capture.is_none() {
                                speech_capture =
                                    Some(SpeechCapture::new(pointing_at, head_pos, head_rot));
                                if let Some(ref mut pb) = playback {
                                    pb.play_earcon(true);
                                }
                                if world_connected {
                                    webrtc.send_world(WorldMessage::WorldTalk { on: true }).await;
                                }
                            }
                        } else if let Some(cap) = speech_capture.take() {
                            if let Some(ref mut pb) = playback {
                                pb.play_earcon(false);
                            }
                            if world_connected {
                                webrtc.send_world(WorldMessage::WorldTalk { on: false }).await;
                            }
                            if let Some(pcm) = cap.finalize_pcm() {
                                let _ = agent_link.send_speech(
                                    pcm,
                                    role.peer_id(),
                                    now_ms,
                                    cap.pointing_at,
                                    Some(PlayerHead {
                                        pos: cap.head_pos,
                                        rot: cap.head_rot,
                                    }),
                                );
                            }
                        }
                    }
                    XrToDaemon::BridgeReply { conn_id, msg_json } => {
                        agent_link.send_raw_reply(conn_id, msg_json);
                    }
                    XrToDaemon::BridgeWorldNotice(raw_json) => {
                        if let Ok(notice) = serde_json::from_str::<WorldNotice>(&raw_json) {
                            let _ = agent_link.send_world_notice(notice);
                        } else {
                            log::debug!("Dropped invalid BridgeWorldNotice JSON");
                        }
                    }
                    XrToDaemon::BridgeConfig {
                        enabled,
                        url,
                        token,
                        allow_tailnet,
                    } => {
                        if !enabled {
                            agent_link.disconnect();
                        } else if let Some((resolved_url, resolved_token)) =
                            resolve_bridge_target(url.as_deref(), token.as_deref(), allow_tailnet)
                        {
                            agent_link.connect(resolved_url, resolved_token);
                        } else {
                            log::warn!("BridgeConfig enabled without a valid URL/token (allow_tailnet={allow_tailnet})");
                        }
                    }
                    XrToDaemon::GameShelfAction(action) => match action {
                        GameShelfIpcAction::ScanAndPublish => {
                            let tx = shelf_scan_tx.clone();
                            let existing_choices = shelf_choices.clone();
                            tokio::task::spawn_blocking(move || {
                                let cfg = SteamScanConfig::default();
                                let scan = scan_steam_library(&cfg);
                                let mut arts = Vec::new();
                                for g in scan.all_entries() {
                                    if existing_choices.get(&g.app_id) == Some(&true) {
                                        if let Ok(Some(b64)) = load_cover_art_b64(&cfg.steam_root, g.app_id) {
                                            arts.push((g.app_id, b64));
                                        }
                                    }
                                }
                                let _ = tx.blocking_send(ShelfScanDone { scan, arts });
                            });
                        }
                        GameShelfIpcAction::SetChoice { app_id, approved } => {
                            shelf_choices.insert(app_id, approved);
                            if let Err(e) = save_choices(&choices_path, &shelf_choices) {
                                log::warn!("Failed saving shelf choices to {}: {e}", choices_path.display());
                            }
                            if let Some(ref scan) = steam_scan {
                                let shelf = build_shelf_state(scan, &shelf_choices);
                                approved_games = shelf.approved;
                                approved_steam_ids = shelf.approved_ids;
                                shelf_candidates = shelf.candidates;
                                shelf_problem = shelf.problem;
                                send_local_shelf(&xr_out, scan, &approved_games, &shelf_candidates, &shelf_problem);
                                webrtc
                                    .send_control(ControlMessage::GameLibrary {
                                        peer_id: role.peer_id(),
                                        games: approved_games.clone(),
                                    })
                                    .await;
                                if approved {
                                    let b64 = match local_art_cache.get(&app_id).cloned() {
                                        Some(cached) => Some(cached),
                                        None => {
                                            let cfg = SteamScanConfig::default();
                                            match tokio::task::spawn_blocking(move || {
                                                load_cover_art_b64(&cfg.steam_root, app_id)
                                            }).await {
                                                Ok(Ok(Some(b))) => {
                                                    local_art_cache.insert(app_id, b.clone());
                                                    Some(b)
                                                }
                                                _ => None,
                                            }
                                        }
                                    };
                                    if let Some(jpeg_b64) = b64 {
                                        send_xr(&xr_out, &DaemonToXr::LocalGameArt { app_id, jpeg_b64: jpeg_b64.clone() });
                                        webrtc
                                            .send_control(ControlMessage::GameArt { app_id, jpeg_b64 })
                                            .await;
                                    }
                                }
                            }
                        }
                        GameShelfIpcAction::LaunchApp { app_id } => {
                            match build_launch_command(app_id, &approved_steam_ids, &[]) {
                                Ok(launch) => {
                                    log::info!("Launching approved Steam game app_id={app_id} ({} {:?})", launch.program, launch.args);
                                    let mut cmd = launch.to_std_command();
                                    cmd.stdin(Stdio::null())
                                        .stdout(Stdio::null())
                                        .stderr(Stdio::null());
                                    match cmd.spawn() {
                                        Ok(_) => {
                                            send_xr(
                                                &xr_out,
                                                &DaemonToXr::ShutdownForGameLaunch { app_id },
                                            );
                                        }
                                        Err(e) => {
                                            log::error!("Failed to spawn launch command for {app_id}: {e}");
                                        }
                                    }
                                }
                                Err(e) => {
                                    log::warn!("Blocked launch request for app_id={app_id}: {e}");
                                }
                            }
                        }
                        GameShelfIpcAction::SetDisplayName(new_name) => {
                            let trimmed: String = new_name.trim().chars().take(64).collect();
                            if !trimmed.is_empty() {
                                local_display_name = trimmed;
                                webrtc
                                    .send_control(ControlMessage::PeerInfo {
                                        peer_id: role.peer_id(),
                                        display_name: local_display_name.clone(),
                                        platform: Platform::SteamFrame,
                                        seat_index: None,
                                    })
                                    .await;
                                send_status(
                                    &xr_out,
                                    &local_display_name,
                                    &connection_state,
                                    &remote_display_name,
                                    user_muted || handoff.paused,
                                    &handoff,
                                );
                            }
                        }
                        GameShelfIpcAction::ResetLink => {
                            if let Err(e) = clear_stored_lobby(&store_path) {
                                log::warn!("Failed to clear stored lobby key: {e}");
                            } else {
                                log::info!("Cleared stored lobby key at {} (takes effect on next daemon restart)", store_path.display());
                            }
                        }
                        GameShelfIpcAction::SetScreenLimits { max_pixels, max_fps } => {
                            webrtc.set_screen_limits(max_pixels, max_fps).await;
                        }
                        GameShelfIpcAction::StopMoonlight => {
                            if let Some(ref sc_tx) = sidecar_out {
                                if let Ok(frame) = encode_daemon_to_sidecar(&DaemonToSidecar::Shutdown) {
                                    let _ = sc_tx.try_send(frame);
                                }
                            }
                        }
                    },
                    XrToDaemon::Ping => {}
                }
            }
            Some(ev) = webrtc_ev_rx.recv() => {
                match ev {
                    WebRtcEvent::Status(s) => log::info!("{s}"),
                    WebRtcEvent::ConnectionState(st) => {
                        connection_state = st;
                        send_status(
                            &xr_out,
                            &local_display_name,
                            &connection_state,
                            &remote_display_name,
                            user_muted || handoff.paused,
                            &handoff,
                        );
                    }
                    WebRtcEvent::Control(ctrl) => {
                        match ctrl {
                            ControlMessage::PeerInfo { ref display_name, .. } => {
                                remote_display_name = display_name.clone();
                                send_voice_state(user_muted, &handoff);
                                send_status(
                                    &xr_out,
                                    &local_display_name,
                                    &connection_state,
                                    &remote_display_name,
                                    user_muted || handoff.paused,
                                    &handoff,
                                );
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
                                if !approved_games.is_empty() {
                                    webrtc
                                        .send_control(ControlMessage::GameLibrary {
                                            peer_id: role.peer_id(),
                                            games: approved_games.clone(),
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
                                log::info!("Remote game_library received ({} games)", games.len());
                                remote_game_library = Some(ctrl.clone());
                            }
                            _ => {}
                        }
                        send_xr(&xr_out, &DaemonToXr::Control(ctrl));
                    }
                    WebRtcEvent::AvatarPacket { recv_ms, bytes } => {
                        send_xr(&xr_out, &DaemonToXr::RemoteAvatarRaw { recv_ms, bytes });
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
                        send_xr(
                            &xr_out,
                            &DaemonToXr::VideoAccessUnit {
                                pts_us,
                                keyframe,
                                data,
                            },
                        );
                    }
                    WebRtcEvent::VideoEnded => {
                        send_xr(&xr_out, &DaemonToXr::VideoEnded);
                    }
                    WebRtcEvent::KeyframeRequested => {
                        if local_share_source == LocalShareSource::Moonlight {
                            if let Some(ref sc_tx) = sidecar_out {
                                if let Ok(frame) = encode_daemon_to_sidecar(&DaemonToSidecar::RequestKeyframe) {
                                    let _ = sc_tx.try_send(frame);
                                }
                            }
                        } else {
                            send_xr(&xr_out, &DaemonToXr::ForceLocalKeyframe);
                        }
                    }
                    WebRtcEvent::WorldOpen => {
                        world_connected = true;
                        log::info!("Agent world channel opened");
                        let outgoing = world_store.peer_opened();
                        for msg in outgoing {
                            webrtc.send_world(msg).await;
                        }
                        send_xr(
                            &xr_out,
                            &DaemonToXr::WorldSync(world_store.snapshot_sync_payload(true)),
                        );
                        drain_asset_transfer(
                            &mut asset_transfer,
                            &mut asset_cache,
                            &world_store,
                            &webrtc,
                            &xr_out,
                            true,
                            world_assets_open,
                            now_ms,
                        ).await;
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
                                send_xr(&xr_out, &DaemonToXr::ProtocolNotice(notice));
                            }
                        }
                        send_xr(
                            &xr_out,
                            &DaemonToXr::WorldSync(world_store.snapshot_sync_payload(false)),
                        );
                    }
                    WebRtcEvent::WorldAssetsOpen => {
                        world_assets_open = true;
                        log::info!("Agent world-assets channel opened");
                        asset_transfer.opened(true, now_ms);
                        drain_asset_transfer(
                            &mut asset_transfer,
                            &mut asset_cache,
                            &world_store,
                            &webrtc,
                            &xr_out,
                            world_connected,
                            true,
                            now_ms,
                        ).await;
                    }
                    WebRtcEvent::WorldAssetsClose => {
                        world_assets_open = false;
                        log::info!("Agent world-assets channel closed");
                        asset_transfer.closed();
                    }
                    WebRtcEvent::WorldAssetChunk(bytes) => {
                        asset_transfer.handle_chunk(&bytes, world_assets_open, now_ms);
                        drain_asset_transfer(
                            &mut asset_transfer,
                            &mut asset_cache,
                            &world_store,
                            &webrtc,
                            &xr_out,
                            world_connected,
                            world_assets_open,
                            now_ms,
                        ).await;
                    }
                    WebRtcEvent::WorldAssetsDrained { buffered_bytes } => {
                        asset_transfer.drained(buffered_bytes, |chunk| {
                            webrtc.try_send_world_asset_chunk(chunk)
                        });
                    }
                    WebRtcEvent::WorldRawJson(raw) => match parse_world_message(&raw) {
                        Ok(ParsedWorldMessage::Message(msg)) => {
                            // Intercept asset, talk, and script messages BEFORE world_store.handle_message,
                            // which still unconditionally answers world_asset_need with world_asset_none.
                            if matches!(
                                *msg,
                                WorldMessage::WorldAssetNeed { .. }
                                    | WorldMessage::WorldAssetMeta { .. }
                                    | WorldMessage::WorldAssetNone { .. }
                            ) {
                                asset_transfer.handle_message(&msg, world_assets_open, now_ms);
                                drain_asset_transfer(
                                    &mut asset_transfer,
                                    &mut asset_cache,
                                    &world_store,
                                    &webrtc,
                                    &xr_out,
                                    world_connected,
                                    world_assets_open,
                                    now_ms,
                                ).await;
                            } else if let WorldMessage::WorldTalk { on } = &*msg {
                                if let Some(ref mut pb) = playback {
                                    pb.play_peer_earcon(*on, 0.6);
                                }
                            } else if matches!(
                                *msg,
                                WorldMessage::WorldScript { .. }
                                    | WorldMessage::WorldScriptEnd { .. }
                            ) {
                                send_xr(&xr_out, &DaemonToXr::WorldScriptMessage(msg));
                            } else {
                                let (outgoing, deltas) = world_store.handle_message(*msg);
                                for out_msg in outgoing {
                                    webrtc.send_world(out_msg).await;
                                }
                                for delta in deltas {
                                    send_xr(&xr_out, &DaemonToXr::WorldDelta(Box::new(delta)));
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
                            send_xr(&xr_out, &DaemonToXr::ProtocolNotice(notice));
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
                            send_xr(&xr_out, &DaemonToXr::ProtocolNotice(notice));
                        }
                        Err(e) => {
                            log::warn!("Dropped invalid world message: {e}");
                        }
                    },
                    WebRtcEvent::WorldStateRaw { recv_ms, bytes } => {
                        send_xr(&xr_out, &DaemonToXr::WorldStateRaw { recv_ms, bytes });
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
                        send_xr(&xr_out, &DaemonToXr::ProtocolNotice(notice));
                    }
                }
            }
        }
    }

    if let Some(ref mut pb) = playback {
        pb.clear_world_buffers();
    }
    loaded_sound_buffers.clear();
    sound_queue.clear();
    agent_link.shutdown();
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
    conn_id: u64,
    stream: UnixStream,
    in_tx: mpsc::Sender<XrToDaemon>,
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
        if let Ok(msg) = decode_xr_to_daemon(&body) {
            if in_tx.send(msg).await.is_err() {
                break;
            }
        }
    }
    write_task.abort();
    let _ = disc_tx.try_send(conn_id);
    log::info!("vr-lobby-xr disconnected (conn_id={conn_id})");
}
