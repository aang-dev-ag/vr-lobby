//! Protocol, pairing, reconnect, mock bridge and speech tests.

use std::f32::consts::PI;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;
use vr_lobby_rules::{
    classify_close, encode_base64, is_speech_silent, listen_url, next_backoff_ms, page_url,
    parse_agent_fragment, parse_agent_pairing, parse_bridge_address, spawn_agent_link,
    speech_pcm16_16k, strip_agent_fragment, AgentLinkEvent, AgentLinkState, BridgeMessage,
    BridgeOp, CloseAction, NoticeSource, OpError, PageMessage, PlayerRequest, RequestSource,
    TranscriptResult, WorldNotice, WorldNoticeKind, CLIP_RATE, CLOSE_BAD_TOKEN, CLOSE_REPLACED,
    DEFAULT_BRIDGE_URL, RETRY_MAX_MS, RETRY_MIN_MS,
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
    let agents = BridgeMessage::from_json_str(r#"{"type":"acp.agents","count":2,"agents":[]}"#).unwrap();
    assert_eq!(agents, BridgeMessage::Agents { count: 2 });
    let other = BridgeMessage::from_json_str(r#"{"type":"sys.welcome","protocol_version":2}"#);
    assert_eq!(other, None);

    let req = BridgeMessage::from_json_str(
        r#"{"type":"sys.op","id":7,"op":"rules_load","args":{"name":"hi"}}"#,
    )
    .unwrap();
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
    assert_eq!(
        ok_json,
        json!({"type": "sys.result", "id": 7, "ok": true, "result": {"removed": 3}})
    );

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
        json!({"type": "world.notice", "change": {"source": "local", "kind": "remove", "id": "ball"}})
    );
}

#[test]
fn what_the_client_sends_is_what_the_bridge_reads() {
    use vr_lobby_bridge_proto::v2_page::PageMessage as Wire;
    let sent = [
        PageMessage::OpOk {
            id: 1,
            result: json!({}),
        },
        PageMessage::OpErr {
            id: 2,
            error: OpError::new("invalid", "no"),
        },
        PageMessage::Request {
            request: PlayerRequest {
                text: "a ball".into(),
                peer_id: 1,
                at_ms: 5,
                pointing_at: Some("box".into()),
                head: None,
                source: Some(RequestSource::Voice),
            },
        },
        PageMessage::World {
            change: WorldNotice {
                source: NoticeSource::Friend,
                kind: WorldNoticeKind::Reset,
            },
        },
    ];
    for message in sent {
        let text = message.to_json_string().unwrap();
        serde_json::from_str::<Wire>(&text).unwrap_or_else(|e| panic!("{text}: {e}"));
    }
}

#[test]
fn pairing_parser_loopback_and_tailnet_opt_in() {
    let tok = "aB0_-123456789012345678901234567";
    assert_eq!(tok.len(), 32);

    // Loopback allowed by default.
    let p = parse_bridge_address(&format!("ws://127.0.0.1:47810/v2/page?token={tok}"), false).unwrap();
    assert_eq!(p.url, "ws://127.0.0.1:47810/v2/page");
    // An address without a path is the bridge's page socket; the older bridge's path is not.
    let bare = parse_bridge_address(&format!("ws://127.0.0.1:47810?token={tok}"), false).unwrap();
    assert_eq!(bare.url, DEFAULT_BRIDGE_URL);
    assert!(parse_bridge_address(&format!("ws://127.0.0.1:47810/page?token={tok}"), false).is_none());
    assert_eq!(page_url("ws://127.0.0.1:47810/?token=x"), DEFAULT_BRIDGE_URL);
    assert_eq!(page_url(""), DEFAULT_BRIDGE_URL);
    assert_eq!(listen_url(DEFAULT_BRIDGE_URL), "ws://127.0.0.1:47810/v1/listen");
    assert_eq!(p.token, tok);
    assert!(parse_bridge_address(&format!("ws://localhost:47810/v2/page?token={tok}"), false).is_some());
    assert!(parse_bridge_address(&format!("ws://[::1]:47810/v2/page?token={tok}"), false).is_some());

    // Non-loopback and wss rejected unless opt-in tailnet is enabled.
    assert!(parse_bridge_address(&format!("ws://100.80.1.2:47810/v2/page?token={tok}"), false).is_none());
    assert!(parse_bridge_address(&format!("ws://frame.tail1234.ts.net:47810/v2/page?token={tok}"), false).is_none());
    assert!(parse_bridge_address(&format!("wss://frame.tail1234.ts.net:47810/v2/page?token={tok}"), false).is_none());

    // Explicit opt-in tailnet accepts Tailscale IPv4/IPv6/MagicDNS, still rejects public internet.
    assert!(parse_bridge_address(&format!("ws://100.80.1.2:47810/v2/page?token={tok}"), true).is_some());
    assert!(parse_bridge_address(&format!("ws://[fd7a:115c:a1e0::1]:47810/v2/page?token={tok}"), true).is_some());
    assert!(parse_bridge_address(&format!("ws://frame.tail1234.ts.net:47810/v2/page?token={tok}"), true).is_some());
    assert!(parse_bridge_address(&format!("wss://frame.tail1234.ts.net/v2/page?token={tok}"), true).is_some());
    assert!(parse_bridge_address(&format!("ws://evil.example.com:47810/v2/page?token={tok}"), true).is_none());
    assert!(parse_bridge_address(&format!("ws://100.63.0.1:47810/v2/page?token={tok}"), true).is_none());
    assert!(parse_bridge_address("ws://127.0.0.1:47810/v2/page", true).is_none());
    assert!(parse_bridge_address("ws://user:pass@127.0.0.1:47810/v2/page?token=abc", true).is_none());

    // Fragment & full link & bare token.
    let hash = format!("#invite=xyz&agent=ws%3A%2F%2F127.0.0.1%3A47810%2Fv2%2Fpage%3Ftoken%3D{tok}");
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

/// Takes a connection the way the bridge does: it names the `token` subprotocol.
async fn accept(listener: &TcpListener) -> (WebSocketStream<TcpStream>, String, String) {
    let (tcp, _) = listener.accept().await.unwrap();
    let mut seen = (String::new(), String::new());
    #[allow(clippy::result_large_err)]
    let callback = |request: &Request, mut response: Response| {
        seen.0 = request.uri().to_string();
        seen.1 = request
            .headers()
            .get("Sec-WebSocket-Protocol")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_string();
        response
            .headers_mut()
            .insert("Sec-WebSocket-Protocol", HeaderValue::from_static("token"));
        Ok(response)
    };
    let socket = tokio_tungstenite::accept_hdr_async(tcp, callback)
        .await
        .unwrap();
    (socket, seen.0, seen.1)
}

async fn text(socket: &mut WebSocketStream<TcpStream>) -> Value {
    let frame = socket.next().await.unwrap().unwrap();
    serde_json::from_str(frame.to_text().unwrap()).unwrap()
}

async fn send(socket: &mut WebSocketStream<TcpStream>, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

async fn end(socket: &mut WebSocketStream<TcpStream>, code: u16) {
    socket
        .send(Message::Close(Some(CloseFrame {
            code: CloseCode::from(code),
            reason: "bye".into(),
        })))
        .await
        .unwrap();
}

#[tokio::test]
async fn ws_client_connects_exchanges_ops_and_handles_close_codes() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let url = format!("ws://{addr}/v2/page");

    let server = tokio::spawn(async move {
        // Conn 1: hello, agents, queued request, op -> reply, then 4401.
        let (mut ws, path, protocols) = accept(&listener).await;
        // The token is not in the address.
        assert_eq!((path.as_str(), protocols.as_str()), ("/v2/page", "token, tok123"));
        let hello = text(&mut ws).await;
        assert_eq!(hello["type"], "sys.hello");
        assert_eq!(hello["protocol_version"], 2);
        assert_eq!(hello["client_kind"], "frame");
        send(&mut ws, json!({"type": "acp.agents", "count": 1, "agents": []})).await;
        let request = text(&mut ws).await;
        assert_eq!(request["type"], "acp.request");
        assert_eq!(request["request"]["text"], "hello agent");
        send(
            &mut ws,
            json!({"type": "sys.op", "id": 42, "op": "room_caption", "args": {"text": "hi"}}),
        )
        .await;
        assert_eq!(
            text(&mut ws).await,
            json!({"type": "sys.result", "id": 42, "ok": true, "result": {}})
        );
        end(&mut ws, CLOSE_BAD_TOKEN).await;

        // Conn 2: 4409 stops with Off.
        let (mut ws2, _, _) = accept(&listener).await;
        text(&mut ws2).await;
        send(&mut ws2, json!({"type": "acp.agents", "count": 0, "agents": []})).await;
        end(&mut ws2, CLOSE_REPLACED).await;
    });

    let (client, mut events) = spawn_agent_link();
    // Connect first, then queue a request while connecting (matches `agentLink.ts`).
    client.connect(&url, "tok123");
    assert!(client.send_request(PlayerRequest {
        text: "hello agent".into(),
        peer_id: 0,
        at_ms: 123,
        pointing_at: None,
        head: None,
        source: None,
    }));

    let mut saw_connected = false;
    let mut saw_unauth = false;
    while !saw_unauth {
        let ev = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap();
        match ev {
            AgentLinkEvent::Status {
                state: AgentLinkState::Connected,
                agents: 1,
            } => saw_connected = true,
            AgentLinkEvent::OpRequest { conn_id, id: 42, op, .. } => {
                assert_eq!(op, "room_caption");
                client.send_reply(
                    conn_id,
                    PageMessage::OpOk {
                        id: 42,
                        result: json!({}),
                    },
                );
            }
            AgentLinkEvent::Status {
                state: AgentLinkState::Unauthorized,
                agents: 0,
            } => saw_unauth = true,
            _ => {}
        }
    }
    assert!(saw_connected);

    // Connect again to confirm 4409 -> Off.
    client.connect(&url, "tok456");
    loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap();
        if let AgentLinkEvent::Status {
            state: AgentLinkState::Off,
            agents: 0,
        } = ev
        {
            break;
        }
    }
    client.shutdown();
    server.await.unwrap();
}

/// What the stand-in listen socket was sent: the bytes of sound, up to `Finalize`.
async fn recording(socket: &mut WebSocketStream<TcpStream>) -> usize {
    let mut bytes = 0;
    loop {
        match socket.next().await.unwrap().unwrap() {
            Message::Binary(piece) => bytes += piece.len(),
            Message::Text(frame) => {
                assert_eq!(frame.as_str(), r#"{"type":"Finalize"}"#);
                return bytes;
            }
            _ => {}
        }
    }
}

#[tokio::test]
async fn speech_is_written_down_and_sent_as_a_spoken_request() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut page, _, _) = accept(&listener).await;
        text(&mut page).await;
        send(&mut page, json!({"type": "acp.agents", "count": 1, "agents": []})).await;

        // The first try fails: the whole recording is sent again.
        for fail in [true, false] {
            let (mut listen, path, protocols) = accept(&listener).await;
            assert_eq!((path.as_str(), protocols.as_str()), ("/v1/listen", "token, tok"));
            // Longer than the 30 s the older bridge stopped at.
            assert_eq!(recording(&mut listen).await, 40 * 16_000 * 2);
            if fail {
                send(&mut listen, json!({"type": "Error", "code": "stt_failed", "message": "busy"})).await;
                continue;
            }
            for (text, from_finalize) in [("a red", false), ("ball", true)] {
                send(
                    &mut listen,
                    json!({"type": "Results", "is_final": true, "from_finalize": from_finalize,
                           "channel": {"alternatives": [{"transcript": text}]}}),
                )
                .await;
            }
        }

        let request = text(&mut page).await;
        assert_eq!(request["type"], "acp.request");
        assert_eq!(request["request"]["text"], "a red ball");
        assert_eq!(request["request"]["source"], "voice");
        assert_eq!(request["request"]["pointing_at"], "box");
    });

    let (client, mut events) = spawn_agent_link();
    client.connect(format!("ws://{addr}/v2/page"), "tok");
    let next = |events: &mut tokio::sync::mpsc::Receiver<AgentLinkEvent>| {
        let event = events.try_recv();
        event.ok()
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut sent = false;
    let mut heard = None;
    while heard.is_none() {
        assert!(tokio::time::Instant::now() < deadline, "no transcript");
        match next(&mut events) {
            Some(AgentLinkEvent::Status {
                state: AgentLinkState::Connected,
                ..
            }) if !sent => {
                sent = true;
                let pcm = vec![1000i16; 40 * 16_000];
                assert!(client.send_speech(pcm, 0, 1, Some("box".into()), None));
            }
            Some(AgentLinkEvent::Transcript(result)) => heard = Some(result),
            _ => tokio::time::sleep(Duration::from_millis(5)).await,
        }
    }
    assert_eq!(
        heard,
        Some(TranscriptResult::Text {
            text: "a red ball".into()
        })
    );
    assert!(!client.send_speech(Vec::new(), 0, 1, None, None));
    server.await.unwrap();
    client.shutdown();
}

#[test]
fn speech_is_resampled_to_what_the_listen_socket_takes() {
    // 1 s 440 Hz sine wave at 48 kHz.
    let src_rate = 48_000u32;
    let samples: Vec<f32> = (0..src_rate)
        .map(|i| 0.5 * (2.0 * PI * 440.0 * i as f32 / src_rate as f32).sin())
        .collect();
    assert!(!is_speech_silent(&samples, src_rate));
    assert!(is_speech_silent(&vec![0.0; 16_000], CLIP_RATE));
    let pcm = speech_pcm16_16k(&samples, src_rate).unwrap();
    assert!((15_900..=16_100).contains(&pcm.len()), "samples={}", pcm.len());

    // Clamping & NaN handling at native 16 kHz.
    let direct = speech_pcm16_16k(&[2.0, -2.0, f32::NAN, 0.0], CLIP_RATE).unwrap();
    assert_eq!(direct, [32_767, -32_767, 0, 0]);

    // Only an empty one is refused: there is no length limit.
    assert!(speech_pcm16_16k(&[], CLIP_RATE).is_err());
    let long = vec![0.0_f32; CLIP_RATE as usize * 120];
    assert_eq!(speech_pcm16_16k(&long, CLIP_RATE).unwrap().len(), long.len());

    // Base64 smoke check (RFC 4648 vectors).
    assert_eq!(encode_base64(b""), "");
    assert_eq!(encode_base64(b"f"), "Zg==");
    assert_eq!(encode_base64(b"fo"), "Zm8=");
    assert_eq!(encode_base64(b"foo"), "Zm9v");
    assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
}
