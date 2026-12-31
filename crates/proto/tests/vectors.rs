use serde::Deserialize;
use serde_json::Value;
use vr_lobby_proto::arkit52::ARKIT52_COUNT;
use vr_lobby_proto::packets::{
    decode_avatar_packet, decode_smallest_three, encode_avatar_packet, encode_framed_message,
    encode_smallest_three, is_newer_seq, parse_control_message, AvatarPacket, ControlMessage,
    FrameDecoder, IceTag, LobbyLayout, ParsedControl, Platform, RoomToolKind, RtcSignal, SdpTag,
    SdpType, SignalingMessage, WireHand, WireHands, AVATAR_FLAG_HAS_EYE_GAZE, AVATAR_FLAG_HAS_FACE,
    AVATAR_FLAG_HAS_HANDS, AVATAR_FLAG_SPEAKING, AVATAR_HEADER_BYTES, AVATAR_MAGIC_VER,
    AVATAR_MAX_PACKET_BYTES, AVATAR_POSE_BYTES, AVATAR_POSE_FACE_PACKET_BYTES,
    AVATAR_POSE_PACKET_BYTES, AVATAR_TARGET_HZ, BLINK_FLAG_LEFT, BLINK_FLAG_RIGHT,
    BLINK_OPENNESS_MASK, BLINK_OPENNESS_SHIFT, EYE_GAZE_MAX_DEG, EYE_GAZE_MAX_INT,
    HANDS_FLAG_LEFT, HANDS_FLAG_LEFT_JOINTS, HANDS_FLAG_RIGHT, HANDS_FLAG_RIGHT_JOINTS,
    HAND_FINGER_JOINT_COUNT, HAND_JOINTS_BYTES, HAND_JOINT_COUNT, HAND_JOINT_UNIT_MM,
    HAND_WRIST_BYTES, PROTOCOL_VERSION, SIGNALING_MAX_FRAME_BYTES, SIGNALING_PORT,
    SMALLEST_THREE_MAX_Q,
};

#[derive(Deserialize)]
struct VectorsFile {
    quaternion_round_trips: Vec<QuatVector>,
    avatar_packets: Vec<AvatarVector>,
    avatar_hand_packets: Vec<AvatarHandVector>,
    sequence_ordering: Vec<SeqVector>,
    signaling_frames: Vec<SignalingVector>,
}

#[derive(Deserialize)]
struct QuatVector {
    name: String,
    input: [f32; 4],
    packed_u32: u32,
    packed_hex_le: String,
    decoded: [f32; 4],
    max_error_tolerance: f32,
}

#[derive(Deserialize)]
struct AvatarVector {
    name: String,
    expected_length: usize,
    hex: String,
    decoded: AvatarVectorBody,
}

#[derive(Deserialize)]
struct AvatarVectorBody {
    magic_ver: u8,
    peer_id: u8,
    flags: u8,
    seq: u16,
    media_ts_ms: u32,
    delta_pos_mm: [i16; 3],
    delta_rot_u32: u32,
    delta_rot_quat: [f32; 4],
    eye_gaze: [i8; 2],
    blink_flags: u8,
    arkit52: Option<Vec<u8>>,
}

#[derive(Deserialize)]
struct AvatarHandVector {
    name: String,
    expected_length: usize,
    hex: String,
    decoded: AvatarHandBody,
}

#[derive(Deserialize)]
struct AvatarHandBody {
    peer_id: u8,
    flags: u8,
    seq: u16,
    media_ts_ms: u32,
    delta_pos_mm: [i16; 3],
    delta_rot_quat: [f32; 4],
    eye_gaze: [i8; 2],
    blink_flags: u8,
    hands: AvatarHandMap,
}

#[derive(Deserialize)]
struct AvatarHandMap {
    left: Option<HandVec>,
    right: Option<HandVec>,
}

#[derive(Deserialize)]
struct HandVec {
    wrist_pos_mm: [i16; 3],
    wrist_rot_quat: [f32; 4],
    joints: Option<Vec<i8>>,
}

#[derive(Deserialize)]
struct SeqVector {
    candidate: u16,
    last: u16,
    is_newer: bool,
}

#[derive(Deserialize)]
struct SignalingVector {
    name: String,
    message: SignalingMessage,
    hex: String,
}

fn to_hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

fn from_hex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn load_vectors() -> VectorsFile {
    let json = include_str!("../../../protocol/test-vectors.json");
    serde_json::from_str(json).expect("valid protocol/test-vectors.json")
}

#[test]
fn quaternion_vectors_match_byte_for_byte() {
    let vf = load_vectors();
    for v in vf.quaternion_round_trips {
        let packed = encode_smallest_three(v.input);
        assert_eq!(packed, v.packed_u32, "packed mismatch for {}", v.name);
        assert_eq!(to_hex(&packed.to_le_bytes()), v.packed_hex_le, "hex LE mismatch for {}", v.name);
        let decoded = decode_smallest_three(packed);
        for i in 0..4 {
            assert!(
                (decoded[i] - v.decoded[i]).abs() <= v.max_error_tolerance,
                "{} component {i}: got {}, expected {}",
                v.name,
                decoded[i],
                v.decoded[i]
            );
        }
    }
}

#[test]
fn avatar_packet_vectors_match_byte_for_byte() {
    let vf = load_vectors();
    for v in vf.avatar_packets {
        let face = v.decoded.arkit52.map(|vec| {
            let arr: [u8; ARKIT52_COUNT] = vec.try_into().unwrap();
            arr
        });
        let pkt = AvatarPacket {
            peer_id: v.decoded.peer_id,
            flags: v.decoded.flags,
            seq: v.decoded.seq,
            media_ts_ms: v.decoded.media_ts_ms,
            delta_pos_mm: v.decoded.delta_pos_mm,
            delta_rot_quat: v.decoded.delta_rot_quat,
            eye_gaze: v.decoded.eye_gaze,
            blink_flags: v.decoded.blink_flags,
            arkit52: face,
            hands: None,
        };
        let encoded = encode_avatar_packet(&pkt).unwrap();
        assert_eq!(encoded.len(), v.expected_length, "len mismatch for {}", v.name);
        assert_eq!(to_hex(&encoded), v.hex, "hex mismatch for {}", v.name);

        let raw = from_hex(&v.hex);
        assert_eq!(raw[0], v.decoded.magic_ver);
        assert_eq!(
            u32::from_le_bytes([raw[15], raw[16], raw[17], raw[18]]),
            v.decoded.delta_rot_u32
        );
        let dec = decode_avatar_packet(&raw).expect("decode should succeed");
        assert_eq!(dec.peer_id, v.decoded.peer_id);
        assert_eq!(dec.flags, v.decoded.flags);
        assert_eq!(dec.seq, v.decoded.seq);
        assert_eq!(dec.media_ts_ms, v.decoded.media_ts_ms);
        assert_eq!(dec.delta_pos_mm, v.decoded.delta_pos_mm);
        assert_eq!(dec.eye_gaze, v.decoded.eye_gaze);
        assert_eq!(dec.blink_flags, v.decoded.blink_flags);
        assert_eq!(dec.arkit52, face);
    }
}

#[test]
fn avatar_hand_packet_vectors_match_byte_for_byte() {
    let vf = load_vectors();
    for v in vf.avatar_hand_packets {
        let conv = |h: HandVec| WireHand {
            wrist_pos_mm: h.wrist_pos_mm,
            wrist_rot_quat: h.wrist_rot_quat,
            joints: h.joints.map(|vec| {
                let arr: [i8; HAND_JOINTS_BYTES] = vec.try_into().unwrap();
                arr
            }),
        };
        let pkt = AvatarPacket {
            peer_id: v.decoded.peer_id,
            flags: v.decoded.flags,
            seq: v.decoded.seq,
            media_ts_ms: v.decoded.media_ts_ms,
            delta_pos_mm: v.decoded.delta_pos_mm,
            delta_rot_quat: v.decoded.delta_rot_quat,
            eye_gaze: v.decoded.eye_gaze,
            blink_flags: v.decoded.blink_flags,
            arkit52: None,
            hands: Some(WireHands {
                left: v.decoded.hands.left.map(conv),
                right: v.decoded.hands.right.map(conv),
            }),
        };
        let encoded = encode_avatar_packet(&pkt).unwrap();
        assert_eq!(encoded.len(), v.expected_length, "len mismatch for {}", v.name);
        assert_eq!(to_hex(&encoded), v.hex, "hex mismatch for {}", v.name);

        let dec = decode_avatar_packet(&encoded).expect("hand packet decode should succeed");
        assert_eq!(dec.hands.as_ref().unwrap().left.is_some(), pkt.hands.as_ref().unwrap().left.is_some());
        assert_eq!(dec.hands.as_ref().unwrap().right.is_some(), pkt.hands.as_ref().unwrap().right.is_some());
        if let Some(ref r) = pkt.hands.as_ref().unwrap().right {
            assert_eq!(dec.hands.as_ref().unwrap().right.as_ref().unwrap().joints, r.joints);
        }
    }
}

#[test]
fn sequence_ordering_vectors() {
    let vf = load_vectors();
    for v in vf.sequence_ordering {
        assert_eq!(
            is_newer_seq(v.candidate, v.last),
            v.is_newer,
            "is_newer_seq({}, {})",
            v.candidate,
            v.last
        );
    }
}

#[test]
fn signaling_framing_vectors_and_split_chunks() {
    let vf = load_vectors();
    for v in vf.signaling_frames {
        let encoded = encode_framed_message(&v.message).unwrap();
        assert_eq!(to_hex(&encoded), v.hex, "frame hex mismatch for {}", v.name);

        let mut dec = FrameDecoder::new();
        let mut got = Vec::new();
        for chunk in encoded.chunks(3) {
            got.extend(dec.push(chunk).unwrap());
        }
        assert_eq!(got, vec![v.message]);
    }
}

#[test]
fn control_roundtrip() {
    let msg = ControlMessage::RtcSignal {
        signal: RtcSignal::Sdp {
            msg_type: SdpTag::Sdp,
            sdp_type: SdpType::Offer,
            sdp: "v=0\r\n".into(),
        },
    };
    let json = serde_json::to_string(&msg).unwrap();
    assert!(json.contains("\"type\":\"rtc_signal\""));
    assert!(json.contains("\"sdp_type\":\"offer\""));
    assert_eq!(serde_json::from_str::<ControlMessage>(&json).unwrap(), msg);

    let sig_ice = RtcSignal::Ice {
        msg_type: IceTag::Ice,
        candidate: "candidate:1".into(),
        sdp_mid: Some("0".into()),
        sdp_mline_index: Some(0),
    };
    let ice_json = serde_json::to_string(&ControlMessage::RtcSignal { signal: sig_ice.clone() }).unwrap();
    assert!(ice_json.contains("\"sdpMid\":\"0\""));
    assert!(ice_json.contains("\"sdpMLineIndex\":0"));

    let peer_info = ControlMessage::PeerInfo {
        peer_id: 1,
        display_name: "Steam Frame".into(),
        platform: Platform::SteamFrame,
        seat_index: Some(1),
    };
    assert!(serde_json::to_string(&peer_info).unwrap().contains("\"steam-frame\""));

    let layout = ControlMessage::LayoutChange {
        layout: LobbyLayout::Conversational,
    };
    assert!(serde_json::to_string(&layout).unwrap().contains("\"conversational\""));
}

#[test]
fn schema_x_constants_match_rust_proto() {
    let schema: Value = serde_json::from_str(include_str!("../../../protocol/schema.json")).unwrap();
    let c = &schema["x-constants"];
    assert_eq!(c["protocolVersion"].as_u64(), Some(PROTOCOL_VERSION as u64));
    assert_eq!(c["signalingPort"].as_u64(), Some(SIGNALING_PORT as u64));
    assert_eq!(c["signalingMaxFrameBytes"].as_u64(), Some(SIGNALING_MAX_FRAME_BYTES as u64));
    assert_eq!(c["avatarMagicVer"].as_u64(), Some(AVATAR_MAGIC_VER as u64));
    assert_eq!(c["avatarHeaderBytes"].as_u64(), Some(AVATAR_HEADER_BYTES as u64));
    assert_eq!(c["avatarPoseBytes"].as_u64(), Some(AVATAR_POSE_BYTES as u64));
    assert_eq!(c["avatarPosePacketBytes"].as_u64(), Some(AVATAR_POSE_PACKET_BYTES as u64));
    assert_eq!(c["avatarFaceBytes"].as_u64(), Some(ARKIT52_COUNT as u64));
    assert_eq!(c["avatarPoseFacePacketBytes"].as_u64(), Some(AVATAR_POSE_FACE_PACKET_BYTES as u64));
    assert_eq!(c["avatarMaxPacketBytes"].as_u64(), Some(AVATAR_MAX_PACKET_BYTES as u64));
    assert_eq!(c["avatarTargetHz"].as_u64(), Some(AVATAR_TARGET_HZ as u64));
    assert_eq!(c["avatarFlags"]["hasFace"].as_u64(), Some(AVATAR_FLAG_HAS_FACE as u64));
    assert_eq!(c["avatarFlags"]["hasEyeGaze"].as_u64(), Some(AVATAR_FLAG_HAS_EYE_GAZE as u64));
    assert_eq!(c["avatarFlags"]["speaking"].as_u64(), Some(AVATAR_FLAG_SPEAKING as u64));
    assert_eq!(c["avatarFlags"]["hasHands"].as_u64(), Some(AVATAR_FLAG_HAS_HANDS as u64));
    assert_eq!(c["handJointCount"].as_u64(), Some(HAND_JOINT_COUNT as u64));
    assert_eq!(c["handFingerJointCount"].as_u64(), Some(HAND_FINGER_JOINT_COUNT as u64));
    assert_eq!(c["handWristBytes"].as_u64(), Some(HAND_WRIST_BYTES as u64));
    assert_eq!(c["handJointsBytes"].as_u64(), Some(HAND_JOINTS_BYTES as u64));
    assert_eq!(c["handJointUnitMm"].as_u64(), Some(HAND_JOINT_UNIT_MM as u64));
    assert_eq!(c["handsFlags"]["left"].as_u64(), Some(HANDS_FLAG_LEFT as u64));
    assert_eq!(c["handsFlags"]["right"].as_u64(), Some(HANDS_FLAG_RIGHT as u64));
    assert_eq!(c["handsFlags"]["leftJoints"].as_u64(), Some(HANDS_FLAG_LEFT_JOINTS as u64));
    assert_eq!(c["handsFlags"]["rightJoints"].as_u64(), Some(HANDS_FLAG_RIGHT_JOINTS as u64));
    assert_eq!(c["blinkFlags"]["leftBlink"].as_u64(), Some(BLINK_FLAG_LEFT as u64));
    assert_eq!(c["blinkFlags"]["rightBlink"].as_u64(), Some(BLINK_FLAG_RIGHT as u64));
    assert_eq!(c["blinkFlags"]["opennessShift"].as_u64(), Some(BLINK_OPENNESS_SHIFT as u64));
    assert_eq!(c["blinkFlags"]["opennessMask"].as_u64(), Some(BLINK_OPENNESS_MASK as u64));
    assert_eq!(c["eyeGazeMaxDeg"].as_f64(), Some(EYE_GAZE_MAX_DEG as f64));
    assert_eq!(c["eyeGazeMaxInt"].as_i64(), Some(EYE_GAZE_MAX_INT as i64));
    assert_eq!(c["smallestThreeMaxQuantized"].as_u64(), Some(SMALLEST_THREE_MAX_Q as u64));
}

#[test]
fn parse_control_message_forward_compat() {
    let known = r#"{"type":"room_tool","peer_id":0,"tool":"game_table","on":true}"#;
    assert_eq!(
        parse_control_message(known).unwrap(),
        ParsedControl::Message(ControlMessage::RoomTool {
            peer_id: 0,
            tool: RoomToolKind::GameTable,
            on: true,
        })
    );

    let unknown_tool = r#"{"type":"room_tool","peer_id":1,"tool":"whiteboard","on":true}"#;
    assert_eq!(
        parse_control_message(unknown_tool).unwrap(),
        ParsedControl::UnknownRoomTool {
            peer_id: 1,
            tool: "whiteboard".into(),
            on: true,
        }
    );

    let unknown_type = r#"{"type":"party_confetti","count":10}"#;
    assert_eq!(
        parse_control_message(unknown_type).unwrap(),
        ParsedControl::UnknownType {
            msg_type: "party_confetti".into(),
        }
    );
}

