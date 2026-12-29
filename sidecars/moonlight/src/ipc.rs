//! Local IPC wire format matching `frame/crates/proto/src/ipc.rs`: over a Unix domain socket, or a
//! named pipe on Windows.
//!
//! Frame format: `len: u32 BE` (`1 + payload.len()`) | `tag: u8` | `payload`.

use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt};

pub const IPC_MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

const TAG_SIDECAR_STREAM_STARTED: u8 = 0x01;
const TAG_SIDECAR_VIDEO_AU: u8 = 0x02;
const TAG_SIDECAR_STREAM_STOPPED: u8 = 0x03;
const TAG_SIDECAR_AUDIO_PACKET: u8 = 0x04;

const TAG_DAEMON_SIDECAR_REQ_KF: u8 = 0x81;
const TAG_DAEMON_SIDECAR_SHUTDOWN: u8 = 0x82;
const TAG_DAEMON_SIDECAR_POINTER: u8 = 0x83;

/// `vr-lobby-bridge` names the pipe it made; this is only the fallback.
#[cfg(windows)]
pub fn default_moonlight_sock_path() -> PathBuf {
    PathBuf::from(r"\\.\pipe\vr-lobby-moonlight")
}

#[cfg(not(windows))]
pub fn default_moonlight_sock_path() -> PathBuf {
    if let Ok(dir) = std::env::var("XDG_RUNTIME_DIR")
        && !dir.is_empty()
    {
        return PathBuf::from(dir).join("vr-lobby-moonlight.sock");
    }
    let uid = current_uid();
    PathBuf::from(format!("/tmp/vr-lobby-moonlight-{uid}.sock"))
}

#[cfg(unix)]
fn current_uid() -> u32 {
    unsafe { libc::getuid() }
}

#[cfg(all(not(unix), not(windows)))]
fn current_uid() -> u32 {
    0
}

/// Connects to the program that listens: a Unix socket, or a named pipe on Windows.
#[cfg(unix)]
pub async fn connect(path: &std::path::Path) -> std::io::Result<tokio::net::UnixStream> {
    tokio::net::UnixStream::connect(path).await
}

#[cfg(windows)]
pub async fn connect(
    path: &std::path::Path,
) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    /// The pipe exists but its one instance is taken.
    const ERROR_PIPE_BUSY: i32 = 231;
    let mut tries = 0;
    loop {
        match ClientOptions::new().open(path) {
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY) && tries < 50 => {
                tries += 1;
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            outcome => return outcome,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SidecarToDaemon {
    StreamStarted {
        width: u32,
        height: u32,
        fps: u32,
        label: String,
        /// Whether the host takes this client's mouse.
        pointer: bool,
    },
    VideoAccessUnit {
        pts_us: u64,
        keyframe: bool,
        data: Vec<u8>,
    },
    StreamStopped,
    /// One Opus packet of the host's sound, as the host made it: 48 kHz, stereo. `pts_us` counts
    /// from the first packet and skips over packets that were lost.
    AudioPacket {
        pts_us: u64,
        data: Vec<u8>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DaemonToSidecar {
    RequestKeyframe,
    Shutdown,
    /// What the player does with the pointer on the picture.
    Pointer(PointerInput),
}

/// `x` and `y` are across the picture, from its top left: 0 to 65535.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "snake_case")]
pub enum PointerInput {
    Move {
        x: u16,
        y: u16,
    },
    Button {
        x: u16,
        y: u16,
        button: PointerButton,
        down: bool,
    },
    /// 120 a notch, up positive.
    Wheel {
        x: u16,
        y: u16,
        amount: i16,
    },
    /// Lets go of whatever button is held.
    Release,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PointerButton {
    Left,
    Right,
    Middle,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct StreamStartedPayload {
    width: u32,
    height: u32,
    fps: u32,
    label: String,
    #[serde(default)]
    pointer: bool,
}

fn frame_with_tag(tag: u8, payload: &[u8]) -> Result<Vec<u8>> {
    let total = 1 + payload.len();
    if total > IPC_MAX_FRAME_BYTES {
        bail!("IPC frame too large: {total}");
    }
    let mut out = Vec::with_capacity(4 + total);
    out.extend_from_slice(&(total as u32).to_be_bytes());
    out.push(tag);
    out.extend_from_slice(payload);
    Ok(out)
}

pub fn encode_sidecar_to_daemon(msg: &SidecarToDaemon) -> Result<Vec<u8>> {
    match msg {
        SidecarToDaemon::StreamStarted {
            width,
            height,
            fps,
            label,
            pointer,
        } => {
            let p = serde_json::to_vec(&StreamStartedPayload {
                width: *width,
                height: *height,
                fps: *fps,
                label: label.clone(),
                pointer: *pointer,
            })?;
            frame_with_tag(TAG_SIDECAR_STREAM_STARTED, &p)
        }
        SidecarToDaemon::VideoAccessUnit {
            pts_us,
            keyframe,
            data,
        } => {
            let mut p = Vec::with_capacity(9 + data.len());
            p.extend_from_slice(&pts_us.to_le_bytes());
            p.push(u8::from(*keyframe));
            p.extend_from_slice(data);
            frame_with_tag(TAG_SIDECAR_VIDEO_AU, &p)
        }
        SidecarToDaemon::StreamStopped => frame_with_tag(TAG_SIDECAR_STREAM_STOPPED, &[]),
        SidecarToDaemon::AudioPacket { pts_us, data } => {
            let mut p = Vec::with_capacity(8 + data.len());
            p.extend_from_slice(&pts_us.to_le_bytes());
            p.extend_from_slice(data);
            frame_with_tag(TAG_SIDECAR_AUDIO_PACKET, &p)
        }
    }
}

#[cfg(test)]
pub fn decode_sidecar_to_daemon(body: &[u8]) -> Result<SidecarToDaemon> {
    if body.is_empty() {
        bail!("empty sidecar IPC body");
    }
    let tag = body[0];
    let payload = &body[1..];
    match tag {
        TAG_SIDECAR_STREAM_STARTED => {
            let s: StreamStartedPayload = serde_json::from_slice(payload)?;
            Ok(SidecarToDaemon::StreamStarted {
                width: s.width,
                height: s.height,
                fps: s.fps,
                label: s.label,
                pointer: s.pointer,
            })
        }
        TAG_SIDECAR_VIDEO_AU => {
            if payload.len() < 9 {
                bail!("truncated SidecarToDaemon::VideoAccessUnit");
            }
            let pts_us = u64::from_le_bytes(payload[..8].try_into()?);
            let keyframe = payload[8] != 0;
            Ok(SidecarToDaemon::VideoAccessUnit {
                pts_us,
                keyframe,
                data: payload[9..].to_vec(),
            })
        }
        TAG_SIDECAR_STREAM_STOPPED => Ok(SidecarToDaemon::StreamStopped),
        TAG_SIDECAR_AUDIO_PACKET => {
            if payload.len() < 8 {
                bail!("truncated SidecarToDaemon::AudioPacket");
            }
            Ok(SidecarToDaemon::AudioPacket {
                pts_us: u64::from_le_bytes(payload[..8].try_into()?),
                data: payload[8..].to_vec(),
            })
        }
        other => bail!("unknown SidecarToDaemon tag: 0x{other:02x}"),
    }
}

#[cfg(test)]
pub fn encode_daemon_to_sidecar(msg: &DaemonToSidecar) -> Result<Vec<u8>> {
    match msg {
        DaemonToSidecar::RequestKeyframe => frame_with_tag(TAG_DAEMON_SIDECAR_REQ_KF, &[]),
        DaemonToSidecar::Shutdown => frame_with_tag(TAG_DAEMON_SIDECAR_SHUTDOWN, &[]),
        DaemonToSidecar::Pointer(input) => {
            frame_with_tag(TAG_DAEMON_SIDECAR_POINTER, &serde_json::to_vec(input)?)
        }
    }
}

pub fn decode_daemon_to_sidecar(body: &[u8]) -> Result<DaemonToSidecar> {
    if body.is_empty() {
        bail!("empty daemon-to-sidecar IPC body");
    }
    match body[0] {
        TAG_DAEMON_SIDECAR_REQ_KF => Ok(DaemonToSidecar::RequestKeyframe),
        TAG_DAEMON_SIDECAR_SHUTDOWN => Ok(DaemonToSidecar::Shutdown),
        TAG_DAEMON_SIDECAR_POINTER => Ok(DaemonToSidecar::Pointer(serde_json::from_slice(
            &body[1..],
        )?)),
        other => bail!("unknown DaemonToSidecar tag: 0x{other:02x}"),
    }
}

pub async fn read_ipc_frame_async<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Option<Vec<u8>>> {
    let mut hdr = [0u8; 4];
    match reader.read_exact(&mut hdr).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e).context("reading IPC frame header"),
    }
    let len = u32::from_be_bytes(hdr) as usize;
    if len == 0 || len > IPC_MAX_FRAME_BYTES {
        bail!("invalid IPC frame length {len}");
    }
    let mut body = vec![0u8; len];
    reader
        .read_exact(&mut body)
        .await
        .context("reading IPC frame body")?;
    Ok(Some(body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_wire_layout_sidecar_to_daemon() {
        let started = SidecarToDaemon::StreamStarted {
            width: 1920,
            height: 1080,
            fps: 30,
            label: "Desktop".into(),
            pointer: true,
        };
        let encoded = encode_sidecar_to_daemon(&started).unwrap();
        let frame_len = u32::from_be_bytes(encoded[..4].try_into().unwrap()) as usize;
        assert_eq!(frame_len, encoded.len() - 4);
        assert_eq!(encoded[4], TAG_SIDECAR_STREAM_STARTED);
        assert_eq!(decode_sidecar_to_daemon(&encoded[4..]).unwrap(), started);

        let au = SidecarToDaemon::VideoAccessUnit {
            pts_us: 33_333,
            keyframe: true,
            data: vec![0, 0, 0, 1, 0x65, 0x88],
        };
        let encoded = encode_sidecar_to_daemon(&au).unwrap();
        assert_eq!(encoded[4], TAG_SIDECAR_VIDEO_AU);
        assert_eq!(&encoded[5..13], &33_333u64.to_le_bytes());
        assert_eq!(encoded[13], 1);
        assert_eq!(&encoded[14..], &[0, 0, 0, 1, 0x65, 0x88]);
        assert_eq!(decode_sidecar_to_daemon(&encoded[4..]).unwrap(), au);

        let stopped = SidecarToDaemon::StreamStopped;
        let encoded = encode_sidecar_to_daemon(&stopped).unwrap();
        assert_eq!(encoded, vec![0, 0, 0, 1, TAG_SIDECAR_STREAM_STOPPED]);
        assert_eq!(decode_sidecar_to_daemon(&encoded[4..]).unwrap(), stopped);

        let sound = SidecarToDaemon::AudioPacket {
            pts_us: 5_000,
            data: vec![0xec, 1, 2],
        };
        let encoded = encode_sidecar_to_daemon(&sound).unwrap();
        assert_eq!(encoded[4], TAG_SIDECAR_AUDIO_PACKET);
        assert_eq!(&encoded[5..13], &5_000u64.to_le_bytes());
        assert_eq!(&encoded[13..], &[0xec, 1, 2]);
        assert_eq!(decode_sidecar_to_daemon(&encoded[4..]).unwrap(), sound);
    }

    #[test]
    fn roundtrip_and_wire_layout_daemon_to_sidecar() {
        let kf = encode_daemon_to_sidecar(&DaemonToSidecar::RequestKeyframe).unwrap();
        assert_eq!(kf, vec![0, 0, 0, 1, TAG_DAEMON_SIDECAR_REQ_KF]);
        assert_eq!(
            decode_daemon_to_sidecar(&kf[4..]).unwrap(),
            DaemonToSidecar::RequestKeyframe
        );

        let sd = encode_daemon_to_sidecar(&DaemonToSidecar::Shutdown).unwrap();
        assert_eq!(sd, vec![0, 0, 0, 1, TAG_DAEMON_SIDECAR_SHUTDOWN]);
        assert_eq!(
            decode_daemon_to_sidecar(&sd[4..]).unwrap(),
            DaemonToSidecar::Shutdown
        );
    }
}
