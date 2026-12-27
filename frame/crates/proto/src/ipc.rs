//! Local Unix domain socket IPC between `vr-lobby-daemon` and `vr-lobby-xr`.
//!
//! Frame format: `len: u32 BE` (tag + payload bytes) | `tag: u8` | `payload`.
//! Hot binary streams (`AvatarRaw`, `RemoteAvatarRaw`, `VideoAccessUnit`) avoid JSON/base64 overhead.

use std::path::PathBuf;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::arkit52::ARKIT52_COUNT;
use crate::packets::ControlMessage;

pub const IPC_MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

pub fn default_daemon_sock_path() -> PathBuf {
    if let Ok(dir) = std::env::var("XDG_RUNTIME_DIR") {
        if !dir.is_empty() {
            return PathBuf::from(dir).join("vr-lobby-daemon.sock");
        }
    }
    let uid = unsafe { get_uid() };
    PathBuf::from(format!("/tmp/vr-lobby-daemon-{uid}.sock"))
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

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HrtfPosePayload {
    pub listener_pos: [f32; 3],
    pub listener_fwd: [f32; 3],
    pub listener_up: [f32; 3],
    pub remote_mouth_pos: [f32; 3],
}

#[derive(Clone, Debug, PartialEq)]
pub enum XrToDaemon {
    /// Raw head/hands/gaze binary avatar packet (`AVATAR_MAGIC_VER`) produced by `vr-lobby-xr`.
    /// The daemon mixes in its own `FaceFrame` before forwarding over WebRTC.
    AvatarRaw(Vec<u8>),
    HrtfPose(HrtfPosePayload),
    Control(ControlMessage),
    SetUserMute(bool),
    RequestVideoKeyframe,
    Ping,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SessionStatusPayload {
    pub role: String,
    pub local_peer_id: u8,
    pub remote_peer_id: u8,
    pub invite_addr: String,
    pub connection_state: String,
    pub display_name: String,
    pub remote_display_name: String,
    pub mic_muted: bool,
    pub handoff_reason: Option<String>,
    pub game_name: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LocalFacePayload {
    pub arkit52: [u8; ARKIT52_COUNT],
    pub rms: f32,
    pub speaking: bool,
    pub openness: f32,
    pub left_blink: bool,
    pub right_blink: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum DaemonToXr {
    SessionStatus(SessionStatusPayload),
    RemoteAvatarRaw {
        recv_ms: u64,
        bytes: Vec<u8>,
    },
    LocalFace(LocalFacePayload),
    Control(ControlMessage),
    VideoAccessUnit {
        pts_us: u64,
        keyframe: bool,
        data: Vec<u8>,
    },
    VideoEnded,
}

const TAG_XR_AVATAR_RAW: u8 = 0x01;
const TAG_XR_HRTF_POSE: u8 = 0x02;
const TAG_XR_CONTROL: u8 = 0x03;
const TAG_XR_SET_MUTE: u8 = 0x04;
const TAG_XR_REQ_KF: u8 = 0x05;
const TAG_XR_PING: u8 = 0x06;

const TAG_DAEMON_STATUS: u8 = 0x81;
const TAG_DAEMON_REMOTE_AVATAR: u8 = 0x82;
const TAG_DAEMON_LOCAL_FACE: u8 = 0x83;
const TAG_DAEMON_CONTROL: u8 = 0x84;
const TAG_DAEMON_VIDEO_AU: u8 = 0x85;
const TAG_DAEMON_VIDEO_ENDED: u8 = 0x86;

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

pub fn encode_xr_to_daemon(msg: &XrToDaemon) -> Result<Vec<u8>> {
    match msg {
        XrToDaemon::AvatarRaw(bytes) => frame_with_tag(TAG_XR_AVATAR_RAW, bytes),
        XrToDaemon::HrtfPose(pose) => {
            let p = serde_json::to_vec(pose)?;
            frame_with_tag(TAG_XR_HRTF_POSE, &p)
        }
        XrToDaemon::Control(ctrl) => {
            let p = serde_json::to_vec(ctrl)?;
            frame_with_tag(TAG_XR_CONTROL, &p)
        }
        XrToDaemon::SetUserMute(m) => frame_with_tag(TAG_XR_SET_MUTE, &[u8::from(*m)]),
        XrToDaemon::RequestVideoKeyframe => frame_with_tag(TAG_XR_REQ_KF, &[]),
        XrToDaemon::Ping => frame_with_tag(TAG_XR_PING, &[]),
    }
}

pub fn decode_xr_to_daemon(body: &[u8]) -> Result<XrToDaemon> {
    if body.is_empty() {
        bail!("empty IPC body");
    }
    let tag = body[0];
    let payload = &body[1..];
    match tag {
        TAG_XR_AVATAR_RAW => Ok(XrToDaemon::AvatarRaw(payload.to_vec())),
        TAG_XR_HRTF_POSE => Ok(XrToDaemon::HrtfPose(serde_json::from_slice(payload)?)),
        TAG_XR_CONTROL => Ok(XrToDaemon::Control(serde_json::from_slice(payload)?)),
        TAG_XR_SET_MUTE => {
            if payload.len() != 1 {
                bail!("invalid SetUserMute payload");
            }
            Ok(XrToDaemon::SetUserMute(payload[0] != 0))
        }
        TAG_XR_REQ_KF => Ok(XrToDaemon::RequestVideoKeyframe),
        TAG_XR_PING => Ok(XrToDaemon::Ping),
        other => bail!("unknown XrToDaemon tag: 0x{other:02x}"),
    }
}

pub fn encode_daemon_to_xr(msg: &DaemonToXr) -> Result<Vec<u8>> {
    match msg {
        DaemonToXr::SessionStatus(s) => {
            let p = serde_json::to_vec(s)?;
            frame_with_tag(TAG_DAEMON_STATUS, &p)
        }
        DaemonToXr::RemoteAvatarRaw { recv_ms, bytes } => {
            let mut p = Vec::with_capacity(8 + bytes.len());
            p.extend_from_slice(&recv_ms.to_le_bytes());
            p.extend_from_slice(bytes);
            frame_with_tag(TAG_DAEMON_REMOTE_AVATAR, &p)
        }
        DaemonToXr::LocalFace(f) => {
            let mut p = Vec::with_capacity(ARKIT52_COUNT + 9);
            p.extend_from_slice(&f.arkit52);
            p.extend_from_slice(&f.rms.to_le_bytes());
            p.extend_from_slice(&f.openness.to_le_bytes());
            let flags = u8::from(f.speaking)
                | (u8::from(f.left_blink) << 1)
                | (u8::from(f.right_blink) << 2);
            p.push(flags);
            frame_with_tag(TAG_DAEMON_LOCAL_FACE, &p)
        }
        DaemonToXr::Control(ctrl) => {
            let p = serde_json::to_vec(ctrl)?;
            frame_with_tag(TAG_DAEMON_CONTROL, &p)
        }
        DaemonToXr::VideoAccessUnit {
            pts_us,
            keyframe,
            data,
        } => {
            let mut p = Vec::with_capacity(9 + data.len());
            p.extend_from_slice(&pts_us.to_le_bytes());
            p.push(u8::from(*keyframe));
            p.extend_from_slice(data);
            frame_with_tag(TAG_DAEMON_VIDEO_AU, &p)
        }
        DaemonToXr::VideoEnded => frame_with_tag(TAG_DAEMON_VIDEO_ENDED, &[]),
    }
}

pub fn decode_daemon_to_xr(body: &[u8]) -> Result<DaemonToXr> {
    if body.is_empty() {
        bail!("empty IPC body");
    }
    let tag = body[0];
    let payload = &body[1..];
    match tag {
        TAG_DAEMON_STATUS => Ok(DaemonToXr::SessionStatus(serde_json::from_slice(payload)?)),
        TAG_DAEMON_REMOTE_AVATAR => {
            if payload.len() < 8 {
                bail!("truncated RemoteAvatarRaw");
            }
            let recv_ms = u64::from_le_bytes(payload[..8].try_into().unwrap());
            Ok(DaemonToXr::RemoteAvatarRaw {
                recv_ms,
                bytes: payload[8..].to_vec(),
            })
        }
        TAG_DAEMON_LOCAL_FACE => {
            if payload.len() != ARKIT52_COUNT + 9 {
                bail!("invalid LocalFace payload len {}", payload.len());
            }
            let mut arkit52 = [0u8; ARKIT52_COUNT];
            arkit52.copy_from_slice(&payload[..ARKIT52_COUNT]);
            let rms = f32::from_le_bytes(payload[ARKIT52_COUNT..ARKIT52_COUNT + 4].try_into().unwrap());
            let openness =
                f32::from_le_bytes(payload[ARKIT52_COUNT + 4..ARKIT52_COUNT + 8].try_into().unwrap());
            let flags = payload[ARKIT52_COUNT + 8];
            Ok(DaemonToXr::LocalFace(LocalFacePayload {
                arkit52,
                rms,
                openness,
                speaking: (flags & 0x01) != 0,
                left_blink: (flags & 0x02) != 0,
                right_blink: (flags & 0x04) != 0,
            }))
        }
        TAG_DAEMON_CONTROL => Ok(DaemonToXr::Control(serde_json::from_slice(payload)?)),
        TAG_DAEMON_VIDEO_AU => {
            if payload.len() < 9 {
                bail!("truncated VideoAccessUnit");
            }
            let pts_us = u64::from_le_bytes(payload[..8].try_into().unwrap());
            let keyframe = payload[8] != 0;
            Ok(DaemonToXr::VideoAccessUnit {
                pts_us,
                keyframe,
                data: payload[9..].to_vec(),
            })
        }
        TAG_DAEMON_VIDEO_ENDED => Ok(DaemonToXr::VideoEnded),
        other => bail!("unknown DaemonToXr tag: 0x{other:02x}"),
    }
}

/// Blocking helper for `vr-lobby-xr` (or tests) to read one length-prefixed IPC frame.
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
