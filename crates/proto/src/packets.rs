//! The Rust side of what the players' pages say to each other (`protocol/README.md`): the avatar packet as in
//! `web/src/protocol/packets.ts` and `protocol/schema.json`, and those of the JSON messages
//! (`protocol/peer-messages.schema.json`) that the crates read.

use std::f64::consts::FRAC_1_SQRT_2;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::arkit52::ARKIT52_COUNT;

pub const PROTOCOL_VERSION: u8 = 2;
pub const SIGNALING_PORT: u16 = 100;
pub const SIGNALING_MAX_FRAME_BYTES: usize = 1_048_576;

pub const AVATAR_MAGIC_VER: u8 = 0xA1;
pub const AVATAR_HEADER_BYTES: usize = 3;
pub const AVATAR_POSE_BYTES: usize = 19;
pub const AVATAR_FACE_BYTES: usize = ARKIT52_COUNT;
pub const AVATAR_POSE_PACKET_BYTES: usize = AVATAR_HEADER_BYTES + AVATAR_POSE_BYTES; // 22
pub const AVATAR_POSE_FACE_PACKET_BYTES: usize = AVATAR_POSE_PACKET_BYTES + AVATAR_FACE_BYTES; // 74
pub const AVATAR_MAX_PACKET_BYTES: usize = 239;
pub const AVATAR_TARGET_HZ: u32 = 30;

pub const AVATAR_FLAG_HAS_FACE: u8 = 0x01;
pub const AVATAR_FLAG_HAS_EYE_GAZE: u8 = 0x02;
pub const AVATAR_FLAG_SPEAKING: u8 = 0x04;
pub const AVATAR_FLAG_HAS_HANDS: u8 = 0x08;

pub const HAND_JOINT_COUNT: usize = 25;
pub const HAND_FINGER_JOINT_COUNT: usize = HAND_JOINT_COUNT - 1; // 24
pub const HAND_WRIST_BYTES: usize = 10;
pub const HAND_JOINTS_BYTES: usize = HAND_FINGER_JOINT_COUNT * 3; // 72
pub const HAND_JOINT_UNIT_MM: f32 = 2.0;

pub const HANDS_FLAG_LEFT: u8 = 0x01;
pub const HANDS_FLAG_RIGHT: u8 = 0x02;
pub const HANDS_FLAG_LEFT_JOINTS: u8 = 0x04;
pub const HANDS_FLAG_RIGHT_JOINTS: u8 = 0x08;

pub const BLINK_FLAG_LEFT: u8 = 0x01;
pub const BLINK_FLAG_RIGHT: u8 = 0x02;
pub const BLINK_OPENNESS_SHIFT: u8 = 2;
pub const BLINK_OPENNESS_MASK: u8 = 0x3F;

pub const EYE_GAZE_MAX_DEG: f32 = 60.0;
pub const EYE_GAZE_MAX_INT: i8 = 127;
pub const SMALLEST_THREE_MAX_Q: u32 = 1023;

pub const GAME_LIBRARY_MAX_GAMES: usize = 200;
pub const GAME_NAME_MAX_LENGTH: usize = 128;
pub const GAME_ART_MAX_B64_LENGTH: usize = 40_000;

/// Matches JavaScript `Math.round(x)` (`floor(x + 0.5)`) for exact wire parity.
#[inline]
pub(crate) fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Platform {
    Web,
    SteamFrame,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LobbyLayout {
    #[default]
    CoWatch,
    Conversational,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum IceUrls {
    Single(String),
    Multiple(Vec<String>),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct IceServer {
    pub urls: IceUrls,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SdpType {
    Offer,
    Answer,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SignalingMessage {
    Hello {
        version: u8,
        peer_id: u8,
        display_name: String,
        platform: Platform,
    },
    IceServers {
        #[serde(rename = "iceServers")]
        ice_servers: Vec<IceServer>,
    },
    Sdp {
        sdp_type: SdpType,
        sdp: String,
    },
    Ice {
        candidate: String,
        #[serde(rename = "sdpMid")]
        sdp_mid: Option<String>,
        #[serde(rename = "sdpMLineIndex")]
        sdp_mline_index: Option<u32>,
    },
    Bye {
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RtcSignal {
    Sdp {
        #[serde(rename = "type")]
        msg_type: SdpTag,
        sdp_type: SdpType,
        sdp: String,
    },
    Ice {
        #[serde(rename = "type")]
        msg_type: IceTag,
        candidate: String,
        #[serde(rename = "sdpMid")]
        sdp_mid: Option<String>,
        #[serde(rename = "sdpMLineIndex")]
        sdp_mline_index: Option<u32>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SdpTag {
    Sdp,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IceTag {
    Ice,
}

impl RtcSignal {
    pub fn from_signaling(msg: SignalingMessage) -> Option<Self> {
        match msg {
            SignalingMessage::Sdp { sdp_type, sdp } => Some(Self::Sdp {
                msg_type: SdpTag::Sdp,
                sdp_type,
                sdp,
            }),
            SignalingMessage::Ice {
                candidate,
                sdp_mid,
                sdp_mline_index,
            } => Some(Self::Ice {
                msg_type: IceTag::Ice,
                candidate,
                sdp_mid,
                sdp_mline_index,
            }),
            _ => None,
        }
    }

    pub fn into_signaling(self) -> SignalingMessage {
        match self {
            Self::Sdp { sdp_type, sdp, .. } => SignalingMessage::Sdp { sdp_type, sdp },
            Self::Ice {
                candidate,
                sdp_mid,
                sdp_mline_index,
                ..
            } => SignalingMessage::Ice {
                candidate,
                sdp_mid,
                sdp_mline_index,
            },
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GameEntry {
    pub app_id: u32,
    pub name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CartridgeState {
    Shelf,
    Held,
    Console,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WireHandSide {
    Left,
    Right,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomToolKind {
    GameTable,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlMessage {
    PeerInfo {
        peer_id: u8,
        display_name: String,
        platform: Platform,
        #[serde(skip_serializing_if = "Option::is_none")]
        seat_index: Option<u8>,
    },
    LayoutChange {
        layout: LobbyLayout,
    },
    BackdropChange {
        backdrop: String,
    },
    ScreenState {
        peer_id: u8,
        sharing: bool,
        width: u32,
        height: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
    ScreenLimits {
        peer_id: u8,
        max_pixels: u32,
        max_fps: u32,
    },
    VoiceState {
        peer_id: u8,
        muted: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        handoff_reason: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        game_name: Option<String>,
    },
    Pointer {
        peer_id: u8,
        visible: bool,
        u: f32,
        v: f32,
        screen_owner_peer_id: u8,
    },
    RtcSignal {
        signal: RtcSignal,
    },
    GameLibrary {
        peer_id: u8,
        games: Vec<GameEntry>,
    },
    GameArt {
        app_id: u32,
        jpeg_b64: String,
    },
    Cartridge {
        peer_id: u8,
        owner_peer_id: u8,
        app_id: u32,
        state: CartridgeState,
        #[serde(skip_serializing_if = "Option::is_none")]
        hand: Option<WireHandSide>,
        #[serde(skip_serializing_if = "Option::is_none")]
        launch: Option<bool>,
    },
    RoomTool {
        peer_id: u8,
        tool: RoomToolKind,
        on: bool,
    },
}

/// Forward-compatible parse result for messages on the `"control"` DataChannel.
#[derive(Clone, Debug, PartialEq)]
pub enum ParsedControl {
    Message(ControlMessage),
    UnknownRoomTool {
        peer_id: u8,
        tool: String,
        on: bool,
    },
    UnknownType {
        msg_type: String,
    },
}

const KNOWN_CONTROL_TYPES: &[&str] = &[
    "peer_info",
    "layout_change",
    "backdrop_change",
    "screen_state",
    "screen_limits",
    "voice_state",
    "pointer",
    "rtc_signal",
    "game_library",
    "game_art",
    "cartridge",
    "room_tool",
];

pub fn parse_control_message(text: &str) -> Result<ParsedControl> {
    let val: serde_json::Value = serde_json::from_str(text).context("parsing control JSON")?;
    let Some(obj) = val.as_object() else {
        bail!("control message must be a JSON object");
    };
    let Some(msg_type) = obj.get("type").and_then(|v| v.as_str()) else {
        bail!("control message missing string 'type'");
    };
    if !KNOWN_CONTROL_TYPES.contains(&msg_type) {
        return Ok(ParsedControl::UnknownType {
            msg_type: msg_type.to_string(),
        });
    }
    if msg_type == "room_tool" {
        if let Ok(msg) = serde_json::from_value::<ControlMessage>(val.clone()) {
            return Ok(ParsedControl::Message(msg));
        }
        if let (Some(peer_id), Some(tool), Some(on)) = (
            obj.get("peer_id").and_then(|v| v.as_u64()).filter(|&n| n <= 255),
            obj.get("tool").and_then(|v| v.as_str()).filter(|s| !s.is_empty()),
            obj.get("on").and_then(|v| v.as_bool()),
        ) {
            if tool != "game_table" {
                return Ok(ParsedControl::UnknownRoomTool {
                    peer_id: peer_id as u8,
                    tool: tool.to_string(),
                    on,
                });
            }
        }
    }
    let msg: ControlMessage =
        serde_json::from_value(val).context("deserializing known control message")?;
    Ok(ParsedControl::Message(msg))
}

#[derive(Clone, Debug, PartialEq)]
pub struct WireHand {
    pub wrist_pos_mm: [i16; 3],
    pub wrist_rot_quat: [f32; 4],
    pub joints: Option<[i8; HAND_JOINTS_BYTES]>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct WireHands {
    pub left: Option<WireHand>,
    pub right: Option<WireHand>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct AvatarPacket {
    pub peer_id: u8,
    pub flags: u8,
    pub seq: u16,
    pub media_ts_ms: u32,
    pub delta_pos_mm: [i16; 3],
    pub delta_rot_quat: [f32; 4],
    pub eye_gaze: [i8; 2],
    pub blink_flags: u8,
    pub arkit52: Option<[u8; ARKIT52_COUNT]>,
    pub hands: Option<WireHands>,
}

pub fn normalize_quat(q: [f32; 4]) -> [f32; 4] {
    let x = q[0] as f64;
    let y = q[1] as f64;
    let z = q[2] as f64;
    let w = q[3] as f64;
    let len = (x * x + y * y + z * z + w * w).sqrt();
    if !len.is_finite() || len == 0.0 {
        return [0.0, 0.0, 0.0, 1.0];
    }
    [
        (x / len) as f32,
        (y / len) as f32,
        (z / len) as f32,
        (w / len) as f32,
    ]
}

fn quantize_component(v: f64) -> u32 {
    let c = v.clamp(-FRAC_1_SQRT_2, FRAC_1_SQRT_2);
    let q = js_round(((c + FRAC_1_SQRT_2) / (2.0 * FRAC_1_SQRT_2)) * SMALLEST_THREE_MAX_Q as f64);
    q.clamp(0.0, SMALLEST_THREE_MAX_Q as f64) as u32
}

/// Smallest-three unit quaternion packing into `u32` (matches `web/src/protocol/packets.ts`).
pub fn encode_smallest_three(q_input: [f32; 4]) -> u32 {
    let mut q = [
        q_input[0] as f64,
        q_input[1] as f64,
        q_input[2] as f64,
        q_input[3] as f64,
    ];
    let len = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    if !len.is_finite() || len == 0.0 {
        q = [0.0, 0.0, 0.0, 1.0];
    } else {
        for c in &mut q {
            *c /= len;
        }
    }

    let mut largest = 0usize;
    let mut max_abs = q[0].abs();
    for (i, v) in q.iter().enumerate().skip(1) {
        let a = v.abs();
        if a > max_abs {
            max_abs = a;
            largest = i;
        }
    }
    if q[largest] < 0.0 {
        for c in &mut q {
            *c = -*c;
        }
    }

    let mut rest = [0.0f64; 3];
    let mut idx = 0usize;
    for (i, v) in q.iter().enumerate() {
        if i != largest {
            rest[idx] = *v;
            idx += 1;
        }
    }
    let e0 = quantize_component(rest[0]);
    let e1 = quantize_component(rest[1]);
    let e2 = quantize_component(rest[2]);
    ((largest as u32 & 0x3) << 30) | (e0 << 20) | (e1 << 10) | e2
}

pub fn decode_smallest_three(packed: u32) -> [f32; 4] {
    let largest = ((packed >> 30) & 0x3) as usize;
    let qa = (packed >> 20) & 0x3FF;
    let qb = (packed >> 10) & 0x3FF;
    let qc = packed & 0x3FF;
    let scale = 2.0 * FRAC_1_SQRT_2;
    let max_q = SMALLEST_THREE_MAX_Q as f64;
    let a = (qa as f64 / max_q) * scale - FRAC_1_SQRT_2;
    let b = (qb as f64 / max_q) * scale - FRAC_1_SQRT_2;
    let c = (qc as f64 / max_q) * scale - FRAC_1_SQRT_2;
    let w_largest = (1.0 - (a * a + b * b + c * c)).max(0.0).sqrt();
    let vals = [a, b, c];
    let mut out = [0.0f64; 4];
    let mut idx = 0usize;
    for (i, dst) in out.iter_mut().enumerate() {
        if i == largest {
            *dst = w_largest;
        } else {
            *dst = vals[idx];
            idx += 1;
        }
    }
    let len = (out[0] * out[0] + out[1] * out[1] + out[2] * out[2] + out[3] * out[3]).sqrt();
    if !len.is_finite() || len == 0.0 {
        return [0.0, 0.0, 0.0, 1.0];
    }
    [
        (out[0] / len) as f32,
        (out[1] / len) as f32,
        (out[2] / len) as f32,
        (out[3] / len) as f32,
    ]
}

/// Wrap-aware `u16` sequence ordering (half-range window: 32768).
#[inline]
pub fn is_newer_seq(candidate: u16, last: u16) -> bool {
    let diff = candidate.wrapping_sub(last);
    diff != 0 && diff < 0x8000
}

pub fn encode_eye_gaze_deg(deg: f32) -> i8 {
    let clamped = deg.clamp(-EYE_GAZE_MAX_DEG, EYE_GAZE_MAX_DEG) as f64;
    let v = js_round((clamped / EYE_GAZE_MAX_DEG as f64) * EYE_GAZE_MAX_INT as f64);
    v.clamp(-(EYE_GAZE_MAX_INT as f64), EYE_GAZE_MAX_INT as f64) as i8
}

pub fn decode_eye_gaze_deg(encoded: i8) -> f32 {
    (encoded.clamp(-EYE_GAZE_MAX_INT, EYE_GAZE_MAX_INT) as f32 / EYE_GAZE_MAX_INT as f32)
        * EYE_GAZE_MAX_DEG
}

pub fn pack_blink_flags(left_blink: bool, right_blink: bool, openness01: f32) -> u8 {
    let open6 = js_round((openness01.clamp(0.0, 1.0) as f64) * BLINK_OPENNESS_MASK as f64)
        .clamp(0.0, BLINK_OPENNESS_MASK as f64) as u8;
    (open6 << BLINK_OPENNESS_SHIFT)
        | if left_blink { BLINK_FLAG_LEFT } else { 0 }
        | if right_blink { BLINK_FLAG_RIGHT } else { 0 }
}

pub fn unpack_blink_flags(flags: u8) -> (bool, bool, f32) {
    let left = (flags & BLINK_FLAG_LEFT) != 0;
    let right = (flags & BLINK_FLAG_RIGHT) != 0;
    let openness = ((flags >> BLINK_OPENNESS_SHIFT) & BLINK_OPENNESS_MASK) as f32
        / BLINK_OPENNESS_MASK as f32;
    (left, right, openness)
}

fn hands_block_bytes(hands: &WireHands) -> usize {
    let mut n = 1usize;
    for hand in [&hands.left, &hands.right].into_iter().flatten() {
        n += HAND_WRIST_BYTES + if hand.joints.is_some() { HAND_JOINTS_BYTES } else { 0 };
    }
    n
}

pub fn encode_avatar_packet(packet: &AvatarPacket) -> Result<Vec<u8>> {
    let has_face = (packet.flags & AVATAR_FLAG_HAS_FACE) != 0;
    if has_face && packet.arkit52.is_none() {
        bail!("arkit52 must be present when has_face flag is set");
    }
    let has_hands = (packet.flags & AVATAR_FLAG_HAS_HANDS) != 0;
    if has_hands && packet.hands.is_none() {
        bail!("hands must be present when has_hands flag is set");
    }

    let face_end = if has_face {
        AVATAR_POSE_FACE_PACKET_BYTES
    } else {
        AVATAR_POSE_PACKET_BYTES
    };
    let extra_hands = match (has_hands, &packet.hands) {
        (true, Some(h)) => hands_block_bytes(h),
        _ => 0,
    };
    let mut buf = Vec::with_capacity(face_end + extra_hands);
    buf.push(AVATAR_MAGIC_VER);
    buf.push(packet.peer_id);
    buf.push(packet.flags);
    buf.extend_from_slice(&packet.seq.to_le_bytes());
    buf.extend_from_slice(&packet.media_ts_ms.to_le_bytes());
    for v in packet.delta_pos_mm {
        buf.extend_from_slice(&v.to_le_bytes());
    }
    buf.extend_from_slice(&encode_smallest_three(packet.delta_rot_quat).to_le_bytes());
    buf.push(packet.eye_gaze[0].clamp(-EYE_GAZE_MAX_INT, EYE_GAZE_MAX_INT) as u8);
    buf.push(packet.eye_gaze[1].clamp(-EYE_GAZE_MAX_INT, EYE_GAZE_MAX_INT) as u8);
    buf.push(packet.blink_flags);

    if has_face {
        if let Some(ref face) = packet.arkit52 {
            buf.extend_from_slice(face);
        }
    }
    if has_hands {
        if let Some(ref hands) = packet.hands {
            let mut hflags = 0u8;
            if let Some(ref l) = hands.left {
                hflags |= HANDS_FLAG_LEFT;
                if l.joints.is_some() {
                    hflags |= HANDS_FLAG_LEFT_JOINTS;
                }
            }
            if let Some(ref r) = hands.right {
                hflags |= HANDS_FLAG_RIGHT;
                if r.joints.is_some() {
                    hflags |= HANDS_FLAG_RIGHT_JOINTS;
                }
            }
            buf.push(hflags);
            for hand in [&hands.left, &hands.right].into_iter().flatten() {
                for v in hand.wrist_pos_mm {
                    buf.extend_from_slice(&v.to_le_bytes());
                }
                buf.extend_from_slice(&encode_smallest_three(hand.wrist_rot_quat).to_le_bytes());
                if let Some(ref joints) = hand.joints {
                    for &j in joints {
                        buf.push(j as u8);
                    }
                }
            }
        }
    }
    Ok(buf)
}

fn read_hands_block(bytes: &[u8], start: usize) -> Option<WireHands> {
    if bytes.len() < start + 1 {
        return None;
    }
    let flags = bytes[start];
    let mut off = start + 1;
    let mut hands = WireHands::default();
    let specs = [
        (false, HANDS_FLAG_LEFT, HANDS_FLAG_LEFT_JOINTS),
        (true, HANDS_FLAG_RIGHT, HANDS_FLAG_RIGHT_JOINTS),
    ];
    for (is_right, present_bit, joints_bit) in specs {
        if (flags & present_bit) == 0 {
            continue;
        }
        let has_joints = (flags & joints_bit) != 0;
        let needed = HAND_WRIST_BYTES + if has_joints { HAND_JOINTS_BYTES } else { 0 };
        if bytes.len() < off + needed {
            return None;
        }
        let wrist_pos_mm = [
            i16::from_le_bytes([bytes[off], bytes[off + 1]]),
            i16::from_le_bytes([bytes[off + 2], bytes[off + 3]]),
            i16::from_le_bytes([bytes[off + 4], bytes[off + 5]]),
        ];
        let packed = u32::from_le_bytes([bytes[off + 6], bytes[off + 7], bytes[off + 8], bytes[off + 9]]);
        let wrist_rot_quat = decode_smallest_three(packed);
        off += HAND_WRIST_BYTES;
        let joints = if has_joints {
            let mut arr = [0i8; HAND_JOINTS_BYTES];
            for (dst, &src) in arr.iter_mut().zip(&bytes[off..off + HAND_JOINTS_BYTES]) {
                *dst = src as i8;
            }
            off += HAND_JOINTS_BYTES;
            Some(arr)
        } else {
            None
        };
        let hand = WireHand {
            wrist_pos_mm,
            wrist_rot_quat,
            joints,
        };
        if is_right {
            hands.right = Some(hand);
        } else {
            hands.left = Some(hand);
        }
    }
    Some(hands)
}

pub fn decode_avatar_packet(bytes: &[u8]) -> Option<AvatarPacket> {
    if bytes.len() < AVATAR_POSE_PACKET_BYTES {
        return None;
    }
    if bytes[0] != AVATAR_MAGIC_VER {
        return None;
    }
    let peer_id = bytes[1];
    let flags = bytes[2];
    let has_face = (flags & AVATAR_FLAG_HAS_FACE) != 0;
    if has_face && bytes.len() < AVATAR_POSE_FACE_PACKET_BYTES {
        return None;
    }
    let seq = u16::from_le_bytes([bytes[3], bytes[4]]);
    let media_ts_ms = u32::from_le_bytes([bytes[5], bytes[6], bytes[7], bytes[8]]);
    let delta_pos_mm = [
        i16::from_le_bytes([bytes[9], bytes[10]]),
        i16::from_le_bytes([bytes[11], bytes[12]]),
        i16::from_le_bytes([bytes[13], bytes[14]]),
    ];
    let packed = u32::from_le_bytes([bytes[15], bytes[16], bytes[17], bytes[18]]);
    let delta_rot_quat = decode_smallest_three(packed);
    let eye_gaze = [bytes[19] as i8, bytes[20] as i8];
    let blink_flags = bytes[21];

    let arkit52 = if has_face {
        let mut arr = [0u8; ARKIT52_COUNT];
        arr.copy_from_slice(&bytes[AVATAR_POSE_PACKET_BYTES..AVATAR_POSE_FACE_PACKET_BYTES]);
        Some(arr)
    } else {
        None
    };

    let hands = if (flags & AVATAR_FLAG_HAS_HANDS) != 0 {
        let start = if has_face {
            AVATAR_POSE_FACE_PACKET_BYTES
        } else {
            AVATAR_POSE_PACKET_BYTES
        };
        Some(read_hands_block(bytes, start)?)
    } else {
        None
    };

    Some(AvatarPacket {
        peer_id,
        flags,
        seq,
        media_ts_ms,
        delta_pos_mm,
        delta_rot_quat,
        eye_gaze,
        blink_flags,
        arkit52,
        hands,
    })
}

/// Encodes a signaling message with a 4-byte big-endian length prefix.
pub fn encode_framed_message(msg: &SignalingMessage) -> Result<Vec<u8>> {
    let json = serde_json::to_vec(msg).context("serializing signaling message")?;
    if json.is_empty() || json.len() > SIGNALING_MAX_FRAME_BYTES {
        bail!("signaling frame size out of bounds: {}", json.len());
    }
    let mut out = Vec::with_capacity(4 + json.len());
    out.extend_from_slice(&(json.len() as u32).to_be_bytes());
    out.extend_from_slice(&json);
    Ok(out)
}

/// Incremental decoder for 4-byte BE length-prefixed UTF-8 JSON signaling streams.
#[derive(Default)]
pub struct FrameDecoder {
    buffer: Vec<u8>,
}

impl FrameDecoder {
    pub fn new() -> Self {
        Self { buffer: Vec::new() }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<SignalingMessage>> {
        if !chunk.is_empty() {
            self.buffer.extend_from_slice(chunk);
        }
        let mut messages = Vec::new();
        let mut offset = 0usize;
        while self.buffer.len() - offset >= 4 {
            let len = u32::from_be_bytes([
                self.buffer[offset],
                self.buffer[offset + 1],
                self.buffer[offset + 2],
                self.buffer[offset + 3],
            ]) as usize;
            if len == 0 || len > SIGNALING_MAX_FRAME_BYTES {
                self.buffer.clear();
                bail!("invalid signaling frame length: {len}");
            }
            if self.buffer.len() - offset - 4 < len {
                break;
            }
            let slice = &self.buffer[offset + 4..offset + 4 + len];
            let msg: SignalingMessage =
                serde_json::from_slice(slice).context("decoding signaling message JSON")?;
            messages.push(msg);
            offset += 4 + len;
        }
        if offset > 0 {
            self.buffer.drain(..offset);
        }
        Ok(messages)
    }

    pub fn reset(&mut self) {
        self.buffer.clear();
    }
}
