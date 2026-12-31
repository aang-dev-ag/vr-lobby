//! Local IPC between a program and the `vr-lobby-moonlight` sidecar it runs (the Minimal Bridge),
//! over a Unix domain socket or a named pipe.
//!
//! Frame format: `len: u32 BE` (tag + payload bytes) | `tag: u8` | `payload`.
//! Hot binary streams (`VideoAccessUnit`, `AudioPacket`) avoid JSON/base64 overhead.

use std::path::PathBuf;

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};

pub use crate::input::{
    GamepadKind, GamepadState, PointerButton, PointerInput, TouchInput, TouchPhase, TouchTool,
};

pub const IPC_MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

pub fn default_moonlight_sock_path() -> PathBuf {
    if let Ok(dir) = std::env::var("XDG_RUNTIME_DIR") {
        if !dir.is_empty() {
            return PathBuf::from(dir).join("vr-lobby-moonlight.sock");
        }
    }
    let uid = unsafe { get_uid() };
    PathBuf::from(format!("/tmp/vr-lobby-moonlight-{uid}.sock"))
}

#[cfg(unix)]
unsafe fn get_uid() -> u32 {
    extern "C" {
        fn getuid() -> u32;
    }
    getuid()
}

#[cfg(not(unix))]
unsafe fn get_uid() -> u32 {
    0
}

#[derive(Clone, Debug, PartialEq)]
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

/// Messages sent to the `vr-lobby-moonlight` sidecar by the program that runs it.
#[derive(Clone, Debug, PartialEq)]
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

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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
            let pts_us = u64::from_le_bytes(payload[..8].try_into().unwrap());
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
        TAG_DAEMON_SIDECAR_TOUCH => Ok(DaemonToSidecar::Touch(serde_json::from_slice(
            &body[1..],
        )?)),
        TAG_DAEMON_SIDECAR_GAMEPAD => Ok(DaemonToSidecar::Gamepad(serde_json::from_slice(
            &body[1..],
        )?)),
        other => bail!("unknown DaemonToSidecar tag: 0x{other:02x}"),
    }
}

/// Blocking helper to read one length-prefixed IPC frame.
pub fn read_ipc_frame_sync<R: std::io::Read>(reader: &mut R) -> std::io::Result<Option<Vec<u8>>> {
    let mut hdr = [0u8; 4];
    match reader.read_exact(&mut hdr) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes(hdr) as usize;
    if len == 0 || len > IPC_MAX_FRAME_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("invalid IPC frame length {len}"),
        ));
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;
    Ok(Some(body))
}

#[cfg(feature = "async-ipc")]
pub async fn read_ipc_frame_async<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
) -> Result<Option<Vec<u8>>> {
    use anyhow::Context as _;
    use tokio::io::AsyncReadExt;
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
    fn roundtrip_sidecar_ipc_variants() {
        let sc_msgs = [
            SidecarToDaemon::StreamStarted {
                width: 1920,
                height: 1080,
                fps: 30,
                label: "Desktop".into(),
                pointer: true,
                keyboard: true,
                audio: true,
                touch: true,
                gamepad: true,
            },
            SidecarToDaemon::VideoAccessUnit {
                pts_us: 33_333,
                keyframe: false,
                data: vec![0, 0, 0, 1, 0x41, 0x9a],
            },
            SidecarToDaemon::StreamStopped,
        ];
        for msg in sc_msgs {
            let framed = encode_sidecar_to_daemon(&msg).unwrap();
            assert_eq!(decode_sidecar_to_daemon(&framed[4..]).unwrap(), msg);
        }

        for msg in [
            DaemonToSidecar::RequestKeyframe,
            DaemonToSidecar::Shutdown,
            DaemonToSidecar::Pointer(PointerInput::Button {
                x: 65535,
                y: 0,
                button: PointerButton::Right,
                down: true,
            }),
            DaemonToSidecar::Pointer(PointerInput::Release),
        ] {
            let framed = encode_daemon_to_sidecar(&msg).unwrap();
            assert_eq!(decode_daemon_to_sidecar(&framed[4..]).unwrap(), msg);
        }
    }
}
