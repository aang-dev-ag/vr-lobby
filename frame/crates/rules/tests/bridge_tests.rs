//! Protocol, pairing, reconnect, mock WS bridge, and speech WAV encoder tests.

use std::f32::consts::PI;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use vr_lobby_rules::{
    classify_close, encode_base64, encode_speech_wav_16k_mono_i16, is_speech_silent,
    next_backoff_ms, parse_agent_fragment, parse_agent_pairing, parse_bridge_address,
    spawn_agent_link, strip_agent_fragment, AgentLinkEvent, AgentLinkState, BridgeMessage,
    BridgeOp, CloseAction, NoticeSource, OpError, PageMessage, PlayerRequest, TranscriptResult,
    WorldNotice, WorldNoticeKind, CLIP_MAX_SEC, CLIP_RATE, CLOSE_BAD_TOKEN, CLOSE_REPLACED,
    DEFAULT_BRIDGE_URL, MAX_WAV_BYTES, RETRY_MAX_MS, RETRY_MIN_MS, WAV_HEADER_BYTES,
};

#[test]
fn all_14_ops_round_trip() {
    assert_eq!(BridgeOp::ALL.len(), 14);
    for &op in BridgeOp::ALL {
        assert_eq!(BridgeOp::parse(op.as_str()), Some(op));
        let json = serde_json::to_string(&op).unwrap();
        assert_eq!(serde_json::from_str::<BridgeOp>(&json).unwrap(), op);
    }
    assert_eq!(BridgeOp::parse("unknown"), None);
}

#[test]
fn bridge_and_page_message_wire_shapes() {
    let agents = BridgeMessage::from_json_str(r#"{"event":"agents","count":2}"#).unwrap();
    assert_eq!(agents, BridgeMessage::Agents { count: 2 });

    let tr = BridgeMessage::from_json_str(r#"{"event":"transcript","text":"make a ball"}"#).unwrap();
    assert_eq!(
        tr,
        BridgeMessage::Transcript(TranscriptResult::Text {
            text: "make a ball".into()
        })
    );

    let tr_err = BridgeMessage::from_json_str(
        r#"{"event":"transcript","error":{"code":"stt_empty","message":"nothing heard"}}"#,
    )
    .unwrap();
    assert_eq!(
        tr_err,
        BridgeMessage::Transcript(TranscriptResult::Error {
            error: OpError {
                code: "stt_empty".into(),
                message: "nothing heard".into(),
            }
        })
    );

    let req = BridgeMessage::from_json_str(r#"{"id":7,"op":"rules_load","args":{"name":"hi"}}"#).unwrap();
    assert_eq!(req.parsed_op(), Some(BridgeOp::RulesLoad));

    let ok_json: Value = serde_json::from_str(
        &(PageMessage::OpOk {
            id: 7,
            result: json!({"removed": 3}),
        })
        .to_json_string()
        .unwrap(),
    )
    .unwrap();
    assert_eq!(ok_json, json!({"id": 7, "ok": true, "result": {"removed": 3}}));

    let err_json: Value = serde_json::from_str(
        &(PageMessage::OpErr {
            id: 8,
            error: OpError::unknown_op("nope"),
        })
        .to_json_string()
        .unwrap(),
    )
    .unwrap();
    assert_eq!(err_json["ok"], false);
    assert_eq!(err_json["error"]["code"], "unknown_op");

    let notice_json: Value = serde_json::from_str(
        &(PageMessage::World {
            change: WorldNotice {
                source: NoticeSource::Local,
                kind: WorldNoticeKind::Remove { id: "ball".into() },
            },
        })
        .to_json_string()
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        notice_json,
        json!({"event": "world", "change": {"source": "local", "kind": "remove", "id": "ball"}})
    );
}

#[test]
fn pairing_parser_loopback_and_tailnet_opt_in() {
    let tok = "aB0_-123456789012345678901234567";
    assert_eq!(tok.len(), 32);

    // Loopback allowed by default.
    let p = parse_bridge_address(&format!("ws://127.0.0.1:47810/page?token={tok}"), false).unwrap();
    assert_eq!(p.url, "ws://127.0.0.1:47810/page");
    assert_eq!(p.token, tok);
    assert!(parse_bridge_address(&format!("ws://localhost:47810/page?token={tok}"), false).is_some());
    assert!(parse_bridge_address(&format!("ws://[::1]:47810/page?token={tok}"), false).is_some());

    // Non-loopback and wss rejected unless opt-in tailnet is enabled.
    assert!(parse_bridge_address(&format!("ws://100.80.1.2:47810/page?token={tok}"), false).is_none());
    assert!(parse_bridge_address(&format!("ws://frame.tail1234.ts.net:47810/page?token={tok}"), false).is_none());
    assert!(parse_bridge_address(&format!("wss://frame.tail1234.ts.net:47810/page?token={tok}"), false).is_none());

    // Explicit opt-in tailnet accepts Tailscale IPv4/IPv6/MagicDNS, still rejects public internet.
    assert!(parse_bridge_address(&format!("ws://100.80.1.2:47810/page?token={tok}"), true).is_some());
    assert!(parse_bridge_address(&format!("ws://[fd7a:115c:a1e0::1]:47810/page?token={tok}"), true).is_some());
    assert!(parse_bridge_address(&format!("ws://frame.tail1234.ts.net:47810/page?token={tok}"), true).is_some());
    assert!(parse_bridge_address(&format!("wss://frame.tail1234.ts.net/page?token={tok}"), true).is_some());
    assert!(parse_bridge_address(&format!("ws://evil.example.com:47810/page?token={tok}"), true).is_none());
    assert!(parse_bridge_address(&format!("ws://100.63.0.1:47810/page?token={tok}"), true).is_none());
    assert!(parse_bridge_address("ws://127.0.0.1:47810/page", true).is_none());
    assert!(parse_bridge_address("ws://user:pass@127.0.0.1:47810/page?token=abc", true).is_none());

    // Fragment & full link & bare token.
    let hash = format!("#invite=xyz&agent=ws%3A%2F%2F127.0.0.1%3A47810%2Fpage%3Ftoken%3D{tok}");
    let fp = parse_agent_fragment(&hash, false).unwrap();
    assert_eq!(fp.url, DEFAULT_BRIDGE_URL);
    assert_eq!(fp.token, tok);
    assert_eq!(strip_agent_fragment(&hash), "#invite=xyz");
    assert_eq!(strip_agent_fragment("#agent=foo"), "");

    let full = format!("https://example.github.io/vr-lobby/{hash}");
    assert_eq!(parse_agent_pairing(&full, false).unwrap().token, tok);
    assert_eq!(parse_agent_pairing(tok, false).unwrap().url, DEFAULT_BRIDGE_URL);
}

#[test]
fn reconnect_backoff_and_close_classification() {
    assert_eq!(next_backoff_ms(RETRY_MIN_MS), 2000);
    assert_eq!(next_backoff_ms(2000), 4000);
    assert_eq!(next_backoff_ms(16_000), RETRY_MAX_MS);
    assert_eq!(next_backoff_ms(RETRY_MAX_MS), RETRY_MAX_MS);

    assert_eq!(
        classify_close(Some(CLOSE_BAD_TOKEN), true),
        CloseAction::Stop(AgentLinkState::Unauthorized)
    );
    assert_eq!(
        classify_close(Some(CLOSE_REPLACED), true),
        CloseAction::Stop(AgentLinkState::Off)
    );
    assert_eq!(
        classify_close(Some(1006), true),
        CloseAction::Retry(AgentLinkState::Connecting)
    );
    assert_eq!(
        classify_close(None, false),
        CloseAction::Retry(AgentLinkState::Unreachable)
    );
}

#[tokio::test]
async fn ws_client_connects_exchanges_ops_and_handles_close_codes() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let url = format!("ws://{addr}/page");

    let server = tokio::spawn(async move {
        // Conn 1: normal handshake, agents, queued request, op -> reply, transcript, then 4401.
        let (tcp, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
        ws.send(Message::Text(r#"{"event":"agents","count":1}"#.into()))
            .await
            .unwrap();
        let req_frame = ws.next().await.unwrap().unwrap();
        let req_val: Value = serde_json::from_str(req_frame.to_text().unwrap()).unwrap();
        assert_eq!(req_val["event"], "request");
        assert_eq!(req_val["request"]["text"], "hello agent");

        ws.send(Message::Text(
            r#"{"id":42,"op":"say","args":{"text":"hi"}}"#.into(),
        ))
        .await
        .unwrap();
        let reply_frame = ws.next().await.unwrap().unwrap();
        let reply_val: Value = serde_json::from_str(reply_frame.to_text().unwrap()).unwrap();
        assert_eq!(reply_val, json!({"id": 42, "ok": true, "result": {}}));

        ws.send(Message::Text(
            r#"{"event":"transcript","text":"spawn a red ball"}"#.into(),
        ))
        .await
        .unwrap();
        ws.send(Message::Close(Some(CloseFrame {
            code: CloseCode::from(CLOSE_BAD_TOKEN),
            reason: "bad token".into(),
        })))
        .await
        .unwrap();

        // Conn 2: verify 4409 stops with Off.
        let (tcp2, _) = listener.accept().await.unwrap();
        let mut ws2 = tokio_tungstenite::accept_async(tcp2).await.unwrap();
        ws2.send(Message::Text(r#"{"event":"agents","count":0}"#.into()))
            .await
            .unwrap();
        ws2.send(Message::Close(Some(CloseFrame {
            code: CloseCode::from(CLOSE_REPLACED),
            reason: "replaced".into(),
        })))
        .await
        .unwrap();
    });

    let (client, mut events) = spawn_agent_link();
    // Connect first (`wanted = true`), then queue a request while connecting (matches `agentLink.ts`).
    client.connect(&url, "tok123");
    assert!(client.send_request(PlayerRequest {
        text: "hello agent".into(),
        peer_id: 0,
        at_ms: 123,
        pointing_at: None,
        head: None,
        spoken: None,
    }));

    let mut saw_connected = false;
    let mut saw_transcript = false;
    let mut saw_unauth = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline && !saw_unauth {
        let ev = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        match ev {
            AgentLinkEvent::Status {
                state: AgentLinkState::Connected,
                agents: 1,
            } => saw_connected = true,
            AgentLinkEvent::OpRequest { conn_id, id: 42, op, .. } => {
                assert_eq!(op, "say");
                client.send_reply(
                    conn_id,
                    PageMessage::OpOk {
                        id: 42,
                        result: json!({}),
                    },
                );
            }
            AgentLinkEvent::Transcript(TranscriptResult::Text { text }) => {
                assert_eq!(text, "spawn a red ball");
                saw_transcript = true;
            }
            AgentLinkEvent::Status {
                state: AgentLinkState::Unauthorized,
                agents: 0,
            } => saw_unauth = true,
            _ => {}
        }
    }
    assert!(saw_connected && saw_transcript && saw_unauth);

    // Connect again to confirm 4409 -> Off.
    client.connect(&url, "tok456");
    let mut saw_off = false;
    while tokio::time::Instant::now() < deadline && !saw_off {
        let ev = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        if let AgentLinkEvent::Status {
            state: AgentLinkState::Off,
            agents: 0,
        } = ev
        {
            saw_off = true;
        }
    }
    assert!(saw_off);
    client.shutdown();
    server.await.unwrap();
}

#[test]
fn speech_wav_encoder_matches_bridge_header_and_resamples() {
    // 1 s 440 Hz sine wave at 48 kHz -> 16 kHz mono 16-bit PCM WAV.
    let src_rate = 48_000u32;
    let samples: Vec<f32> = (0..src_rate)
        .map(|i| 0.5 * (2.0 * PI * 440.0 * i as f32 / src_rate as f32).sin())
        .collect();
    assert!(!is_speech_silent(&samples, src_rate));
    assert!(is_speech_silent(&vec![0.0; 16_000], CLIP_RATE));

    let wav = encode_speech_wav_16k_mono_i16(&samples, src_rate).unwrap();
    let data_len = wav.len() - WAV_HEADER_BYTES;
    assert!(data_len > 0 && data_len % 2 == 0);
    assert!(wav.len() <= MAX_WAV_BYTES);
    // Exact header checks from `tools/lobby-bridge/src/transcribe.js`.
    assert_eq!(&wav[0..4], b"RIFF");
    assert_eq!(u32::from_le_bytes(wav[4..8].try_into().unwrap()) as usize, wav.len() - 8);
    assert_eq!(&wav[8..16], b"WAVEfmt ");
    assert_eq!(u32::from_le_bytes(wav[16..20].try_into().unwrap()), 16);
    assert_eq!(u16::from_le_bytes(wav[20..22].try_into().unwrap()), 1); // PCM
    assert_eq!(u16::from_le_bytes(wav[22..24].try_into().unwrap()), 1); // mono
    assert_eq!(u32::from_le_bytes(wav[24..28].try_into().unwrap()), CLIP_RATE);
    assert_eq!(u32::from_le_bytes(wav[28..32].try_into().unwrap()), CLIP_RATE * 2);
    assert_eq!(u16::from_le_bytes(wav[32..34].try_into().unwrap()), 2);
    assert_eq!(u16::from_le_bytes(wav[34..36].try_into().unwrap()), 16);
    assert_eq!(&wav[36..40], b"data");
    assert_eq!(u32::from_le_bytes(wav[40..44].try_into().unwrap()) as usize, data_len);

    // Output length should be very close to 1 s at 16 kHz (~32_000 bytes PCM).
    let out_samples = data_len / 2;
    assert!((15_900..=16_100).contains(&out_samples), "out_samples={out_samples}");

    // Clamping & NaN handling at native 16 kHz.
    let direct = encode_speech_wav_16k_mono_i16(&[2.0, -2.0, f32::NAN, 0.0], CLIP_RATE).unwrap();
    assert_eq!(direct.len(), WAV_HEADER_BYTES + 8);
    assert_eq!(i16::from_le_bytes(direct[44..46].try_into().unwrap()), 32_767);
    assert_eq!(i16::from_le_bytes(direct[46..48].try_into().unwrap()), -32_767);
    assert_eq!(i16::from_le_bytes(direct[48..50].try_into().unwrap()), 0);
    assert_eq!(i16::from_le_bytes(direct[50..52].try_into().unwrap()), 0);

    // Reject empty and > 30 s.
    assert!(encode_speech_wav_16k_mono_i16(&[], CLIP_RATE).is_err());
    let too_long = vec![0.0_f32; (CLIP_RATE as usize) * CLIP_MAX_SEC + 1];
    assert!(encode_speech_wav_16k_mono_i16(&too_long, CLIP_RATE).is_err());

    // Base64 smoke check (RFC 4648 vectors).
    assert_eq!(encode_base64(b""), "");
    assert_eq!(encode_base64(b"f"), "Zg==");
    assert_eq!(encode_base64(b"fo"), "Zm8=");
    assert_eq!(encode_base64(b"foo"), "Zm9v");
    assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
}
