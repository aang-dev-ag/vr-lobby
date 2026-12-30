//! Standalone GPL-3.0-or-later Moonlight/Sunshine receiver sidecar for `vr-lobby`.
//!
//! Connects to a Sunshine/Apollo host over Moonlight protocol, requests H.264 Annex-B
//! video, and streams it over a local Unix socket (a named pipe on Windows) to `vr-lobby-daemon`
//! or `vr-lobby-bridge`, for viewing and WebRTC forwarding without transcoding.

mod au;
mod devices;
mod identity;
mod ipc;
mod ipc_input;
mod keyboard;
mod pointer;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use moonlight_common::crypto::rustcrypto;
use moonlight_common::proto::stream::audio::stream::AudioStreamEvent;
use moonlight_common::proto::stream::control::stream::ControlStreamEvent;
use moonlight_common::proto::stream::video::stream::VideoStreamEvent;
use moonlight_common::tokio::{MoonlightClient, MoonlightStreamEvent};
use moonlight_common::types::app::App;
use moonlight_common::types::audio::AudioConfig;
use moonlight_common::types::connection::{
    EncryptionFlags, MoonlightStreamSettings, StreamingConfig,
};
use moonlight_common::types::control::ActiveGamepads;
use moonlight_common::types::control::packet::ControlPacket;
use moonlight_common::types::http::pair::PairPin;
use moonlight_common::types::http::{DEFAULT_HTTP_PORT, DEFAULT_UNIQUE_ID};
use moonlight_common::types::server::apollo::ApolloPermissions;
use moonlight_common::types::video::{ColorRange, ColorSpace, VideoCapabilities, VideoFormats};
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::au::{AuAssembler, Codec};
use crate::identity::{HostMeta, default_config_dir, load_identity, save_identity};
use crate::ipc::{
    DaemonToSidecar, SidecarToDaemon, decode_daemon_to_sidecar, default_moonlight_sock_path,
    encode_sidecar_to_daemon, read_ipc_frame_async,
};

#[derive(Parser, Debug)]
#[command(name = "vr-lobby-moonlight", version)]
struct Cli {
    /// Override per-host config directory (default: $XDG_CONFIG_HOME/vr-lobby/moonlight).
    #[arg(long, global = true)]
    config_dir: Option<PathBuf>,
    /// Sunshine/Apollo HTTP port.
    #[arg(long, global = true, default_value_t = DEFAULT_HTTP_PORT)]
    port: u16,
    /// Override Moonlight client unique ID (16 hex chars).
    #[arg(long, global = true)]
    unique_id: Option<String>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand, Debug)]
enum Command {
    /// Query Sunshine/Apollo server info.
    Info { host: String },
    /// Pair this client with a Sunshine/Apollo host via a 4-digit PIN.
    Pair {
        host: String,
        #[arg(long, default_value = "vr-lobby-frame")]
        name: String,
        /// Optional 4-digit PIN (random if omitted).
        #[arg(long)]
        pin: Option<String>,
    },
    /// List available apps on a paired host.
    Apps { host: String },
    /// Start a stream and forward its access units to what listens on the socket.
    Stream {
        host: String,
        /// App ID or case-insensitive title (default: "Desktop", else first app).
        #[arg(long, default_value = "Desktop")]
        app: String,
        #[arg(long, default_value_t = 1920)]
        width: u32,
        #[arg(long, default_value_t = 1080)]
        height: u32,
        #[arg(long, default_value_t = 30)]
        fps: u32,
        /// Target video bitrate in kbps.
        #[arg(long, default_value_t = 6000)]
        bitrate: u32,
        #[arg(long, default_value_t = 1024)]
        packet_size: u32,
        /// Override display label sent to `vr-lobby-daemon`.
        #[arg(long)]
        label: Option<String>,
        #[arg(long)]
        daemon_sock: Option<PathBuf>,
        /// Do not connect to `vr-lobby-daemon` (for standalone diagnostics).
        #[arg(long)]
        no_daemon: bool,
        /// The picture's codec.
        #[arg(long, value_enum, default_value_t)]
        codec: Codec,
        /// Forward the host's sound too, as Opus packets.
        #[arg(long)]
        audio: bool,
        /// Optional path to dump the assembled access units.
        #[arg(long)]
        dump_h264: Option<PathBuf>,
        /// Stop automatically after receiving this many video frames.
        #[arg(long)]
        max_frames: Option<u64>,
        /// Mute audio on the host PC instead of keeping local host playback on.
        #[arg(long)]
        mute_host_audio: bool,
        /// Disable video packet encryption (audio remains encrypted).
        #[arg(long)]
        no_video_encryption: bool,
        /// Cancel/quit the launched app on the host when exiting.
        #[arg(long)]
        quit_app_on_exit: bool,
    },
    /// Cancel the currently running app session on a paired host.
    Cancel { host: String },
}

fn new_client(host: &str, port: u16, unique_id: &str) -> Result<MoonlightClient> {
    #[allow(deprecated)]
    let provider = &rustcrypto::CRYPTO_PROVIDER;
    MoonlightClient::new(
        host.to_string(),
        port,
        Some(unique_id.to_string()),
        provider,
    )
    .map_err(|e| anyhow::anyhow!("creating Moonlight client: {e}"))
}

fn parse_pin(raw: &str) -> Result<PairPin> {
    let bytes = raw.as_bytes();
    if bytes.len() != 4 || !bytes.iter().all(u8::is_ascii_digit) {
        bail!("PIN must be exactly 4 ASCII digits, got '{raw}'");
    }
    PairPin::from_array([
        bytes[0] - b'0',
        bytes[1] - b'0',
        bytes[2] - b'0',
        bytes[3] - b'0',
    ])
    .context("invalid PIN digits")
}

fn generate_random_pin() -> Result<PairPin> {
    let mut raw = [0u8; 4];
    #[allow(deprecated)]
    rustcrypto::CRYPTO_PROVIDER
        .random_provider
        .random_bytes(&mut raw)
        .map_err(|e| anyhow::anyhow!("generating random PIN: {e}"))?;
    PairPin::from_array([raw[0] % 10, raw[1] % 10, raw[2] % 10, raw[3] % 10])
        .context("building generated PIN")
}

fn select_app<'a>(apps: &'a [App], query: &str, is_default: bool) -> Result<&'a App> {
    if apps.is_empty() {
        bail!("host returned an empty app list");
    }
    if let Ok(id) = query.parse::<u32>()
        && let Some(app) = apps.iter().find(|a| a.id.0 == id)
    {
        return Ok(app);
    }
    if let Some(app) = apps
        .iter()
        .find(|a| a.title.eq_ignore_ascii_case(query.trim()))
    {
        return Ok(app);
    }
    if is_default {
        warn!(
            "app '{query}' not found; falling back to first app '{}'",
            apps[0].title
        );
        return Ok(&apps[0]);
    }
    let available: Vec<String> = apps
        .iter()
        .map(|a| format!("{} ({})", a.title, a.id.0))
        .collect();
    bail!(
        "app '{query}' not found on host (available: {})",
        available.join(", ")
    );
}

async fn connect_daemon_ipc(
    sock_path: &Path,
) -> Result<(
    mpsc::Sender<Vec<u8>>,
    mpsc::Receiver<DaemonToSidecar>,
    tokio::task::JoinHandle<()>,
    tokio::task::JoinHandle<()>,
)> {
    let stream = ipc::connect(sock_path).await.with_context(|| {
        format!(
            "connecting to the moonlight socket at {} (is what listens there running?)",
            sock_path.display()
        )
    })?;
    let (mut reader, mut writer) = tokio::io::split(stream);
    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(32);
    let (in_tx, in_rx) = mpsc::channel::<DaemonToSidecar>(32);

    let write_task = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if let Err(e) = writer.write_all(&frame).await {
                warn!("daemon IPC write error: {e}");
                break;
            }
        }
    });
    let read_task = tokio::spawn(async move {
        while let Ok(Some(body)) = read_ipc_frame_async(&mut reader).await {
            match decode_daemon_to_sidecar(&body) {
                Ok(msg) => {
                    if in_tx.send(msg).await.is_err() {
                        break;
                    }
                }
                Err(e) => {
                    warn!("ignoring invalid daemon IPC message: {e}");
                }
            }
        }
    });
    Ok((out_tx, in_rx, write_task, read_task))
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();
    let config_dir = cli.config_dir.unwrap_or_else(default_config_dir);
    let default_uid = cli
        .unique_id
        .clone()
        .unwrap_or_else(|| DEFAULT_UNIQUE_ID.to_string());

    match cli.command {
        Command::Info { host } => {
            let stored = load_identity(&config_dir, &host)?;
            let uid = cli
                .unique_id
                .as_deref()
                .or_else(|| stored.as_ref().map(|s| s.meta.unique_id.as_str()))
                .unwrap_or(DEFAULT_UNIQUE_ID);
            let mut client = new_client(&host, cli.port, uid)?;
            if let Some(id) = stored {
                client
                    .set_identity(id.client_cert, id.client_key, id.server_cert)
                    .map_err(|e| anyhow::anyhow!("loading stored identity: {e}"))?;
            }
            let info = client.server_info().await.map_err(|e| {
                anyhow::anyhow!("querying serverinfo from {host}:{}: {e}", cli.port)
            })?;
            println!("hostname: {}", info.host_name);
            println!("app_version: {}", info.app_version);
            println!("server_type: {:?}", info.app_version.server_type);
            println!("state: {}", info.state.as_str());
            println!("paired: {}", info.paired);
            println!("https_port: {}", info.https_port);
            println!("current_game: {}", info.current_game);
            println!("codec_support: {:?}", info.server_codec_mode_support);
            if let Some(perms) = info.apollo_permissions {
                println!("apollo_permissions: {perms:?}");
            }
            Ok(())
        }
        Command::Pair { host, name, pin } => {
            let pin = match pin {
                Some(ref raw) => parse_pin(raw)?,
                None => generate_random_pin()?,
            };
            #[allow(deprecated)]
            let (client_cert, client_key) = rustcrypto::CRYPTO_PROVIDER
                .certificate_provider
                .generate_new_client_certificate()
                .map_err(|e| anyhow::anyhow!("generating client certificate: {e}"))?;
            let mut client = new_client(&host, cli.port, &default_uid)?;
            println!(
                "Pair PIN: {pin}\nEnter PIN {pin} on the host web UI (e.g. https://{host}:47990/pin) as device '{name}'."
            );
            client
                .pair(client_cert.clone(), client_key.clone(), name.clone(), pin)
                .await
                .map_err(|e| anyhow::anyhow!("pairing with {host}:{}: {e}", cli.port))?;
            let (_, _, server_cert) = client
                .identity()
                .context("pairing succeeded without returning server identity")?;
            let meta = HostMeta {
                host: host.clone(),
                http_port: cli.port,
                unique_id: default_uid,
                device_name: name,
            };
            let saved_dir = save_identity(
                &config_dir,
                &host,
                &client_cert,
                &client_key,
                &server_cert,
                &meta,
            )?;
            println!(
                "Paired successfully. Identity saved to {}",
                saved_dir.display()
            );
            Ok(())
        }
        Command::Apps { host } => {
            let id = load_identity(&config_dir, &host)?
                .with_context(|| format!("host '{host}' is not paired yet: run `vr-lobby-bridge video pair <source id>`, or `pair {host}` with this program"))?;
            let uid = cli.unique_id.as_deref().unwrap_or(&id.meta.unique_id);
            let mut client = new_client(&host, cli.port, uid)?;
            client
                .set_identity(id.client_cert, id.client_key, id.server_cert)
                .map_err(|e| anyhow::anyhow!("setting identity: {e}"))?;
            let apps = client
                .app_list()
                .await
                .map_err(|e| anyhow::anyhow!("fetching app list: {e}"))?;
            for app in apps {
                println!("{}\t{}", app.id.0, app.title);
            }
            Ok(())
        }
        Command::Cancel { host } => {
            let id = load_identity(&config_dir, &host)?
                .with_context(|| format!("host '{host}' is not paired yet: run `vr-lobby-bridge video pair <source id>`, or `pair {host}` with this program"))?;
            let uid = cli.unique_id.as_deref().unwrap_or(&id.meta.unique_id);
            let mut client = new_client(&host, cli.port, uid)?;
            client
                .set_identity(id.client_cert, id.client_key, id.server_cert)
                .map_err(|e| anyhow::anyhow!("setting identity: {e}"))?;
            let cancelled = client
                .cancel()
                .await
                .map_err(|e| anyhow::anyhow!("cancelling session: {e}"))?;
            println!("cancelled: {cancelled}");
            Ok(())
        }
        Command::Stream {
            host,
            app,
            width,
            height,
            fps,
            bitrate,
            packet_size,
            label,
            daemon_sock,
            no_daemon,
            codec,
            audio,
            dump_h264,
            max_frames,
            mute_host_audio,
            no_video_encryption,
            quit_app_on_exit,
        } => {
            let id = load_identity(&config_dir, &host)?
                .with_context(|| format!("host '{host}' is not paired yet: run `vr-lobby-bridge video pair <source id>`, or `pair {host}` with this program"))?;
            let uid = cli.unique_id.as_deref().unwrap_or(&id.meta.unique_id);
            let mut client = new_client(&host, cli.port, uid)?;
            client
                .set_identity(id.client_cert, id.client_key, id.server_cert)
                .map_err(|e| anyhow::anyhow!("setting identity: {e}"))?;

            let info = client
                .server_info()
                .await
                .map_err(|e| anyhow::anyhow!("fetching server info: {e}"))?;
            let apps = client
                .app_list()
                .await
                .map_err(|e| anyhow::anyhow!("fetching app list: {e}"))?;
            let selected_app = select_app(&apps, &app, app.eq_ignore_ascii_case("Desktop"))?;
            // Apollo says what this client may do; Sunshine has no such limits.
            let takes_mouse = info
                .apollo_permissions
                .as_ref()
                .is_none_or(|p| p.contains(ApolloPermissions::INPUT_MOUSE));
            let takes_keyboard = info
                .apollo_permissions
                .as_ref()
                .is_none_or(|p| p.contains(ApolloPermissions::INPUT_KEYBOARD));
            let allows_touch = info.apollo_permissions.as_ref().is_none_or(|p| {
                p.contains(ApolloPermissions::INPUT_TOUCH)
                    && p.contains(ApolloPermissions::INPUT_PEN)
            });
            let takes_gamepad = info
                .apollo_permissions
                .as_ref()
                .is_none_or(|p| p.contains(ApolloPermissions::INPUT_CONTROLLER));
            let stream_label =
                label.unwrap_or_else(|| format!("{}: {}", info.host_name, selected_app.title));

            let mut settings = MoonlightStreamSettings {
                width,
                height,
                fps,
                fps_x100: fps * 100,
                bitrate,
                packet_size,
                encryption_flags: if no_video_encryption {
                    EncryptionFlags::AUDIO
                } else {
                    EncryptionFlags::all()
                },
                streaming_remotely: StreamingConfig::Auto,
                sops: true,
                hdr: false,
                supported_video_formats: match codec {
                    Codec::H264 => VideoFormats::H264,
                    Codec::H265 => VideoFormats::H265,
                    Codec::Av1 => VideoFormats::AV1_MAIN8,
                },
                color_space: ColorSpace::Rec709,
                color_range: ColorRange::Limited,
                local_audio_play_mode: !mute_host_audio,
                audio_config: AudioConfig::STEREO,
                gamepads_attached: ActiveGamepads::empty(),
                gamepads_persist_after_disconnect: false,
                enable_mic: false,
            };
            settings
                .adjust_for_server(
                    info.app_version,
                    &info.gfe_version,
                    info.server_codec_mode_support,
                )
                .map_err(|e| anyhow::anyhow!("adjusting stream settings for host: {e}"))?;

            info!(
                host = %host,
                app = %selected_app.title,
                app_id = selected_app.id.0,
                width = settings.width,
                height = settings.height,
                fps = settings.fps,
                bitrate = settings.bitrate,
                ?codec,
                audio,
                "starting Moonlight stream (pass-through)"
            );
            let asked = settings.supported_video_formats;
            let mut stream = client
                .start_stream(settings, VideoCapabilities::default(), selected_app.id)
                .await
                .map_err(|e| anyhow::anyhow!("starting Moonlight stream: {e}"))?;
            let video_setup = stream.video_setup();
            // The library would otherwise fall back to a codec that was not asked for.
            let got = VideoFormats::from_bits_truncate(video_setup.format as u32);
            if !asked.intersects(got) {
                let _ = stream.disconnect();
                bail!(
                    "the host cannot send {codec:?}; it offers {:?}",
                    video_setup.format
                );
            }
            info!(
                format = ?video_setup.format,
                width = video_setup.width,
                height = video_setup.height,
                redraw_rate = video_setup.redraw_rate,
                "Moonlight video stream ready"
            );

            let mut dump_file = match dump_h264 {
                Some(ref path) => Some(
                    tokio::fs::File::create(path)
                        .await
                        .with_context(|| format!("creating dump file {}", path.display()))?,
                ),
                None => None,
            };

            let (ipc_out, mut ipc_in, write_task, read_task) = if no_daemon {
                (None, None, None, None)
            } else {
                let sock_path = daemon_sock.unwrap_or_else(default_moonlight_sock_path);
                let (tx, rx, wt, rt) = connect_daemon_ipc(&sock_path).await?;
                let started = encode_sidecar_to_daemon(&SidecarToDaemon::StreamStarted {
                    width: video_setup.width,
                    height: video_setup.height,
                    fps: video_setup.redraw_rate,
                    label: stream_label.clone(),
                    pointer: takes_mouse,
                    keyboard: takes_keyboard,
                    audio,
                    touch: allows_touch && stream.host_features().touch,
                    gamepad: takes_gamepad,
                })?;
                let _ = tx.send(started).await;
                info!(sock = %sock_path.display(), label = %stream_label, "connected to vr-lobby-daemon");
                (Some(tx), Some(rx), Some(wt), Some(rt))
            };

            let mut assembler = AuAssembler::new(codec, video_setup.redraw_rate);
            let mut devices = devices::Devices::default();
            let mut pointer = pointer::Pointer::new(video_setup.width, video_setup.height);
            let mut keyboard = keyboard::Keyboard::default();
            let mut frames_received = 0u64;
            let mut frames_dropped = 0u64;
            let mut last_idr_req: Option<Instant> = None;
            let mut need_idr = false;
            let min_idr_interval = Duration::from_millis(250);

            loop {
                if !stream.is_alive() {
                    info!("Moonlight stream is no longer alive");
                    break;
                }
                if need_idr && last_idr_req.is_none_or(|t| t.elapsed() >= min_idr_interval) {
                    if let Err(e) = stream.send_raw(ControlPacket::RequestIdr) {
                        warn!("failed to request IDR frame: {e}");
                    }
                    last_idr_req = Some(Instant::now());
                    need_idr = false;
                }

                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {
                        info!("received Ctrl-C; stopping stream");
                        break;
                    }
                    maybe_cmd = async {
                        match ipc_in.as_mut() {
                            Some(rx) => rx.recv().await,
                            None => std::future::pending().await,
                        }
                    } => {
                        match maybe_cmd {
                            Some(DaemonToSidecar::RequestKeyframe) => {
                                need_idr = true;
                            }
                            Some(DaemonToSidecar::Shutdown) => {
                                info!("received Shutdown from vr-lobby-daemon");
                                break;
                            }
                            Some(DaemonToSidecar::Pointer(input)) => {
                                for packet in pointer.packets(input) {
                                    if let Err(e) = stream.send_raw(packet) {
                                        warn!("the pointer could not be sent: {e}");
                                    }
                                }
                            }
                            Some(DaemonToSidecar::Keyboard(input)) => {
                                for packet in keyboard.packets(input) {
                                    if let Err(e) = stream.send_raw(packet) {
                                        warn!("what was typed could not be sent: {e}");
                                    }
                                }
                            }
                            Some(DaemonToSidecar::Touch(input)) => {
                                for packet in devices.touch(input) {
                                    if let Err(e) = stream.send_raw(packet) {
                                        warn!("the touch could not be sent: {e}");
                                    }
                                }
                            }
                            Some(DaemonToSidecar::Gamepad(state)) => {
                                for packet in devices.gamepad(state) {
                                    if let Err(e) = stream.send_raw(packet) {
                                        warn!("the gamepad could not be sent: {e}");
                                    }
                                }
                            }
                            None => {
                                warn!("vr-lobby-daemon IPC closed; stopping stream");
                                break;
                            }
                        }
                    }
                    res = stream.drive() => {
                        let ev = match res {
                            Ok(ev) => ev,
                            Err(e) => {
                                warn!("Moonlight stream error: {e}");
                                break;
                            }
                        };
                        match ev {
                            MoonlightStreamEvent::Video(VideoStreamEvent::OnFrame(frame)) => {
                                if let Some(au) = assembler.assemble(&frame) {
                                    frames_received += 1;
                                    if let Some(ref mut f) = dump_file {
                                        f.write_all(&au.data).await?;
                                    }
                                    if let Some(ref tx) = ipc_out {
                                        let encoded = encode_sidecar_to_daemon(
                                            &SidecarToDaemon::VideoAccessUnit {
                                                pts_us: au.pts_us,
                                                keyframe: au.keyframe,
                                                data: au.data,
                                            },
                                        )?;
                                        match tx.try_send(encoded) {
                                            Ok(()) => {}
                                            Err(mpsc::error::TrySendError::Full(bytes)) => {
                                                if au.keyframe {
                                                    let _ = tx.send(bytes).await;
                                                } else {
                                                    frames_dropped += 1;
                                                    need_idr = true;
                                                }
                                            }
                                            Err(mpsc::error::TrySendError::Closed(_)) => {
                                                warn!("daemon IPC writer closed; stopping stream");
                                                break;
                                            }
                                        }
                                    }
                                    if frames_received == 1
                                        || frames_received == 10
                                        || frames_received.is_multiple_of(60)
                                    {
                                        info!(
                                            frames = frames_received,
                                            dropped = frames_dropped,
                                            last_keyframe = au.keyframe,
                                            "Moonlight video progress"
                                        );
                                    }
                                    if let Some(limit) = max_frames
                                        && frames_received >= limit
                                    {
                                        info!(frames = frames_received, "reached --max-frames limit");
                                        break;
                                    }
                                }
                            }
                            MoonlightStreamEvent::Video(VideoStreamEvent::SignalIdr) => {
                                need_idr = true;
                            }
                            MoonlightStreamEvent::Audio(AudioStreamEvent::OnFrame(frame)) => {
                                if audio && let Some(ref tx) = ipc_out {
                                    let encoded = encode_sidecar_to_daemon(&SidecarToDaemon::AudioPacket {
                                        pts_us: frame.timestamp.as_micros() as u64,
                                        data: frame.buffer.to_vec(),
                                    })?;
                                    // Late sound is worth nothing: a full queue drops it.
                                    let _ = tx.try_send(encoded);
                                }
                            }
                            MoonlightStreamEvent::Control(ControlStreamEvent::Packet(
                                ControlPacket::ControllerRumbleData {
                                    controller_number,
                                    low_frequency,
                                    high_frequency,
                                    ..
                                },
                            )) => {
                                if let Some(ref tx) = ipc_out {
                                    let encoded = encode_sidecar_to_daemon(&SidecarToDaemon::Rumble {
                                        index: controller_number as u8,
                                        low: low_frequency,
                                        high: high_frequency,
                                    })?;
                                    let _ = tx.try_send(encoded);
                                }
                            }
                            MoonlightStreamEvent::Control(ControlStreamEvent::Disconnect) => {
                                info!("Moonlight control stream disconnected");
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }

            // A button or key held when the stream is left would stay down on the host.
            let mut held = pointer.release();
            held.extend(keyboard.release());
            held.extend(devices.release());
            if !held.is_empty() {
                for packet in held {
                    let _ = stream.send_raw(packet);
                }
                // The packets leave as the stream is driven.
                let _ = tokio::time::timeout(Duration::from_millis(150), async {
                    while stream.drive().await.is_ok() {}
                })
                .await;
            }

            if let Some(ref mut f) = dump_file {
                f.flush().await?;
            }
            if let Some(tx) = ipc_out {
                let stopped = encode_sidecar_to_daemon(&SidecarToDaemon::StreamStopped)?;
                let _ = tx.send(stopped).await;
                drop(tx);
            }
            if let Some(rt) = read_task {
                rt.abort();
            }
            if let Some(wt) = write_task {
                let _ = wt.await;
            }
            let _ = stream.disconnect();
            if quit_app_on_exit && let Err(e) = client.cancel().await {
                warn!("failed to cancel host session on exit: {e}");
            }
            info!(
                frames = frames_received,
                dropped = frames_dropped,
                "Moonlight sidecar exited cleanly"
            );
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use moonlight_common::types::app::AppId;

    #[test]
    fn parses_valid_and_invalid_pins() {
        assert_eq!(parse_pin("0429").unwrap().array(), [0, 4, 2, 9]);
        assert!(parse_pin("123").is_err());
        assert!(parse_pin("12345").is_err());
        assert!(parse_pin("12ab").is_err());
    }

    #[test]
    fn selects_app_by_id_title_or_default_fallback() {
        let apps = vec![
            App {
                id: AppId(101),
                title: "Desktop".into(),
                is_hdr_supported: false,
            },
            App {
                id: AppId(202),
                title: "Steam Big Picture".into(),
                is_hdr_supported: false,
            },
        ];
        assert_eq!(select_app(&apps, "202", false).unwrap().id.0, 202);
        assert_eq!(
            select_app(&apps, "steam big picture", false).unwrap().id.0,
            202
        );
        assert_eq!(select_app(&apps, "Missing", true).unwrap().id.0, 101);
        assert!(select_app(&apps, "Missing", false).is_err());
    }
}
