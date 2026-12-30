//! Local IPC wire format matching `frame/crates/proto/src/ipc.rs`: over a Unix domain socket, or a
//! named pipe on Windows.
//!
//! Frame format: `len: u32 BE` (`1 + payload.len()`) | `tag: u8` | `payload`.

use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

pub use crate::ipc_input::{
    GamepadKind, GamepadState, PointerButton, PointerInput, TouchInput, TouchPhase, TouchTool,
};
use tokio::io::{AsyncRead, AsyncReadExt};

pub const IPC_MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

const TAG_SIDECAR_STREAM_STARTED: u8 = 0x01;
const TAG_SIDECAR_VIDEO_AU: u8 = 0x02;
const TAG_SIDECAR_STREAM_STOPPED: u8 = 0x03;
const TAG_SIDECAR_AUDIO: u8 = 0x04;
const TAG_SIDECAR_RUMBLE: u8 = 0x05;

const TAG_DAEMON_SIDECAR_REQ_KF: u8 = 0x81;
const TAG_DAEMON_SIDECAR_SHUTDOWN: u8 = 0x82;
const TAG_DAEMON_SIDECAR_POINTER: u8 = 0x83;
const TAG_DAEMON_SIDECAR_KEYBOARD: u8 = 0x84;
const TAG_DAEMON_SIDECAR_TOUCH: u8 = 0x85;
const TAG_DAEMON_SIDECAR_GAMEPAD: u8 = 0x86;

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
        /// Whether it takes its keyboard too.
        keyboard: bool,
        /// Whether its sound follows, as `AudioPacket`.
        audio: bool,
        /// Whether it takes fingers and pens.
        touch: bool,
        /// Whether it takes gamepads.
        gamepad: bool,
    },
    VideoAccessUnit {
        pts_us: u64,
        keyframe: bool,
        data: Vec<u8>,
    },
    StreamStopped,
    /// One Opus packet, 48 kHz stereo, sent only when the sidecar is asked for sound.
    AudioPacket {
        pts_us: u64,
        data: Vec<u8>,
    },
    /// The host shakes a gamepad.
    Rumble {
        index: u8,
        low: u16,
        high: u16,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DaemonToSidecar {
    RequestKeyframe,
    Shutdown,
    /// What the player does with the pointer on the picture.
    Pointer(PointerInput),
    /// What the player types on the computer that is shown.
    Keyboard(KeyboardInput),
    Touch(TouchInput),
    Gamepad(GamepadState),
}

/// What the player types on the host's keyboard: dictated words, and taking them back.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "snake_case")]
pub enum KeyboardInput {
    Text {
        text: String,
    },
    /// Backspace, this many times.
    Erase {
        count: u16,
    },
    /// Selects all of the focused field and deletes it.
    Clear,
    /// One key going down or coming up, by its Windows virtual-key code: any key, and what is
    /// held with it is the page's to say.
    Key {
        vk: u16,
        down: bool,
    },
    /// Lets go of whatever key is held.
    Release,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct StreamStartedPayload {
    width: u32,
    height: u32,
    fps: u32,
    label: String,
    #[serde(default)]
    pointer: bool,
    /// Absent from a sidecar that cannot type.
    #[serde(default)]
    keyboard: bool,
    #[serde(default)]
    audio: bool,
    #[serde(default)]
    touch: bool,
    #[serde(default)]
    gamepad: bool,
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
            keyboard,
            audio,
            touch,
            gamepad,
        } => {
            let p = serde_json::to_vec(&StreamStartedPayload {
                width: *width,
                height: *height,
                fps: *fps,
                label: label.clone(),
                pointer: *pointer,
                keyboard: *keyboard,
                audio: *audio,
                touch: *touch,
                gamepad: *gamepad,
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
            frame_with_tag(TAG_SIDECAR_AUDIO, &p)
        }
        SidecarToDaemon::Rumble { index, low, high } => {
            let mut p = vec![*index];
            p.extend_from_slice(&low.to_le_bytes());
            p.extend_from_slice(&high.to_le_bytes());
            frame_with_tag(TAG_SIDECAR_RUMBLE, &p)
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
                keyboard: s.keyboard,
                audio: s.audio,
                touch: s.touch,
                gamepad: s.gamepad,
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
        TAG_SIDECAR_AUDIO => {
            let Some((pts, data)) = payload.split_first_chunk::<8>() else {
                bail!("truncated SidecarToDaemon::AudioPacket");
            };
            Ok(SidecarToDaemon::AudioPacket {
                pts_us: u64::from_le_bytes(*pts),
                data: data.to_vec(),
            })
        }
        TAG_SIDECAR_RUMBLE => {
            let &[index, a, b, c, d] = payload else {
                bail!("SidecarToDaemon::Rumble has five bytes");
            };
            Ok(SidecarToDaemon::Rumble {
                index,
                low: u16::from_le_bytes([a, b]),
                high: u16::from_le_bytes([c, d]),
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
        DaemonToSidecar::Keyboard(input) => {
            frame_with_tag(TAG_DAEMON_SIDECAR_KEYBOARD, &serde_json::to_vec(input)?)
        }
        DaemonToSidecar::Touch(input) => {
            frame_with_tag(TAG_DAEMON_SIDECAR_TOUCH, &serde_json::to_vec(input)?)
        }
        DaemonToSidecar::Gamepad(state) => {
            frame_with_tag(TAG_DAEMON_SIDECAR_GAMEPAD, &serde_json::to_vec(state)?)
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
        TAG_DAEMON_SIDECAR_KEYBOARD => Ok(DaemonToSidecar::Keyboard(serde_json::from_slice(
            &body[1..],
        )?)),
        TAG_DAEMON_SIDECAR_POINTER => Ok(DaemonToSidecar::Pointer(serde_json::from_slice(
            &body[1..],
        )?)),
        TAG_DAEMON_SIDECAR_TOUCH => Ok(DaemonToSidecar::Touch(serde_json::from_slice(&body[1..])?)),
        TAG_DAEMON_SIDECAR_GAMEPAD => Ok(DaemonToSidecar::Gamepad(serde_json::from_slice(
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
            keyboard: true,
            audio: true,
            touch: true,
            gamepad: true,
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
