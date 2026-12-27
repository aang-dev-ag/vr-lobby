//! Local Unix domain socket IPC between `vr-lobby-daemon` and `vr-lobby-xr`.
//!
//! Frame format: `len: u32 BE` (tag + payload bytes) | `tag: u8` | `payload`.
//! Hot binary streams (`AvatarRaw`, `RemoteAvatarRaw`, `VideoAccessUnit`) avoid JSON/base64 overhead.

use std::path::PathBuf;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::arkit52::ARKIT52_COUNT;
use crate::packets::ControlMessage;
use crate::world_store::{WorldDelta, WorldSyncPayload};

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

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HrtfPosePayload {
    pub listener_pos: [f32; 3],
    pub listener_fwd: [f32; 3],
    pub listener_up: [f32; 3],
    pub remote_mouth_pos: [f32; 3],
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ScreenSharePayload {
    pub sharing: bool,
    pub width: u32,
    pub height: u32,
    pub label: Option<String>,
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
    SetScreenShare {
        sharing: bool,
        width: u32,
        height: u32,
        label: Option<String>,
    },
    LocalVideoAccessUnit {
        pts_us: u64,
        keyframe: bool,
        data: Vec<u8>,
    },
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

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProtocolNoticePayload {
    pub key: String,
    pub active: bool,
    pub title: String,
    pub detail: String,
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
    ForceLocalKeyframe,
    WorldSync(WorldSyncPayload),
    WorldDelta(Box<WorldDelta>),
    WorldStateRaw {
        recv_ms: u64,
        bytes: Vec<u8>,
    },
    ProtocolNotice(ProtocolNoticePayload),
    LocalVideoState {
        active: bool,
        width: u32,
        height: u32,
        label: Option<String>,
    },
    LocalVideoAccessUnit {
        pts_us: u64,
        keyframe: bool,
        data: Vec<u8>,
    },
    LocalVideoEnded,
}

/// Messages sent from the standalone GPLv3 `vr-lobby-moonlight` sidecar to `vr-lobby-daemon`.
#[derive(Clone, Debug, PartialEq)]
pub enum SidecarToDaemon {
    StreamStarted {
        width: u32,
        height: u32,
        fps: u32,
        label: String,
    },
    VideoAccessUnit {
        pts_us: u64,
        keyframe: bool,
        data: Vec<u8>,
    },
    StreamStopped,
}

/// Messages sent from `vr-lobby-daemon` to the `vr-lobby-moonlight` sidecar.
#[derive(Clone, Debug, PartialEq)]
pub enum DaemonToSidecar {
    RequestKeyframe,
    Shutdown,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct StreamStartedPayload {
    width: u32,
    height: u32,
    fps: u32,
    label: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct LocalVideoStatePayload {
    active: bool,
    width: u32,
    height: u32,
    label: Option<String>,
}

const TAG_XR_AVATAR_RAW: u8 = 0x01;
const TAG_XR_HRTF_POSE: u8 = 0x02;
const TAG_XR_CONTROL: u8 = 0x03;
const TAG_XR_SET_MUTE: u8 = 0x04;
const TAG_XR_REQ_KF: u8 = 0x05;
const TAG_XR_PING: u8 = 0x06;
const TAG_XR_SCREEN_SHARE: u8 = 0x07;
const TAG_XR_LOCAL_VIDEO_AU: u8 = 0x08;

const TAG_DAEMON_STATUS: u8 = 0x81;
const TAG_DAEMON_REMOTE_AVATAR: u8 = 0x82;
const TAG_DAEMON_LOCAL_FACE: u8 = 0x83;
const TAG_DAEMON_CONTROL: u8 = 0x84;
const TAG_DAEMON_VIDEO_AU: u8 = 0x85;
const TAG_DAEMON_VIDEO_ENDED: u8 = 0x86;
const TAG_DAEMON_FORCE_LOCAL_KF: u8 = 0x87;
const TAG_DAEMON_WORLD_SYNC: u8 = 0x88;
const TAG_DAEMON_WORLD_DELTA: u8 = 0x89;
const TAG_DAEMON_WORLD_STATE_RAW: u8 = 0x8A;
const TAG_DAEMON_PROTOCOL_NOTICE: u8 = 0x8B;
const TAG_DAEMON_LOCAL_VIDEO_STATE: u8 = 0x8C;
const TAG_DAEMON_LOCAL_VIDEO_AU: u8 = 0x8D;
const TAG_DAEMON_LOCAL_VIDEO_ENDED: u8 = 0x8E;

const TAG_SIDECAR_STREAM_STARTED: u8 = 0x01;
const TAG_SIDECAR_VIDEO_AU: u8 = 0x02;
const TAG_SIDECAR_STREAM_STOPPED: u8 = 0x03;

const TAG_DAEMON_SIDECAR_REQ_KF: u8 = 0x81;
const TAG_DAEMON_SIDECAR_SHUTDOWN: u8 = 0x82;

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
        XrToDaemon::SetScreenShare {
            sharing,
            width,
            height,
            label,
        } => {
            let p = serde_json::to_vec(&ScreenSharePayload {
                sharing: *sharing,
                width: *width,
                height: *height,
                label: label.clone(),
            })?;
            frame_with_tag(TAG_XR_SCREEN_SHARE, &p)
        }
        XrToDaemon::LocalVideoAccessUnit {
            pts_us,
            keyframe,
            data,
        } => {
            let mut p = Vec::with_capacity(9 + data.len());
            p.extend_from_slice(&pts_us.to_le_bytes());
            p.push(u8::from(*keyframe));
            p.extend_from_slice(data);
            frame_with_tag(TAG_XR_LOCAL_VIDEO_AU, &p)
        }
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
        TAG_XR_SCREEN_SHARE => {
            let s: ScreenSharePayload = serde_json::from_slice(payload)?;
            Ok(XrToDaemon::SetScreenShare {
                sharing: s.sharing,
                width: s.width,
                height: s.height,
                label: s.label,
            })
        }
        TAG_XR_LOCAL_VIDEO_AU => {
            if payload.len() < 9 {
                bail!("truncated LocalVideoAccessUnit");
            }
            let pts_us = u64::from_le_bytes(payload[..8].try_into().unwrap());
            let keyframe = payload[8] != 0;
            Ok(XrToDaemon::LocalVideoAccessUnit {
                pts_us,
                keyframe,
                data: payload[9..].to_vec(),
            })
        }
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
        DaemonToXr::ForceLocalKeyframe => frame_with_tag(TAG_DAEMON_FORCE_LOCAL_KF, &[]),
        DaemonToXr::WorldSync(sync) => {
            let p = serde_json::to_vec(sync)?;
            frame_with_tag(TAG_DAEMON_WORLD_SYNC, &p)
        }
        DaemonToXr::WorldDelta(delta) => {
            let p = serde_json::to_vec(delta.as_ref())?;
            frame_with_tag(TAG_DAEMON_WORLD_DELTA, &p)
        }
        DaemonToXr::WorldStateRaw { recv_ms, bytes } => {
            let mut p = Vec::with_capacity(8 + bytes.len());
            p.extend_from_slice(&recv_ms.to_le_bytes());
            p.extend_from_slice(bytes);
            frame_with_tag(TAG_DAEMON_WORLD_STATE_RAW, &p)
        }
        DaemonToXr::ProtocolNotice(notice) => {
            let p = serde_json::to_vec(notice)?;
            frame_with_tag(TAG_DAEMON_PROTOCOL_NOTICE, &p)
        }
        DaemonToXr::LocalVideoState {
            active,
            width,
            height,
            label,
        } => {
            let p = serde_json::to_vec(&LocalVideoStatePayload {
                active: *active,
                width: *width,
                height: *height,
                label: label.clone(),
            })?;
            frame_with_tag(TAG_DAEMON_LOCAL_VIDEO_STATE, &p)
        }
        DaemonToXr::LocalVideoAccessUnit {
            pts_us,
            keyframe,
            data,
        } => {
            let mut p = Vec::with_capacity(9 + data.len());
            p.extend_from_slice(&pts_us.to_le_bytes());
            p.push(u8::from(*keyframe));
            p.extend_from_slice(data);
            frame_with_tag(TAG_DAEMON_LOCAL_VIDEO_AU, &p)
        }
        DaemonToXr::LocalVideoEnded => frame_with_tag(TAG_DAEMON_LOCAL_VIDEO_ENDED, &[]),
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
        TAG_DAEMON_FORCE_LOCAL_KF => Ok(DaemonToXr::ForceLocalKeyframe),
        TAG_DAEMON_WORLD_SYNC => Ok(DaemonToXr::WorldSync(serde_json::from_slice(payload)?)),
        TAG_DAEMON_WORLD_DELTA => Ok(DaemonToXr::WorldDelta(Box::new(serde_json::from_slice(payload)?))),
        TAG_DAEMON_WORLD_STATE_RAW => {
            if payload.len() < 8 {
                bail!("truncated WorldStateRaw");
            }
            let recv_ms = u64::from_le_bytes(payload[..8].try_into().unwrap());
            Ok(DaemonToXr::WorldStateRaw {
                recv_ms,
                bytes: payload[8..].to_vec(),
            })
        }
        TAG_DAEMON_PROTOCOL_NOTICE => {
            Ok(DaemonToXr::ProtocolNotice(serde_json::from_slice(payload)?))
        }
        TAG_DAEMON_LOCAL_VIDEO_STATE => {
            let s: LocalVideoStatePayload = serde_json::from_slice(payload)?;
            Ok(DaemonToXr::LocalVideoState {
                active: s.active,
                width: s.width,
                height: s.height,
                label: s.label,
            })
        }
        TAG_DAEMON_LOCAL_VIDEO_AU => {
            if payload.len() < 9 {
                bail!("truncated LocalVideoAccessUnit");
            }
            let pts_us = u64::from_le_bytes(payload[..8].try_into().unwrap());
            let keyframe = payload[8] != 0;
            Ok(DaemonToXr::LocalVideoAccessUnit {
                pts_us,
                keyframe,
                data: payload[9..].to_vec(),
            })
        }
        TAG_DAEMON_LOCAL_VIDEO_ENDED => Ok(DaemonToXr::LocalVideoEnded),
        other => bail!("unknown DaemonToXr tag: 0x{other:02x}"),
    }
}

pub fn encode_sidecar_to_daemon(msg: &SidecarToDaemon) -> Result<Vec<u8>> {
    match msg {
        SidecarToDaemon::StreamStarted {
            width,
            height,
            fps,
            label,
        } => {
            let p = serde_json::to_vec(&StreamStartedPayload {
                width: *width,
                height: *height,
                fps: *fps,
                label: label.clone(),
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
        other => bail!("unknown SidecarToDaemon tag: 0x{other:02x}"),
    }
}

pub fn encode_daemon_to_sidecar(msg: &DaemonToSidecar) -> Result<Vec<u8>> {
    match msg {
        DaemonToSidecar::RequestKeyframe => frame_with_tag(TAG_DAEMON_SIDECAR_REQ_KF, &[]),
        DaemonToSidecar::Shutdown => frame_with_tag(TAG_DAEMON_SIDECAR_SHUTDOWN, &[]),
    }
}

pub fn decode_daemon_to_sidecar(body: &[u8]) -> Result<DaemonToSidecar> {
    if body.is_empty() {
        bail!("empty daemon-to-sidecar IPC body");
    }
    match body[0] {
        TAG_DAEMON_SIDECAR_REQ_KF => Ok(DaemonToSidecar::RequestKeyframe),
        TAG_DAEMON_SIDECAR_SHUTDOWN => Ok(DaemonToSidecar::Shutdown),
        other => bail!("unknown DaemonToSidecar tag: 0x{other:02x}"),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_screen_share_ipc_variants() {
        let msgs = [
            XrToDaemon::SetScreenShare {
                sharing: true,
                width: 1920,
                height: 1072,
                label: Some("Steam UI".into()),
            },
            XrToDaemon::SetScreenShare {
                sharing: false,
                width: 0,
                height: 0,
                label: None,
            },
            XrToDaemon::LocalVideoAccessUnit {
                pts_us: 123_456,
                keyframe: true,
                data: vec![0, 0, 0, 1, 0x65, 0x88],
            },
        ];
        for msg in msgs {
            let framed = encode_xr_to_daemon(&msg).unwrap();
            let decoded = decode_xr_to_daemon(&framed[4..]).unwrap();
            assert_eq!(decoded, msg);
        }

        let kf = encode_daemon_to_xr(&DaemonToXr::ForceLocalKeyframe).unwrap();
        assert_eq!(
            decode_daemon_to_xr(&kf[4..]).unwrap(),
            DaemonToXr::ForceLocalKeyframe
        );
    }

    #[test]
    fn roundtrip_local_video_and_sidecar_ipc_variants() {
        let xr_msgs = [
            DaemonToXr::LocalVideoState {
                active: true,
                width: 1920,
                height: 1080,
                label: Some("Desktop".into()),
            },
            DaemonToXr::LocalVideoAccessUnit {
                pts_us: 999_001,
                keyframe: true,
                data: vec![0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28],
            },
            DaemonToXr::LocalVideoEnded,
        ];
        for msg in xr_msgs {
            let framed = encode_daemon_to_xr(&msg).unwrap();
            assert_eq!(decode_daemon_to_xr(&framed[4..]).unwrap(), msg);
        }

        let sc_msgs = [
            SidecarToDaemon::StreamStarted {
                width: 1920,
                height: 1080,
                fps: 30,
                label: "Desktop".into(),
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

        for msg in [DaemonToSidecar::RequestKeyframe, DaemonToSidecar::Shutdown] {
            let framed = encode_daemon_to_sidecar(&msg).unwrap();
            assert_eq!(decode_daemon_to_sidecar(&framed[4..]).unwrap(), msg);
        }
    }
}
