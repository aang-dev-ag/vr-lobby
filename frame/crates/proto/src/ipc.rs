//! Local Unix domain socket IPC between `vr-lobby-daemon` and `vr-lobby-xr`.
//!
//! Frame format: `len: u32 BE` (tag + payload bytes) | `tag: u8` | `payload`.
//! Hot binary streams (`AvatarRaw`, `RemoteAvatarRaw`, `VideoAccessUnit`) avoid JSON/base64 overhead.

use std::path::PathBuf;

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};

pub use crate::input::{
    GamepadKind, GamepadState, PointerButton, PointerInput, TouchInput, TouchPhase, TouchTool,
};

use crate::arkit52::ARKIT52_COUNT;
use crate::packets::{ControlMessage, GameEntry};
use crate::world::{WorldAssetMime, WorldMessage};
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

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum SoundIpcCmd {
    LoadBuffer {
        hash: String,
        path: String,
        mime: WorldAssetMime,
    },
    Play {
        id: String,
        hash: String,
        pos: [f32; 3],
        volume: f32,
        looping: bool,
        ref_distance: f32,
        offset_sec: f32,
    },
    Stop {
        id: String,
    },
    SetPose {
        id: String,
        pos: [f32; 3],
    },
    StopAll,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GameShelfIpcAction {
    ScanAndPublish,
    SetChoice { app_id: u32, approved: bool },
    LaunchApp { app_id: u32 },
    SetDisplayName(String),
    ResetLink,
    SetScreenLimits { max_pixels: u32, max_fps: u32 },
    StopMoonlight,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AgentTalkPayload {
    pub active: bool,
    pub pointing_at: Option<String>,
    pub head_pos: [f32; 3],
    pub head_rot: [f32; 4],
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BridgeReplyPayload {
    pub conn_id: u64,
    pub msg_json: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BridgeConfigPayload {
    pub enabled: bool,
    pub url: Option<String>,
    pub token: Option<String>,
    pub allow_tailnet: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorldAssetReadyPayload {
    pub hash: String,
    pub path: String,
    pub mime: WorldAssetMime,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorldAssetStatusPayload {
    pub hash: String,
    pub state: String,
    pub problem: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BridgeStatusPayload {
    pub state: String,
    pub agents: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BridgeOpRequestPayload {
    pub conn_id: u64,
    pub id: u64,
    pub op_json: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BridgeTranscriptPayload {
    pub text: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LocalGameShelfPayload {
    pub games: Vec<GameEntry>,
    pub candidates: Vec<(GameEntry, Option<bool>)>,
    pub hidden_count: usize,
    pub hidden_unknown: bool,
    pub problem: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LocalGameArtPayload {
    pub app_id: u32,
    pub jpeg_b64: String,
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
    WorldEngines(Vec<String>),
    WorldOp(Box<WorldMessage>),
    WorldStateRaw(Vec<u8>),
    WorldAssetsWanted(Vec<String>),
    WorldSoundCommands(Vec<SoundIpcCmd>),
    PlayEarcon {
        start: bool,
    },
    AgentTalk {
        active: bool,
        pointing_at: Option<String>,
        head_pos: [f32; 3],
        head_rot: [f32; 4],
    },
    BridgeReply {
        conn_id: u64,
        msg_json: String,
    },
    BridgeWorldNotice(String),
    BridgeConfig {
        enabled: bool,
        url: Option<String>,
        token: Option<String>,
        allow_tailnet: bool,
    },
    GameShelfAction(GameShelfIpcAction),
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
    WorldAssetReady {
        hash: String,
        path: String,
        mime: WorldAssetMime,
    },
    WorldAssetStatus {
        hash: String,
        state: String,
        problem: Option<String>,
    },
    BridgeStatus {
        state: String,
        agents: usize,
    },
    BridgeOpRequest {
        conn_id: u64,
        id: u64,
        op_json: String,
    },
    BridgeTranscript {
        text: Option<String>,
        error: Option<String>,
    },
    LocalGameShelf {
        games: Vec<GameEntry>,
        candidates: Vec<(GameEntry, Option<bool>)>,
        hidden_count: usize,
        hidden_unknown: bool,
        problem: Option<String>,
    },
    LocalGameArt {
        app_id: u32,
        jpeg_b64: String,
    },
    ShutdownForGameLaunch {
        app_id: u32,
    },
    WorldScriptMessage(Box<WorldMessage>),
}

/// Messages sent from the standalone GPLv3 `vr-lobby-moonlight` sidecar to `vr-lobby-daemon`.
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

/// Messages sent from `vr-lobby-daemon` to the `vr-lobby-moonlight` sidecar.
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
const TAG_XR_WORLD_ENGINES: u8 = 0x09;
const TAG_XR_WORLD_OP: u8 = 0x0A;
const TAG_XR_WORLD_STATE_RAW: u8 = 0x0B;
const TAG_XR_WORLD_ASSETS_WANTED: u8 = 0x0C;
const TAG_XR_WORLD_SOUND_CMDS: u8 = 0x0D;
const TAG_XR_PLAY_EARCON: u8 = 0x0E;
const TAG_XR_AGENT_TALK: u8 = 0x0F;
const TAG_XR_BRIDGE_REPLY: u8 = 0x10;
const TAG_XR_BRIDGE_WORLD_NOTICE: u8 = 0x11;
const TAG_XR_BRIDGE_CONFIG: u8 = 0x12;
const TAG_XR_GAME_SHELF_ACTION: u8 = 0x13;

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
const TAG_DAEMON_WORLD_ASSET_READY: u8 = 0x8F;
const TAG_DAEMON_WORLD_ASSET_STATUS: u8 = 0x90;
const TAG_DAEMON_BRIDGE_STATUS: u8 = 0x91;
const TAG_DAEMON_BRIDGE_OP_REQUEST: u8 = 0x92;
const TAG_DAEMON_BRIDGE_TRANSCRIPT: u8 = 0x93;
const TAG_DAEMON_LOCAL_GAME_SHELF: u8 = 0x94;
const TAG_DAEMON_LOCAL_GAME_ART: u8 = 0x95;
const TAG_DAEMON_SHUTDOWN_GAME_LAUNCH: u8 = 0x96;
const TAG_DAEMON_WORLD_SCRIPT_MSG: u8 = 0x97;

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
        XrToDaemon::WorldEngines(engines) => {
            let p = serde_json::to_vec(engines)?;
            frame_with_tag(TAG_XR_WORLD_ENGINES, &p)
        }
        XrToDaemon::WorldOp(msg) => {
            let p = serde_json::to_vec(msg.as_ref())?;
            frame_with_tag(TAG_XR_WORLD_OP, &p)
        }
        XrToDaemon::WorldStateRaw(bytes) => frame_with_tag(TAG_XR_WORLD_STATE_RAW, bytes),
        XrToDaemon::WorldAssetsWanted(hashes) => {
            let p = serde_json::to_vec(hashes)?;
            frame_with_tag(TAG_XR_WORLD_ASSETS_WANTED, &p)
        }
        XrToDaemon::WorldSoundCommands(cmds) => {
            let p = serde_json::to_vec(cmds)?;
            frame_with_tag(TAG_XR_WORLD_SOUND_CMDS, &p)
        }
        XrToDaemon::PlayEarcon { start } => {
            frame_with_tag(TAG_XR_PLAY_EARCON, &[u8::from(*start)])
        }
        XrToDaemon::AgentTalk {
            active,
            pointing_at,
            head_pos,
            head_rot,
        } => {
            let p = serde_json::to_vec(&AgentTalkPayload {
                active: *active,
                pointing_at: pointing_at.clone(),
                head_pos: *head_pos,
                head_rot: *head_rot,
            })?;
            frame_with_tag(TAG_XR_AGENT_TALK, &p)
        }
        XrToDaemon::BridgeReply { conn_id, msg_json } => {
            let p = serde_json::to_vec(&BridgeReplyPayload {
                conn_id: *conn_id,
                msg_json: msg_json.clone(),
            })?;
            frame_with_tag(TAG_XR_BRIDGE_REPLY, &p)
        }
        XrToDaemon::BridgeWorldNotice(json) => {
            frame_with_tag(TAG_XR_BRIDGE_WORLD_NOTICE, json.as_bytes())
        }
        XrToDaemon::BridgeConfig {
            enabled,
            url,
            token,
            allow_tailnet,
        } => {
            let p = serde_json::to_vec(&BridgeConfigPayload {
                enabled: *enabled,
                url: url.clone(),
                token: token.clone(),
                allow_tailnet: *allow_tailnet,
            })?;
            frame_with_tag(TAG_XR_BRIDGE_CONFIG, &p)
        }
        XrToDaemon::GameShelfAction(action) => {
            let p = serde_json::to_vec(action)?;
            frame_with_tag(TAG_XR_GAME_SHELF_ACTION, &p)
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
        TAG_XR_WORLD_ENGINES => Ok(XrToDaemon::WorldEngines(serde_json::from_slice(payload)?)),
        TAG_XR_WORLD_OP => Ok(XrToDaemon::WorldOp(Box::new(serde_json::from_slice(payload)?))),
        TAG_XR_WORLD_STATE_RAW => Ok(XrToDaemon::WorldStateRaw(payload.to_vec())),
        TAG_XR_WORLD_ASSETS_WANTED => {
            Ok(XrToDaemon::WorldAssetsWanted(serde_json::from_slice(payload)?))
        }
        TAG_XR_WORLD_SOUND_CMDS => {
            Ok(XrToDaemon::WorldSoundCommands(serde_json::from_slice(payload)?))
        }
        TAG_XR_PLAY_EARCON => {
            if payload.len() != 1 {
                bail!("invalid PlayEarcon payload");
            }
            Ok(XrToDaemon::PlayEarcon {
                start: payload[0] != 0,
            })
        }
        TAG_XR_AGENT_TALK => {
            let a: AgentTalkPayload = serde_json::from_slice(payload)?;
            Ok(XrToDaemon::AgentTalk {
                active: a.active,
                pointing_at: a.pointing_at,
                head_pos: a.head_pos,
                head_rot: a.head_rot,
            })
        }
        TAG_XR_BRIDGE_REPLY => {
            let r: BridgeReplyPayload = serde_json::from_slice(payload)?;
            Ok(XrToDaemon::BridgeReply {
                conn_id: r.conn_id,
                msg_json: r.msg_json,
            })
        }
        TAG_XR_BRIDGE_WORLD_NOTICE => Ok(XrToDaemon::BridgeWorldNotice(
            String::from_utf8(payload.to_vec())?,
        )),
        TAG_XR_BRIDGE_CONFIG => {
            let c: BridgeConfigPayload = serde_json::from_slice(payload)?;
            Ok(XrToDaemon::BridgeConfig {
                enabled: c.enabled,
                url: c.url,
                token: c.token,
                allow_tailnet: c.allow_tailnet,
            })
        }
        TAG_XR_GAME_SHELF_ACTION => {
            Ok(XrToDaemon::GameShelfAction(serde_json::from_slice(payload)?))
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
        DaemonToXr::WorldAssetReady { hash, path, mime } => {
            let p = serde_json::to_vec(&WorldAssetReadyPayload {
                hash: hash.clone(),
                path: path.clone(),
                mime: *mime,
            })?;
            frame_with_tag(TAG_DAEMON_WORLD_ASSET_READY, &p)
        }
        DaemonToXr::WorldAssetStatus {
            hash,
            state,
            problem,
        } => {
            let p = serde_json::to_vec(&WorldAssetStatusPayload {
                hash: hash.clone(),
                state: state.clone(),
                problem: problem.clone(),
            })?;
            frame_with_tag(TAG_DAEMON_WORLD_ASSET_STATUS, &p)
        }
        DaemonToXr::BridgeStatus { state, agents } => {
            let p = serde_json::to_vec(&BridgeStatusPayload {
                state: state.clone(),
                agents: *agents,
            })?;
            frame_with_tag(TAG_DAEMON_BRIDGE_STATUS, &p)
        }
        DaemonToXr::BridgeOpRequest {
            conn_id,
            id,
            op_json,
        } => {
            let p = serde_json::to_vec(&BridgeOpRequestPayload {
                conn_id: *conn_id,
                id: *id,
                op_json: op_json.clone(),
            })?;
            frame_with_tag(TAG_DAEMON_BRIDGE_OP_REQUEST, &p)
        }
        DaemonToXr::BridgeTranscript { text, error } => {
            let p = serde_json::to_vec(&BridgeTranscriptPayload {
                text: text.clone(),
                error: error.clone(),
            })?;
            frame_with_tag(TAG_DAEMON_BRIDGE_TRANSCRIPT, &p)
        }
        DaemonToXr::LocalGameShelf {
            games,
            candidates,
            hidden_count,
            hidden_unknown,
            problem,
        } => {
            let p = serde_json::to_vec(&LocalGameShelfPayload {
                games: games.clone(),
                candidates: candidates.clone(),
                hidden_count: *hidden_count,
                hidden_unknown: *hidden_unknown,
                problem: problem.clone(),
            })?;
            frame_with_tag(TAG_DAEMON_LOCAL_GAME_SHELF, &p)
        }
        DaemonToXr::LocalGameArt { app_id, jpeg_b64 } => {
            let p = serde_json::to_vec(&LocalGameArtPayload {
                app_id: *app_id,
                jpeg_b64: jpeg_b64.clone(),
            })?;
            frame_with_tag(TAG_DAEMON_LOCAL_GAME_ART, &p)
        }
        DaemonToXr::ShutdownForGameLaunch { app_id } => {
            frame_with_tag(TAG_DAEMON_SHUTDOWN_GAME_LAUNCH, &app_id.to_le_bytes())
        }
        DaemonToXr::WorldScriptMessage(msg) => {
            let p = serde_json::to_vec(msg.as_ref())?;
            frame_with_tag(TAG_DAEMON_WORLD_SCRIPT_MSG, &p)
        }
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
        TAG_DAEMON_WORLD_ASSET_READY => {
            let r: WorldAssetReadyPayload = serde_json::from_slice(payload)?;
            Ok(DaemonToXr::WorldAssetReady {
                hash: r.hash,
                path: r.path,
                mime: r.mime,
            })
        }
        TAG_DAEMON_WORLD_ASSET_STATUS => {
            let s: WorldAssetStatusPayload = serde_json::from_slice(payload)?;
            Ok(DaemonToXr::WorldAssetStatus {
                hash: s.hash,
                state: s.state,
                problem: s.problem,
            })
        }
        TAG_DAEMON_BRIDGE_STATUS => {
            let s: BridgeStatusPayload = serde_json::from_slice(payload)?;
            Ok(DaemonToXr::BridgeStatus {
                state: s.state,
                agents: s.agents,
            })
        }
        TAG_DAEMON_BRIDGE_OP_REQUEST => {
            let r: BridgeOpRequestPayload = serde_json::from_slice(payload)?;
            Ok(DaemonToXr::BridgeOpRequest {
                conn_id: r.conn_id,
                id: r.id,
                op_json: r.op_json,
            })
        }
        TAG_DAEMON_BRIDGE_TRANSCRIPT => {
            let t: BridgeTranscriptPayload = serde_json::from_slice(payload)?;
            Ok(DaemonToXr::BridgeTranscript {
                text: t.text,
                error: t.error,
            })
        }
        TAG_DAEMON_LOCAL_GAME_SHELF => {
            let g: LocalGameShelfPayload = serde_json::from_slice(payload)?;
            Ok(DaemonToXr::LocalGameShelf {
                games: g.games,
                candidates: g.candidates,
                hidden_count: g.hidden_count,
                hidden_unknown: g.hidden_unknown,
                problem: g.problem,
            })
        }
        TAG_DAEMON_LOCAL_GAME_ART => {
            let a: LocalGameArtPayload = serde_json::from_slice(payload)?;
            Ok(DaemonToXr::LocalGameArt {
                app_id: a.app_id,
                jpeg_b64: a.jpeg_b64,
            })
        }
        TAG_DAEMON_SHUTDOWN_GAME_LAUNCH => {
            if payload.len() != 4 {
                bail!("invalid ShutdownForGameLaunch payload");
            }
            let app_id = u32::from_le_bytes(payload.try_into().unwrap());
            Ok(DaemonToXr::ShutdownForGameLaunch { app_id })
        }
        TAG_DAEMON_WORLD_SCRIPT_MSG => Ok(DaemonToXr::WorldScriptMessage(Box::new(
            serde_json::from_slice(payload)?,
        ))),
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

    #[test]
    fn roundtrip_wave2_ipc_variants() {
        let xr_msgs = [
            XrToDaemon::WorldEngines(vec!["none".into(), "simple".into(), "rapier".into()]),
            XrToDaemon::WorldOp(Box::new(WorldMessage::WorldReset { rev: 7 })),
            XrToDaemon::WorldStateRaw(vec![0xB1, 0, 1, 0, 0]),
            XrToDaemon::WorldAssetsWanted(vec!["a".repeat(64)]),
            XrToDaemon::WorldSoundCommands(vec![
                SoundIpcCmd::LoadBuffer {
                    hash: "b".repeat(64),
                    path: "/tmp/snd.wav".into(),
                    mime: WorldAssetMime::AudioWav,
                },
                SoundIpcCmd::Play {
                    id: "bell".into(),
                    hash: "b".repeat(64),
                    pos: [1.0, 1.5, 2.0],
                    volume: 0.8,
                    looping: false,
                    ref_distance: 1.5,
                    offset_sec: 0.25,
                },
                SoundIpcCmd::SetPose {
                    id: "bell".into(),
                    pos: [1.0, 1.6, 2.0],
                },
                SoundIpcCmd::Stop { id: "bell".into() },
                SoundIpcCmd::StopAll,
            ]),
            XrToDaemon::PlayEarcon { start: true },
            XrToDaemon::AgentTalk {
                active: true,
                pointing_at: Some("ball".into()),
                head_pos: [0.0, 1.5, 1.8],
                head_rot: [0.0, 0.0, 0.0, 1.0],
            },
            XrToDaemon::BridgeReply {
                conn_id: 42,
                msg_json: r#"{"id":1,"ok":true,"result":{}}"#.into(),
            },
            XrToDaemon::BridgeWorldNotice(r#"{"kind":"reset"}"#.into()),
            XrToDaemon::BridgeConfig {
                enabled: true,
                url: Some("ws://127.0.0.1:47810/v2/page".into()),
                token: Some("tok".into()),
                allow_tailnet: false,
            },
            XrToDaemon::GameShelfAction(GameShelfIpcAction::ScanAndPublish),
            XrToDaemon::GameShelfAction(GameShelfIpcAction::SetChoice {
                app_id: 440,
                approved: true,
            }),
            XrToDaemon::GameShelfAction(GameShelfIpcAction::LaunchApp { app_id: 620 }),
            XrToDaemon::GameShelfAction(GameShelfIpcAction::SetDisplayName("Alice".into())),
            XrToDaemon::GameShelfAction(GameShelfIpcAction::ResetLink),
            XrToDaemon::GameShelfAction(GameShelfIpcAction::SetScreenLimits {
                max_pixels: 1280 * 720,
                max_fps: 30,
            }),
            XrToDaemon::GameShelfAction(GameShelfIpcAction::StopMoonlight),
        ];
        for msg in xr_msgs {
            let framed = encode_xr_to_daemon(&msg).unwrap();
            assert_eq!(decode_xr_to_daemon(&framed[4..]).unwrap(), msg);
        }

        let daemon_msgs = [
            DaemonToXr::WorldAssetReady {
                hash: "c".repeat(64),
                path: "/cache/c".into(),
                mime: WorldAssetMime::GltfBinary,
            },
            DaemonToXr::WorldAssetStatus {
                hash: "d".repeat(64),
                state: "loading".into(),
                problem: None,
            },
            DaemonToXr::BridgeStatus {
                state: "connected".into(),
                agents: 2,
            },
            DaemonToXr::BridgeOpRequest {
                conn_id: 9,
                id: 3,
                op_json: r#"{"id":3,"op":"get","args":{}}"#.into(),
            },
            DaemonToXr::BridgeTranscript {
                text: Some("spawn a ball".into()),
                error: None,
            },
            DaemonToXr::LocalGameShelf {
                games: vec![GameEntry {
                    app_id: 620,
                    name: "Portal 2".into(),
                }],
                candidates: vec![(
                    GameEntry {
                        app_id: 620,
                        name: "Portal 2".into(),
                    },
                    Some(true),
                )],
                hidden_count: 1,
                hidden_unknown: false,
                problem: None,
            },
            DaemonToXr::LocalGameArt {
                app_id: 620,
                jpeg_b64: "/9j/4AAQ".into(),
            },
            DaemonToXr::ShutdownForGameLaunch { app_id: 620 },
            DaemonToXr::WorldScriptMessage(Box::new(WorldMessage::WorldScript {
                name: "toss".into(),
                load: 71003,
                part: 0,
                parts: 2,
                text: "{\"script\":\"hi\"}".into(),
            })),
            DaemonToXr::WorldScriptMessage(Box::new(WorldMessage::WorldScriptEnd {
                name: "toss".into(),
            })),
            DaemonToXr::WorldScriptMessage(Box::new(WorldMessage::WorldTalk { on: true })),
        ];
        for msg in daemon_msgs {
            let framed = encode_daemon_to_xr(&msg).unwrap();
            assert_eq!(decode_daemon_to_xr(&framed[4..]).unwrap(), msg);
        }
    }
}
