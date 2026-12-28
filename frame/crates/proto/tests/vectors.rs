use serde::Deserialize;
use serde_json::Value;
use vr_lobby_proto::arkit52::ARKIT52_COUNT;
use vr_lobby_proto::ipc::{
    decode_daemon_to_xr, decode_xr_to_daemon, encode_daemon_to_xr, encode_xr_to_daemon,
    DaemonToXr, HrtfPosePayload, LocalFacePayload, ProtocolNoticePayload, SessionStatusPayload,
    XrToDaemon,
};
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
use vr_lobby_proto::world::{
    decode_world_asset_chunk, decode_world_state_packet, encode_world_asset_chunk,
    encode_world_state_packet, join_world_script_parts, parse_world_message,
    serialize_world_message, ParsedWorldMessage, PatchField, WorldBodyState, WorldEntity,
    WorldEvent, WorldMessage, WorldPatch, WorldPhysics, WorldScalar, WorldScalars, WorldShape,
    WorldShapeKind, WorldStatePacket, WORLD_ASSET_CHUNK_HEADER_BYTES,
    WORLD_ASSET_CHUNK_MAGIC_VER, WORLD_ASSET_CHUNK_PAYLOAD_BYTES, WORLD_ASSET_MAX_BYTES,
    WORLD_ASSET_MAX_COUNT, WORLD_ASSET_MAX_IMAGE_PIXELS, WORLD_ASSET_MAX_MODEL_PARTS,
    WORLD_ASSET_MAX_MODEL_TEXTURES, WORLD_ASSET_MAX_MODEL_TRIANGLES,
    WORLD_ASSET_MAX_SOUND_SECONDS, WORLD_ASSET_MAX_TOTAL_BYTES, WORLD_MAX_ENTITIES,
    WORLD_MAX_ENTITIES_HELD, WORLD_MAX_MESSAGE_BYTES, WORLD_MAX_REV_JUMP, WORLD_MAX_TOMBSTONES,
    WORLD_NID_GUEST_MAX, WORLD_NID_GUEST_MIN, WORLD_NID_HOST_MAX, WORLD_NID_HOST_MIN,
    WORLD_QUAT_TOLERANCE, WORLD_SCRIPT_MAX_PARTS, WORLD_STATE_BODY_BYTES,
    WORLD_STATE_HEADER_BYTES, WORLD_STATE_MAGIC_VER, WORLD_STATE_MAX_HZ,
    WORLD_STATE_MAX_PACKET_BYTES, WORLD_VERSION,
};
use vr_lobby_proto::world_store::{WorldDelta, WorldStore};

#[derive(Deserialize)]
struct VectorsFile {
    quaternion_round_trips: Vec<QuatVector>,
    avatar_packets: Vec<AvatarVector>,
    avatar_hand_packets: Vec<AvatarHandVector>,
    sequence_ordering: Vec<SeqVector>,
    signaling_frames: Vec<SignalingVector>,
    world_state_packets: Vec<WorldStateVector>,
    world_asset_chunks: Vec<WorldAssetChunkVector>,
}

#[derive(Deserialize)]
struct WorldStateVector {
    name: String,
    expected_length: usize,
    hex: String,
    input: WorldStateInput,
    decoded_bodies: Vec<WorldBodyVec>,
}

#[derive(Deserialize)]
struct WorldStateInput {
    peer_id: u8,
    seq: u16,
    bodies: Vec<WorldBodyVec>,
}

#[derive(Deserialize)]
struct WorldBodyVec {
    nid: u16,
    pos: [f32; 3],
    rot: [f32; 4],
    linvel: [f32; 3],
    sleeping: bool,
}

#[derive(Deserialize)]
struct WorldAssetChunkVector {
    name: String,
    hash: String,
    offset: u32,
    size: u32,
    payload_bytes: usize,
    hex: String,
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
    let json = include_str!("../../../../protocol/test-vectors.json");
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
fn control_and_ipc_roundtrip() {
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

    let x2d = XrToDaemon::HrtfPose(HrtfPosePayload {
        listener_pos: [1.0, 2.0, 3.0],
        listener_fwd: [0.0, 0.0, -1.0],
        listener_up: [0.0, 1.0, 0.0],
        remote_mouth_pos: [0.5, 1.5, 1.9],
    });
    let f = encode_xr_to_daemon(&x2d).unwrap();
    assert_eq!(decode_xr_to_daemon(&f[4..]).unwrap(), x2d);

    let d2x = DaemonToXr::LocalFace(LocalFacePayload {
        arkit52: [42; ARKIT52_COUNT],
        rms: 0.25,
        speaking: true,
        openness: 0.8,
        left_blink: false,
        right_blink: true,
    });
    let f2 = encode_daemon_to_xr(&d2x).unwrap();
    assert_eq!(decode_daemon_to_xr(&f2[4..]).unwrap(), d2x);

    let status = DaemonToXr::SessionStatus(SessionStatusPayload {
        role: "host".into(),
        local_peer_id: 0,
        remote_peer_id: 1,
        invite_addr: "tc123".into(),
        connection_state: "connected".into(),
        display_name: "Frame".into(),
        remote_display_name: "Friend".into(),
        mic_muted: false,
        handoff_reason: None,
        game_name: None,
    });
    let f3 = encode_daemon_to_xr(&status).unwrap();
    assert_eq!(decode_daemon_to_xr(&f3[4..]).unwrap(), status);

    let ws_sync = DaemonToXr::WorldSync(vr_lobby_proto::world_store::WorldSyncPayload {
        connected: true,
        physics: vr_lobby_proto::world::default_world_physics(),
        entities: vec![],
        peer_engines: Some(vec!["none".into(), "simple".into()]),
        active_rules: vec!["score".into()],
    });
    let f4 = encode_daemon_to_xr(&ws_sync).unwrap();
    assert_eq!(decode_daemon_to_xr(&f4[4..]).unwrap(), ws_sync);

    let wd = DaemonToXr::WorldDelta(Box::new(WorldDelta::Update {
        entity: WorldEntity {
            id: "ball".into(),
            nid: 1,
            creator: 0,
            owner: 0,
            pos: [0.0, 1.0, 0.0],
            rot: [0.0, 0.0, 0.0, 1.0],
            scale: None,
            shape: None,
            material: None,
            body: None,
            grabbable: Some(true),
            label: None,
            tags: None,
            model: None,
            sound: None,
        },
        patch: Box::new(WorldPatch {
            grabbable: PatchField::Remove,
            scale: PatchField::Set(2.0),
            ..Default::default()
        }),
    }));
    let f5 = encode_daemon_to_xr(&wd).unwrap();
    assert_eq!(decode_daemon_to_xr(&f5[4..]).unwrap(), wd);

    let raw_ws = DaemonToXr::WorldStateRaw {
        recv_ms: 999,
        bytes: vec![0xB1, 0, 0, 0, 0],
    };
    let f6 = encode_daemon_to_xr(&raw_ws).unwrap();
    assert_eq!(decode_daemon_to_xr(&f6[4..]).unwrap(), raw_ws);

    let notice = DaemonToXr::ProtocolNotice(ProtocolNoticePayload {
        key: "dc:future".into(),
        active: true,
        title: "DATA CHANNEL 'future'".into(),
        detail: "UNSUPPORTED".into(),
    });
    let f7 = encode_daemon_to_xr(&notice).unwrap();
    assert_eq!(decode_daemon_to_xr(&f7[4..]).unwrap(), notice);
}

#[test]
fn schema_x_constants_match_rust_proto() {
    let schema: Value = serde_json::from_str(include_str!("../../../../protocol/schema.json")).unwrap();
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

    let w = &c["world"];
    assert_eq!(w["version"].as_u64(), Some(WORLD_VERSION as u64));
    assert_eq!(w["maxEntities"].as_u64(), Some(WORLD_MAX_ENTITIES as u64));
    assert_eq!(w["maxEntitiesHeld"].as_u64(), Some(WORLD_MAX_ENTITIES_HELD as u64));
    assert_eq!(w["maxTombstones"].as_u64(), Some(WORLD_MAX_TOMBSTONES as u64));
    assert_eq!(w["maxMessageBytes"].as_u64(), Some(WORLD_MAX_MESSAGE_BYTES as u64));
    assert_eq!(w["quatTolerance"].as_f64(), Some(WORLD_QUAT_TOLERANCE));
    assert_eq!(w["nidHost"][0].as_u64(), Some(WORLD_NID_HOST_MIN as u64));
    assert_eq!(w["nidHost"][1].as_u64(), Some(WORLD_NID_HOST_MAX as u64));
    assert_eq!(w["nidGuest"][0].as_u64(), Some(WORLD_NID_GUEST_MIN as u64));
    assert_eq!(w["nidGuest"][1].as_u64(), Some(WORLD_NID_GUEST_MAX as u64));
    assert_eq!(w["stateMagicVer"].as_u64(), Some(WORLD_STATE_MAGIC_VER as u64));
    assert_eq!(w["stateHeaderBytes"].as_u64(), Some(WORLD_STATE_HEADER_BYTES as u64));
    assert_eq!(w["stateBodyBytes"].as_u64(), Some(WORLD_STATE_BODY_BYTES as u64));
    assert_eq!(w["stateMaxPacketBytes"].as_u64(), Some(WORLD_STATE_MAX_PACKET_BYTES as u64));
    assert_eq!(w["stateMaxHz"].as_u64(), Some(WORLD_STATE_MAX_HZ as u64));
    assert_eq!(w["maxRevJump"].as_u64(), Some(WORLD_MAX_REV_JUMP as u64));

    let a = &w["assets"];
    assert_eq!(a["maxBytes"].as_u64(), Some(WORLD_ASSET_MAX_BYTES as u64));
    assert_eq!(a["maxCount"].as_u64(), Some(WORLD_ASSET_MAX_COUNT as u64));
    assert_eq!(a["maxTotalBytes"].as_u64(), Some(WORLD_ASSET_MAX_TOTAL_BYTES as u64));
    assert_eq!(a["chunkMagicVer"].as_u64(), Some(WORLD_ASSET_CHUNK_MAGIC_VER as u64));
    assert_eq!(a["chunkHeaderBytes"].as_u64(), Some(WORLD_ASSET_CHUNK_HEADER_BYTES as u64));
    assert_eq!(a["chunkPayloadBytes"].as_u64(), Some(WORLD_ASSET_CHUNK_PAYLOAD_BYTES as u64));
    assert_eq!(a["maxModelTriangles"].as_u64(), Some(WORLD_ASSET_MAX_MODEL_TRIANGLES as u64));
    assert_eq!(a["maxModelTextures"].as_u64(), Some(WORLD_ASSET_MAX_MODEL_TEXTURES as u64));
    assert_eq!(a["maxModelParts"].as_u64(), Some(WORLD_ASSET_MAX_MODEL_PARTS as u64));
    assert_eq!(a["maxImagePixels"].as_u64(), Some(WORLD_ASSET_MAX_IMAGE_PIXELS as u64));
    assert_eq!(a["maxSoundSeconds"].as_u64(), Some(WORLD_ASSET_MAX_SOUND_SECONDS as u64));
}

#[test]
fn world_state_vectors_match_byte_for_byte() {
    let vf = load_vectors();
    for v in vf.world_state_packets {
        let pkt = WorldStatePacket {
            peer_id: v.input.peer_id,
            seq: v.input.seq,
            bodies: v
                .input
                .bodies
                .into_iter()
                .map(|b| WorldBodyState {
                    nid: b.nid,
                    pos: b.pos,
                    rot: b.rot,
                    linvel: b.linvel,
                    sleeping: b.sleeping,
                })
                .collect(),
        };
        let encoded = encode_world_state_packet(&pkt).unwrap();
        assert_eq!(encoded.len(), v.expected_length, "len mismatch for {}", v.name);
        assert_eq!(to_hex(&encoded), v.hex, "hex mismatch for {}", v.name);

        let dec = decode_world_state_packet(&from_hex(&v.hex)).expect("decode should succeed");
        assert_eq!(dec.peer_id, v.input.peer_id);
        assert_eq!(dec.seq, v.input.seq);
        assert_eq!(dec.bodies.len(), v.decoded_bodies.len());
        for (got, exp) in dec.bodies.iter().zip(v.decoded_bodies.iter()) {
            assert_eq!(got.nid, exp.nid);
            assert_eq!(got.sleeping, exp.sleeping);
            for i in 0..3 {
                assert!((got.pos[i] - exp.pos[i]).abs() < 1e-4, "{} pos[{i}]", v.name);
                assert!((got.linvel[i] - exp.linvel[i]).abs() < 1e-3, "{} linvel[{i}]", v.name);
            }
            for i in 0..4 {
                assert!((got.rot[i] - exp.rot[i]).abs() < 1e-3, "{} rot[{i}]", v.name);
            }
        }
    }

    // Reject malformed packets.
    assert!(decode_world_state_packet(&[0xB1, 0, 0, 0]).is_none());
    assert!(decode_world_state_packet(&[0xA1, 0, 0, 0, 0]).is_none());
    assert!(decode_world_state_packet(&[0xB1, 0, 0, 0, 1]).is_none());
    let mut bad_nid = from_hex("b10000000100000000000000000000000000000000000000");
    assert!(decode_world_state_packet(&bad_nid).is_none());
    bad_nid[5] = 0xFF;
    bad_nid[6] = 0xFF;
    assert!(decode_world_state_packet(&bad_nid).is_none());
}

#[test]
fn world_asset_chunk_vectors_match_byte_for_byte() {
    let vf = load_vectors();
    for v in vf.world_asset_chunks {
        let asset: Vec<u8> = if v.name == "whole asset in one chunk" {
            b"abc".to_vec()
        } else {
            (0..v.size as usize)
                .map(|i| ((7 * i + (i / 256)) % 256) as u8)
                .collect()
        };
        let hash_bytes: [u8; 32] = from_hex(&v.hash).try_into().unwrap();
        let encoded = encode_world_asset_chunk(&hash_bytes, &asset, v.offset).unwrap();
        assert_eq!(to_hex(&encoded), v.hex, "chunk hex mismatch for {}", v.name);

        let dec = decode_world_asset_chunk(&from_hex(&v.hex)).expect("chunk decode should succeed");
        assert_eq!(dec.hash, hash_bytes);
        assert_eq!(dec.offset, v.offset);
        assert_eq!(dec.size, v.size);
        assert_eq!(dec.payload.len(), v.payload_bytes);
        assert_eq!(dec.payload, asset[v.offset as usize..v.offset as usize + v.payload_bytes]);
    }

    assert!(decode_world_asset_chunk(&[0xC1; 44]).is_none());
    assert!(decode_world_asset_chunk(&[0xC2; 45]).is_none());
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

#[test]
fn parse_world_message_validation_matrix() {
    let hash = "a".repeat(64);
    let emoji_200 = "🎯".repeat(200);
    let emoji_201 = "🎯".repeat(201);

    let valid = [
        // Extra top-level field ignored per world.md §1
        r#"{"type":"world_hello","v":1,"peer_id":0,"engines":["none","simple"],"entities":0,"future":true}"#.to_string(),
        format!(r##"{{"type":"world_spawn","rev":1,"entity":{{"id":"e1","nid":1,"creator":0,"owner":0,"pos":[0,1,0],"rot":[0,0,0,1.05],"shape":{{"kind":"capsule","size":[0.5,1.0]}},"label":{{"text":"{emoji_200}","size":0.1,"color":"#abcdef"}},"model":{{"asset":"{hash}"}},"sound":{{"asset":"{hash}","loop":true,"autoplay":false}}}}}}"##),
        format!(r#"{{"type":"world_update","rev":2,"id":"e1","nid":1,"patch":{{"label":null,"material":{{"texture":"{hash}"}},"linvel":[0,5,0]}}}}"#),
        r#"{"type":"world_spawn","rev":3,"entity":{"id":"t1","nid":32768,"creator":1,"owner":1,"pos":[0,0,0],"rot":[0,0,0,1],"shape":{"kind":"torus","size":[0.5,0.5]}}}"#.to_string(),
        format!(r#"{{"type":"world_asset_meta","hash":"{hash}","size":123,"mime":"model/gltf-binary"}}"#),
    ];
    for s in valid {
        let parsed =
            parse_world_message(&s).unwrap_or_else(|e| panic!("should accept: {s} ({e})"));
        assert!(matches!(parsed, ParsedWorldMessage::Message(_)));
    }

    // Unsupported hello version and unknown type
    assert!(matches!(
        parse_world_message(r#"{"type":"world_hello","v":2,"peer_id":0,"engines":[],"entities":0}"#).unwrap(),
        ParsedWorldMessage::UnsupportedVersion { .. }
    ));
    assert!(matches!(
        parse_world_message(r#"{"type":"world_future_op","x":1}"#).unwrap(),
        ParsedWorldMessage::UnknownType { ref msg_type } if msg_type == "world_future_op"
    ));

    // Rejected cases
    let invalid = [
        // Nested unknown field
        r##"{"type":"world_spawn","rev":1,"entity":{"id":"e1","nid":1,"creator":0,"owner":0,"pos":[0,1,0],"rot":[0,0,0,1],"colour":"#ff0000"}}"##.to_string(),
        // Emoji 201 chars
        format!(r#"{{"type":"world_spawn","rev":1,"entity":{{"id":"e1","nid":1,"creator":0,"owner":0,"pos":[0,1,0],"rot":[0,0,0,1],"label":{{"text":"{emoji_201}"}}}}}}"#),
        // Non-unit quat
        r#"{"type":"world_spawn","rev":1,"entity":{"id":"e1","nid":1,"creator":0,"owner":0,"pos":[0,1,0],"rot":[1,1,1,1]}}"#.to_string(),
        // Capsule too short
        r#"{"type":"world_spawn","rev":1,"entity":{"id":"e1","nid":1,"creator":0,"owner":0,"pos":[0,1,0],"rot":[0,0,0,1],"shape":{"kind":"capsule","size":[0.5,0.9]}}}"#.to_string(),
        // Torus tube > radius
        r#"{"type":"world_spawn","rev":1,"entity":{"id":"e1","nid":1,"creator":0,"owner":0,"pos":[0,1,0],"rot":[0,0,0,1],"shape":{"kind":"torus","size":[0.2,0.3]}}}"#.to_string(),
        // Wrong creator nid range
        r#"{"type":"world_spawn","rev":1,"entity":{"id":"e1","nid":32768,"creator":0,"owner":0,"pos":[0,1,0],"rot":[0,0,0,1]}}"#.to_string(),
        r#"{"type":"world_spawn","rev":1,"entity":{"id":"e1","nid":1,"creator":1,"owner":1,"pos":[0,1,0],"rot":[0,0,0,1]}}"#.to_string(),
        // Null pos in patch
        r#"{"type":"world_update","rev":2,"id":"e1","nid":1,"patch":{"pos":null}}"#.to_string(),
        // Over 16384 bytes
        format!(r#"{{"type":"world_reset","rev":1,"pad":"{}"}}"#, "x".repeat(WORLD_MAX_MESSAGE_BYTES)),
        // Non-integer nid
        r#"{"type":"world_update","rev":2,"id":"e1","nid":1.5,"patch":{}}"#.to_string(),
    ];
    for s in invalid {
        assert!(parse_world_message(&s).is_err(), "should reject: {s}");
    }

    // Verify quaternion normalization on decode
    let parsed = parse_world_message(
        r#"{"type":"world_spawn","rev":1,"entity":{"id":"e1","nid":1,"creator":0,"owner":0,"pos":[0,1,0],"rot":[0,0,0,1.05]}}"#,
    )
    .unwrap();
    if let ParsedWorldMessage::Message(b) = parsed {
        if let WorldMessage::WorldSpawn { entity, .. } = *b {
            assert!((entity.rot[3] - 1.0).abs() < 1e-6);
            let rt = vr_lobby_proto::world::serialize_world_message(&WorldMessage::WorldSpawn { rev: 1, entity }).unwrap();
            assert!(rt.len() <= WORLD_MAX_MESSAGE_BYTES);
        } else {
            panic!("expected WorldSpawn");
        }
    } else {
        panic!("expected Message");
    }
}

#[test]
fn world_store_handles_asset_need_rules_and_rev_jump() {
    let mut host = WorldStore::new(0, vec!["none".into()]);
    let mut guest = WorldStore::new(1, vec!["none".into(), "simple".into()]);
    let h_out = host.peer_opened();
    let g_out = guest.peer_opened();
    for m in h_out {
        let (reply, _) = guest.handle_message(m);
        for r in reply {
            host.handle_message(r);
        }
    }
    for m in g_out {
        let (reply, _) = host.handle_message(m);
        for r in reply {
            guest.handle_message(r);
        }
    }

    // Asset need returns world_asset_none
    let hash = "b".repeat(64);
    let (reply, _) = host.handle_message(WorldMessage::WorldAssetNeed { hash: hash.clone() });
    assert_eq!(reply, vec![WorldMessage::WorldAssetNone { hash }]);

    // Rules event tracking
    let mut data = WorldScalars::new();
    data.insert("name".into(), WorldScalar::String("my_rules".into()));
    data.insert("on".into(), WorldScalar::Bool(true));
    let (_, deltas) = host.handle_message(WorldMessage::WorldEvent {
        event: WorldEvent {
            name: "rules".into(),
            id: None,
            other: None,
            peer_id: None,
            data: Some(data),
        },
    });
    assert!(deltas.contains(&WorldDelta::ActiveRules(vec!["my_rules".into()])));
    assert_eq!(host.active_rules(), vec!["my_rules".to_string()]);

    // Excessive rev jump rejected
    let before = host.clock();
    let (_, deltas) = host.handle_message(WorldMessage::WorldPhysics {
        rev: before + WORLD_MAX_REV_JUMP + 5,
        physics: WorldPhysics {
            engine: "none".into(),
            gravity: [0.0, 0.0, 0.0],
            time_scale: None,
            floor: None,
            params: None,
        },
    });
    assert!(deltas.is_empty());
    assert_eq!(host.clock(), before);

    // peer_closed clears active_rules
    let close_deltas = host.peer_closed();
    assert!(close_deltas.contains(&WorldDelta::ActiveRules(vec![])));
    assert!(host.active_rules().is_empty());
}

#[test]
fn world_store_random_convergence_400_seeds() {
    struct Mulberry32(u32);
    impl Mulberry32 {
        fn next_f64(&mut self) -> f64 {
            self.0 = self.0.wrapping_add(0x6d2b79f5);
            let mut t = (self.0 ^ (self.0 >> 15)).wrapping_mul(1 | self.0);
            t = (t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t))) ^ t;
            ((t ^ (t >> 14)) as f64) / 4294967296.0
        }
        fn int(&mut self, n: usize) -> usize {
            (self.next_f64() * n as f64) as usize
        }
    }

    let connect = |a: &mut WorldStore, b: &mut WorldStore| {
        let mut qa = a.peer_opened();
        let mut qb = b.peer_opened();
        while !qa.is_empty() || !qb.is_empty() {
            let batch_a = std::mem::take(&mut qa);
            for m in batch_a {
                let (rep, _) = b.handle_message(m);
                qb.extend(rep);
            }
            let batch_b = std::mem::take(&mut qb);
            for m in batch_b {
                let (rep, _) = a.handle_message(m);
                qa.extend(rep);
            }
        }
    };

    let sample_entity = |id: &str, scale: f32| WorldEntity {
        id: id.into(),
        nid: 1,
        creator: 0,
        owner: 0,
        pos: [0.0, 1.0, 0.0],
        rot: [0.0, 0.0, 0.0, 1.0],
        scale: Some(scale),
        shape: Some(WorldShape {
            kind: WorldShapeKind::Sphere,
            size: vec![0.2],
        }),
        material: None,
        body: None,
        grabbable: None,
        label: None,
        tags: None,
        model: None,
        sound: None,
    };

    let ids = ["a", "b", "c", "d"];
    for seed in 1u32..=400 {
        let mut rnd = Mulberry32(seed);
        let mut host = WorldStore::new(0, vec!["none".into(), "simple".into()]);
        let mut guest = WorldStore::new(1, vec!["none".into(), "simple".into()]);
        connect(&mut host, &mut guest);
        // Two per-sender FIFO queues matching SCTP `{ ordered: true }` on `"world"`.
        let mut q_host_to_guest: Vec<WorldMessage> = Vec::new();
        let mut q_guest_to_host: Vec<WorldMessage> = Vec::new();
        let mut connected = true;

        for _step in 0..80 {
            let op = rnd.int(100);
            if op < 5 && connected {
                host.peer_closed();
                guest.peer_closed();
                q_host_to_guest.clear();
                q_guest_to_host.clear();
                connected = false;
                continue;
            }
            if op < 10 && !connected {
                q_host_to_guest.extend(host.peer_opened());
                q_guest_to_host.extend(guest.peer_opened());
                connected = true;
                continue;
            }
            let side = rnd.int(2);
            let store = if side == 0 { &mut host } else { &mut guest };
            let id = ids[rnd.int(ids.len())];
            let msg = match op % 6 {
                0 => store.spawn_local(sample_entity(id, 1.0 + rnd.int(4) as f32)),
                1 => {
                    let mut p = WorldPatch::default();
                    if rnd.int(2) == 0 {
                        p.scale = PatchField::Set(0.5 + rnd.int(5) as f32);
                    } else {
                        p.scale = PatchField::Remove;
                    }
                    if rnd.int(2) == 0 {
                        p.grabbable = PatchField::Set(true);
                    }
                    store.update_local(id, p)
                }
                2 => store.remove_local(id),
                3 => store.clear_local(),
                4 => store.set_physics_local(WorldPhysics {
                    engine: if rnd.int(2) == 0 { "none".into() } else { "simple".into() },
                    gravity: [0.0, -(rnd.int(20) as f32), 0.0],
                    time_scale: None,
                    floor: None,
                    params: None,
                }),
                _ => store.claim_local(id),
            };
            if let Some(m) = msg {
                if connected {
                    if side == 0 {
                        q_host_to_guest.push(m);
                    } else {
                        q_guest_to_host.push(m);
                    }
                }
            }
            if connected && rnd.int(2) == 0 {
                if rnd.int(2) == 0 && !q_host_to_guest.is_empty() {
                    let m = q_host_to_guest.remove(0);
                    let (rep, _) = guest.handle_message(m);
                    q_guest_to_host.extend(rep);
                } else if !q_guest_to_host.is_empty() {
                    let m = q_guest_to_host.remove(0);
                    let (rep, _) = host.handle_message(m);
                    q_host_to_guest.extend(rep);
                }
            }
        }

        if !connected {
            connect(&mut host, &mut guest);
        }
        while !q_host_to_guest.is_empty() || !q_guest_to_host.is_empty() {
            if !q_host_to_guest.is_empty() {
                let m = q_host_to_guest.remove(0);
                let (rep, _) = guest.handle_message(m);
                q_guest_to_host.extend(rep);
            }
            if !q_guest_to_host.is_empty() {
                let m = q_guest_to_host.remove(0);
                let (rep, _) = host.handle_message(m);
                q_host_to_guest.extend(rep);
            }
        }

        let h_entities: Vec<_> = host.entities().cloned().collect();
        let g_entities: Vec<_> = guest.entities().cloned().collect();
        assert_eq!(h_entities, g_entities, "entities diverged on seed {seed}");
        assert_eq!(host.physics(), guest.physics(), "physics diverged on seed {seed}");
    }
}

#[test]
fn parse_and_serialize_world_script_and_talk_messages() {
    // Valid world_talk (including ignored extra top-level field).
    let talk_on = parse_world_message(r#"{"type":"world_talk","on":true,"extra":1}"#).unwrap();
    assert_eq!(
        talk_on,
        ParsedWorldMessage::Message(Box::new(WorldMessage::WorldTalk { on: true }))
    );
    assert_eq!(
        serialize_world_message(&WorldMessage::WorldTalk { on: false }).unwrap(),
        r#"{"type":"world_talk","on":false}"#
    );
    assert!(parse_world_message(r#"{"type":"world_talk"}"#).is_err());
    assert!(parse_world_message(r#"{"type":"world_talk","on":"yes"}"#).is_err());

    // Valid world_script_end (including ignored extra top-level field).
    let end =
        parse_world_message(r#"{"type":"world_script_end","name":"toss","load":7}"#).unwrap();
    assert_eq!(
        end,
        ParsedWorldMessage::Message(Box::new(WorldMessage::WorldScriptEnd {
            name: "toss".into(),
        }))
    );
    assert_eq!(
        serialize_world_message(&WorldMessage::WorldScriptEnd {
            name: "toss".into(),
        })
        .unwrap(),
        r#"{"type":"world_script_end","name":"toss"}"#
    );
    assert!(parse_world_message(r#"{"type":"world_script_end"}"#).is_err());
    assert!(parse_world_message(r#"{"type":"world_script_end","name":"Bad Name"}"#).is_err());

    // Valid world_script and serialization shape.
    let script_msg = WorldMessage::WorldScript {
        name: "toss".into(),
        load: 71003,
        part: 0,
        parts: 1,
        text: r#"{"script":"world.log(1)"}"#.into(),
    };
    let script_json = serialize_world_message(&script_msg).unwrap();
    assert_eq!(
        parse_world_message(&script_json).unwrap(),
        ParsedWorldMessage::Message(Box::new(script_msg))
    );
    let max_parts_raw = format!(
        r#"{{"type":"world_script","name":"toss","load":1,"part":{},"parts":{WORLD_SCRIPT_MAX_PARTS},"text":"x"}}"#,
        WORLD_SCRIPT_MAX_PARTS - 1
    );
    assert!(parse_world_message(&max_parts_raw).is_ok());

    let invalid = [
        r#"{"type":"world_script","name":"toss","load":0,"part":0,"parts":1,"text":"x"}"#.to_string(),
        r#"{"type":"world_script","name":"toss","load":1,"part":0,"parts":0,"text":"x"}"#.to_string(),
        format!(
            r#"{{"type":"world_script","name":"toss","load":1,"part":0,"parts":{},"text":"x"}}"#,
            WORLD_SCRIPT_MAX_PARTS + 1
        ),
        r#"{"type":"world_script","name":"toss","load":1,"part":2,"parts":2,"text":"x"}"#.to_string(),
        r#"{"type":"world_script","name":"Bad","load":1,"part":0,"parts":1,"text":"x"}"#.to_string(),
        r#"{"type":"world_script","name":"toss","load":1,"part":0,"parts":1,"text":123}"#.to_string(),
        // Lone surrogate rejected outside world_script.
        r#"{"type":"world_talk","on":true,"pad":"\ud83d"}"#.to_string(),
    ];
    for raw in invalid {
        assert!(parse_world_message(&raw).is_err(), "should reject: {raw}");
    }

    // Split non-BMP emoji (😀 = U+1F600 = D83D DE00) across two world_script parts.
    let extract_text = |raw: &str| -> String {
        match parse_world_message(raw).unwrap() {
            ParsedWorldMessage::Message(m) => match *m {
                WorldMessage::WorldScript { text, .. } => text,
                other => panic!("expected WorldScript, got {other:?}"),
            },
            other => panic!("expected Message, got {other:?}"),
        }
    };
    let p0 = extract_text(
        r#"{"type":"world_script","name":"emoji","load":1,"part":0,"parts":2,"text":"a\ud83d"}"#,
    );
    let p1 = extract_text(
        r#"{"type":"world_script","name":"emoji","load":1,"part":1,"parts":2,"text":"\ude00b"}"#,
    );
    assert_eq!(join_world_script_parts(&[p0, p1]).unwrap(), "a😀b");

    // Literal U+E000, valid pair, and escaped backslash `\\ud83d` all round-trip losslessly.
    let lit_pua_0 = extract_text(
        r#"{"type":"world_script","name":"pua","load":2,"part":0,"parts":3,"text":"\uE000d83d\\ud83d"}"#,
    );
    let lit_pua_1 = extract_text(
        r#"{"type":"world_script","name":"pua","load":2,"part":1,"parts":3,"text":"\uE000de00\ud83d\ude00\ud83d"}"#,
    );
    let lit_pua_2 = extract_text(
        r#"{"type":"world_script","name":"pua","load":2,"part":2,"parts":3,"text":"\ude00"}"#,
    );
    assert_eq!(
        join_world_script_parts(&[lit_pua_0, lit_pua_1, lit_pua_2]).unwrap(),
        "\u{E000}d83d\\ud83d\u{E000}de00😀😀"
    );

    // Unpaired surrogate still fails on join.
    let orphan = extract_text(
        r#"{"type":"world_script","name":"bad","load":3,"part":0,"parts":1,"text":"\ud83d"}"#,
    );
    assert!(join_world_script_parts(&[orphan]).is_err());

    // WorldStore ignores all three messages, including mid-join.
    let mut host = WorldStore::new(0, vec!["none".into()]);
    let mut guest = WorldStore::new(1, vec!["none".into()]);
    let _ = guest.peer_opened();
    for m in host.peer_opened() {
        let _ = guest.handle_message(m);
    }
    let _ = guest.handle_message(WorldMessage::WorldJoin {
        rev: 1,
        physics: vr_lobby_proto::world::default_world_physics(),
        entities: 1,
    });
    let clock_before = guest.clock();
    for m in [
        WorldMessage::WorldScript {
            name: "s".into(),
            load: 1,
            part: 0,
            parts: 1,
            text: "{}".into(),
        },
        WorldMessage::WorldScriptEnd { name: "s".into() },
        WorldMessage::WorldTalk { on: true },
    ] {
        let (out, deltas) = guest.handle_message(m);
        assert!(out.is_empty());
        assert!(deltas.is_empty());
    }
    assert_eq!(guest.clock(), clock_before);
    assert!(!guest.is_synced());
}
