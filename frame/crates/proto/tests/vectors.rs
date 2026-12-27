use serde::Deserialize;
use vr_lobby_proto::arkit52::ARKIT52_COUNT;
use vr_lobby_proto::ipc::{
    decode_daemon_to_xr, decode_xr_to_daemon, encode_daemon_to_xr, encode_xr_to_daemon,
    DaemonToXr, HrtfPosePayload, LocalFacePayload, SessionStatusPayload, XrToDaemon,
};
use vr_lobby_proto::packets::{
    decode_avatar_packet, decode_smallest_three, encode_avatar_packet, encode_framed_message,
    encode_smallest_three, is_newer_seq, AvatarPacket, ControlMessage, FrameDecoder, IceTag,
    LobbyLayout, Platform, RtcSignal, SdpTag, SdpType, SignalingMessage, WireHand, WireHands,
    HAND_JOINTS_BYTES,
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
}
