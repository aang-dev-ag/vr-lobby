//! `/v1/listen` and `/v1/audio/transcriptions` against a stand-in for each kind of backend.

mod common;

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::{Multipart, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::post;
use common::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use vr_lobby_bridge::config::SttSection;
use vr_lobby_bridge::http::Node;
use vr_lobby_bridge::paths::Paths;
use vr_lobby_bridge::secrets::OsKeyStore;
use vr_lobby_bridge::stt::audio::{BYTES_PER_SECOND, wav};
use vr_lobby_bridge::stt::{SttRouter, Timing};

const SECOND: usize = BYTES_PER_SECOND;

fn tone(bytes: usize) -> Vec<u8> {
    (0..bytes / 2)
        .flat_map(|i| (if i % 40 < 20 { 6000i16 } else { -6000 }).to_le_bytes())
        .collect()
}

fn quick() -> Timing {
    Timing {
        partial_interval: Duration::from_millis(40),
        backoff: Duration::from_millis(20),
        attempt: Duration::from_secs(10),
        retry: Duration::from_secs(1),
        flush: Duration::from_millis(200),
    }
}

async fn node(section: &str) -> Node {
    let dir = tempfile::tempdir().unwrap();
    let section: SttSection = toml::from_str(section).unwrap();
    let router =
        SttRouter::with_timing(&section, &Paths::new(dir.path()), &OsKeyStore, quick()).unwrap();
    start_with(Some(router)).await
}

/// A client of `/v1/listen`, as the lobby page is one.
struct Listener(Socket);

impl Listener {
    async fn connect(node: &Node, token: &str) -> Self {
        let url = format!("ws://127.0.0.1:{}/v1/listen", node.addr.port());
        let mut request = url.into_client_request().unwrap();
        let headers = request.headers_mut();
        headers.insert("origin", ORIGIN.parse().unwrap());
        headers.insert(
            "sec-websocket-protocol",
            format!("token, {token}").parse().unwrap(),
        );
        let (socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
        assert_eq!(response.headers()["sec-websocket-protocol"], "token");
        Self(socket)
    }

    async fn audio(&mut self, pcm: &[u8]) {
        for piece in pcm.chunks(SECOND / 10) {
            self.0.send(Message::binary(piece.to_vec())).await.unwrap();
        }
    }

    async fn say(&mut self, kind: &str) {
        let body = json!({ "type": kind }).to_string();
        self.0.send(Message::text(body)).await.unwrap();
    }

    async fn next(&mut self) -> Value {
        loop {
            let message = tokio::time::timeout(Duration::from_secs(15), self.0.next())
                .await
                .expect("an event")
                .expect("open")
                .unwrap();
            if let Message::Text(body) = message {
                return serde_json::from_str(&body).unwrap();
            }
        }
    }

    /// Everything up to the result of `Finalize`: the events, and the final text joined.
    async fn until_finalized(&mut self) -> (Vec<Value>, String) {
        let mut events = Vec::new();
        let mut finals = Vec::new();
        loop {
            let event = self.next().await;
            assert_eq!(event["type"], "Results", "{event}");
            if event["is_final"] == true {
                let text = transcript(&event);
                if !text.is_empty() {
                    finals.push(text);
                }
            }
            let last = event["from_finalize"] == true;
            events.push(event);
            if last {
                return (events, finals.join(" "));
            }
        }
    }
}

fn transcript(event: &Value) -> String {
    event["channel"]["alternatives"][0]["transcript"]
        .as_str()
        .unwrap()
        .to_owned()
}

// --- openai-batch ---

#[derive(Default)]
struct Batch {
    /// Seconds of sound in each upload.
    uploads: Mutex<Vec<usize>>,
    /// Statuses to answer the next uploads with, instead of text.
    refuse: Mutex<Vec<u16>>,
    busy: std::sync::atomic::AtomicBool,
}

async fn transcriptions(
    State(batch): State<Arc<Batch>>,
    headers: HeaderMap,
    mut form: Multipart,
) -> impl IntoResponse {
    assert!(headers.get("origin").is_none());
    let mut seconds = 0;
    while let Some(field) = form.next_field().await.unwrap() {
        if field.name() == Some("file") {
            seconds = (field.bytes().await.unwrap().len() - 44).div_ceil(SECOND);
        }
    }
    batch.uploads.lock().unwrap().push(seconds);
    // One at a time, as FluidVoice insists.
    assert!(
        !batch.busy.swap(true, Ordering::SeqCst),
        "two requests at once"
    );
    tokio::time::sleep(Duration::from_millis(60)).await;
    batch.busy.store(false, Ordering::SeqCst);
    if let Some(status) = batch.refuse.lock().unwrap().pop() {
        let status = StatusCode::from_u16(status).unwrap();
        return (
            status,
            "Wait for the active local API transcription to finish.",
        )
            .into_response();
    }
    axum::Json(json!({ "text": format!("{seconds} seconds") })).into_response()
}

async fn batch_server() -> (Arc<Batch>, String) {
    let batch = Arc::new(Batch::default());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "http://{}/v1/audio/transcriptions",
        listener.local_addr().unwrap()
    );
    let app = Router::new()
        .route(
            "/v1/audio/transcriptions",
            post(transcriptions).layer(axum::extract::DefaultBodyLimit::disable()),
        )
        .with_state(batch.clone());
    tokio::spawn(async move { axum::serve(listener, app).await });
    (batch, url)
}

fn batch_section(url: &str, more: &str) -> String {
    format!("protocol = \"openai-batch\"\nurl = \"{url}\"\n{more}")
}

#[tokio::test]
async fn a_long_recording_shows_partials_and_loses_nothing() {
    let (batch, url) = batch_server().await;
    let node = node(&batch_section(&url, "")).await;
    let mut client = Listener::connect(&node, TOKEN).await;
    client.audio(&tone(2 * SECOND)).await;
    let partial = client.next().await;
    assert_eq!(partial["is_final"], false);
    assert_eq!(transcript(&partial), "2 seconds");
    // Far past the half minute there once was, with the server busy at the end.
    client.audio(&tone(88 * SECOND)).await;
    batch.refuse.lock().unwrap().extend([400, 400]);
    client.say("Finalize").await;
    let (_, text) = client.until_finalized().await;
    assert_eq!(text, "90 seconds");
    assert_eq!(batch.uploads.lock().unwrap().last(), Some(&90));
    node.shutdown().await;
}

#[tokio::test]
async fn a_recording_longer_than_a_part_is_written_down_in_parts() {
    let (batch, url) = batch_server().await;
    let node = node(&batch_section(&url, "partials = false")).await;
    let mut client = Listener::connect(&node, TOKEN).await;
    client.audio(&tone(660 * SECOND)).await;
    client.say("Finalize").await;
    let (events, text) = client.until_finalized().await;
    assert_eq!(text, "600 seconds 60 seconds");
    assert_eq!(events[1]["start"], 600.0);
    assert_eq!(*batch.uploads.lock().unwrap(), [600, 60]);
    node.shutdown().await;
}

#[tokio::test]
async fn a_recording_that_failed_is_kept_for_another_finalize() {
    let (batch, url) = batch_server().await;
    let node = node(&batch_section(&url, "partials = false")).await;
    let mut client = Listener::connect(&node, TOKEN).await;
    // Refused for good: no second try by itself.
    batch.refuse.lock().unwrap().push(401);
    client.audio(&tone(3 * SECOND)).await;
    client.say("Finalize").await;
    let failed = client.next().await;
    assert_eq!(failed["type"], "Error");
    assert_eq!(failed["code"], "stt_failed");
    assert!(!failed["message"].as_str().unwrap().contains("401"));
    client.say("Finalize").await;
    assert_eq!(client.until_finalized().await.1, "3 seconds");
    assert_eq!(*batch.uploads.lock().unwrap(), [3, 3]);
    node.shutdown().await;
}

#[tokio::test]
async fn finalize_with_nothing_said_and_close_stream() {
    let (batch, url) = batch_server().await;
    let node = node(&batch_section(&url, "partials = false")).await;
    let mut client = Listener::connect(&node, TOKEN).await;
    client.say("KeepAlive").await;
    client.say("Finalize").await;
    assert_eq!(client.until_finalized().await.1, "");
    // Less than a quarter of a second is not worth asking about.
    client.audio(&tone(SECOND / 8)).await;
    client.say("Finalize").await;
    assert_eq!(client.until_finalized().await.1, "");
    assert!(batch.uploads.lock().unwrap().is_empty());
    client.audio(&tone(SECOND)).await;
    client.say("CloseStream").await;
    assert_eq!(transcript(&client.next().await), "1 seconds");
    let closed = client.0.next().await.unwrap().unwrap();
    assert!(matches!(closed, Message::Close(Some(frame)) if u16::from(frame.code) == 1000));
    node.shutdown().await;
}

#[tokio::test]
async fn an_upload_is_written_down() {
    let (_, url) = batch_server().await;
    let node = node(&batch_section(&url, "")).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let send = |token: &'static str, file: Vec<u8>| {
        let part = reqwest::multipart::Part::bytes(file).file_name("a.wav");
        client
            .post(format!(
                "http://127.0.0.1:{}/v1/audio/transcriptions",
                node.addr.port()
            ))
            .bearer_auth(token)
            .multipart(reqwest::multipart::Form::new().part("file", part))
            .send()
    };
    let answer = send(TOKEN, wav(&tone(45 * SECOND))).await.unwrap();
    assert_eq!(answer.status(), 200);
    assert_eq!(
        answer.text().await.unwrap(),
        json!({ "text": "45 seconds" }).to_string()
    );
    let not_wav = send(TOKEN, b"nonsense".to_vec()).await.unwrap();
    assert_eq!(not_wav.status(), 400);
    let no_token = send("wrong", wav(&tone(SECOND))).await.unwrap();
    assert_eq!(no_token.status(), 401);
    node.shutdown().await;
}

#[tokio::test]
async fn who_may_not_listen() {
    let node = start().await;
    let mut unconfigured = Listener::connect(&node, TOKEN).await;
    assert_eq!(unconfigured.next().await["code"], "stt_not_configured");
    let mut wrong = Listener::connect(&node, "wrong").await;
    let closed = wrong.0.next().await.unwrap().unwrap();
    assert!(matches!(closed, Message::Close(Some(frame)) if u16::from(frame.code) == 4401));
    let url = format!(
        "ws://127.0.0.1:{}/v1/listen?token={TOKEN}",
        node.addr.port()
    );
    let mut stranger = url.clone().into_client_request().unwrap();
    stranger
        .headers_mut()
        .insert("origin", "https://example.com".parse().unwrap());
    assert!(tokio_tungstenite::connect_async(stranger).await.is_err());
    // No Origin, and no allow_native_client.
    assert!(tokio_tungstenite::connect_async(url).await.is_err());
    node.shutdown().await;
}

// --- cmd ---

#[cfg(unix)]
#[tokio::test]
async fn a_program_writes_it_down() {
    let node = node("protocol = \"cmd\"\ncmd = \"/bin/sh -c 'wc -c < {file}'\"\n").await;
    let mut client = Listener::connect(&node, TOKEN).await;
    client.audio(&tone(SECOND)).await;
    client.say("Finalize").await;
    assert_eq!(client.until_finalized().await.1, (SECOND + 44).to_string());
    node.shutdown().await;
}

// --- deepgram ---

#[derive(Clone, Copy, PartialEq)]
enum Deepgram {
    Proper,
    /// Flushes only when it is closed.
    IgnoresFinalize,
    /// The first connection is cut after some audio.
    DropsOnce,
    /// Answers `Finalize` long after the flush time, like a bridge whose program is starting.
    Slow,
    /// Says nothing after `Finalize` or `CloseStream`.
    Mute,
    /// Says what a bridge says when its own backend fails.
    Fails,
}

async fn deepgram_server(kind: Deepgram) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/v1/listen", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let mut connection = 0;
        while let Ok((stream, _)) = listener.accept().await {
            connection += 1;
            tokio::spawn(deepgram_connection(stream, kind, connection));
        }
    });
    url
}

async fn deepgram_connection(stream: tokio::net::TcpStream, kind: Deepgram, connection: u32) {
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
    #[allow(clippy::result_large_err)]
    let check = |request: &Request, response: Response| {
        let query = request.uri().query().unwrap();
        for wanted in [
            "encoding=linear16",
            "sample_rate=16000",
            "interim_results=true",
        ] {
            assert!(query.contains(wanted), "{query}");
        }
        Ok(response)
    };
    let mut socket = tokio_tungstenite::accept_hdr_async(stream, check)
        .await
        .unwrap();
    let results = |text: String, is_final: bool, from_finalize: bool| {
        Message::text(
            json!({ "type": "Results", "is_final": is_final, "from_finalize": from_finalize,
                "channel": { "alternatives": [{ "transcript": text }] } })
            .to_string(),
        )
    };
    let mut bytes = 0;
    let mut told = false;
    while let Some(Ok(message)) = socket.next().await {
        match message {
            Message::Binary(pcm) => {
                bytes += pcm.len();
                if kind == Deepgram::DropsOnce && connection == 1 && bytes >= SECOND {
                    return;
                }
                if bytes >= SECOND && !told {
                    told = true;
                    let _ = socket.send(results("so far".into(), false, false)).await;
                }
            }
            Message::Text(_) if kind == Deepgram::Mute => {}
            Message::Text(body) if body.contains("Finalize") && kind == Deepgram::Fails => {
                let error = json!({ "type": "Error", "code": "stt_failed", "message": "no" });
                let _ = socket.send(Message::text(error.to_string())).await;
            }
            Message::Text(body)
                if body.contains("Finalize") && kind != Deepgram::IgnoresFinalize =>
            {
                if kind == Deepgram::Slow {
                    // Many times the flush time of `quick`, after which it is asked to close.
                    tokio::time::sleep(Duration::from_millis(2000)).await;
                }
                let text = format!("{} seconds", bytes / SECOND);
                let _ = socket.send(results(text, true, true)).await;
            }
            Message::Text(body) if body.contains("CloseStream") => {
                let text = format!("{} seconds", bytes / SECOND);
                let _ = socket.send(results(text, true, false)).await;
                let _ = socket.close(None).await;
            }
            _ => {}
        }
    }
}

async fn through_deepgram(kind: Deepgram) {
    let url = deepgram_server(kind).await;
    let node = node(&format!("protocol = \"deepgram\"\nurl = \"{url}\"\n")).await;
    let mut client = Listener::connect(&node, TOKEN).await;
    client.audio(&tone(SECOND)).await;
    if kind != Deepgram::DropsOnce {
        assert_eq!(transcript(&client.next().await), "so far");
    }
    client.audio(&tone(3 * SECOND)).await;
    client.say("Finalize").await;
    assert_eq!(client.until_finalized().await.1, "4 seconds");
    node.shutdown().await;
}

#[tokio::test]
async fn a_deepgram_server_is_passed_through() {
    through_deepgram(Deepgram::Proper).await;
}

#[tokio::test]
async fn a_server_that_ignores_finalize_is_closed_for_its_result() {
    through_deepgram(Deepgram::IgnoresFinalize).await;
}

#[tokio::test]
async fn a_lost_connection_gets_the_whole_recording_again() {
    through_deepgram(Deepgram::DropsOnce).await;
}

#[tokio::test]
async fn a_server_slow_to_answer_is_waited_for() {
    through_deepgram(Deepgram::Slow).await;
}

/// The error a client gets after `Finalize`, past any partials.
async fn refusal_of(kind: Deepgram) -> Value {
    let url = deepgram_server(kind).await;
    let dir = tempfile::tempdir().unwrap();
    let section: SttSection =
        toml::from_str(&format!("protocol = \"deepgram\"\nurl = \"{url}\"\n")).unwrap();
    let timing = Timing {
        attempt: Duration::from_millis(300),
        retry: Duration::ZERO,
        ..quick()
    };
    let router =
        SttRouter::with_timing(&section, &Paths::new(dir.path()), &OsKeyStore, timing).unwrap();
    let node = start_with(Some(router)).await;
    let mut client = Listener::connect(&node, TOKEN).await;
    client.audio(&tone(SECOND / 2)).await;
    client.say("Finalize").await;
    let event = client.next().await;
    node.shutdown().await;
    event
}

#[tokio::test]
async fn a_server_that_never_answers_is_an_error_not_an_empty_text() {
    assert_eq!(refusal_of(Deepgram::Mute).await["code"], "stt_timeout");
}

#[tokio::test]
async fn a_servers_error_is_passed_on() {
    assert_eq!(refusal_of(Deepgram::Fails).await["code"], "stt_failed");
}

// --- openai-realtime ---

async fn realtime_server() -> (Arc<Mutex<Vec<Value>>>, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "ws://{}/v1/realtime?intent=transcription",
        listener.local_addr().unwrap()
    );
    let heard = Arc::new(Mutex::new(Vec::new()));
    let log = heard.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let log = log.clone();
            tokio::spawn(async move {
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                let (mut bytes, mut vllm, mut told) = (0, false, false);
                while let Some(Ok(Message::Text(body))) = socket.next().await {
                    let message: Value = serde_json::from_str(&body).unwrap();
                    let kind = message["type"].as_str().unwrap().to_owned();
                    let mut answers = Vec::new();
                    match kind.as_str() {
                        "input_audio_buffer.append" => {
                            // Base64 of this many bytes.
                            bytes += message["audio"].as_str().unwrap().len() / 4 * 3;
                            if !told {
                                told = true;
                                let kind = if vllm {
                                    "transcription.delta"
                                } else {
                                    "conversation.item.input_audio_transcription.delta"
                                };
                                answers.push(json!({ "type": kind, "delta": "so far" }));
                            }
                        }
                        "input_audio_buffer.commit" => {
                            log.lock().unwrap().push(message.clone());
                            let text = format!("{bytes}");
                            if !vllm {
                                answers.push(json!({ "type": "conversation.item.input_audio_transcription.completed", "transcript": text }));
                            } else if message["final"] == true {
                                answers.push(json!({ "type": "transcription.done", "text": text }));
                            }
                        }
                        _ => {
                            vllm = message.get("session").is_none();
                            log.lock().unwrap().push(message.clone());
                        }
                    }
                    for answer in answers {
                        let _ = socket.send(Message::text(answer.to_string())).await;
                    }
                }
            });
        }
    });
    (heard, url)
}

async fn through_realtime(dialect: &str, more: &str) -> (Vec<Value>, usize) {
    let (heard, url) = realtime_server().await;
    let section = format!(
        "protocol = \"openai-realtime\"\nurl = \"{url}\"\ndialect = \"{dialect}\"\nmodel = \"m\"\nlanguage = \"en\"\n{more}"
    );
    let node = node(&section).await;
    let mut client = Listener::connect(&node, TOKEN).await;
    client.audio(&tone(SECOND)).await;
    let partial = client.next().await;
    assert_eq!(transcript(&partial), "so far");
    client.say("Finalize").await;
    let bytes = client.until_finalized().await.1.parse().unwrap();
    node.shutdown().await;
    let heard = heard.lock().unwrap().clone();
    (heard, bytes)
}

#[tokio::test]
async fn the_three_realtime_dialects() {
    let (ga, bytes) = through_realtime("ga", "sample_rate = 24000").await;
    let input = &ga[0]["session"]["audio"]["input"];
    assert_eq!(ga[0]["type"], "session.update");
    assert_eq!(input["format"]["rate"], 24000);
    assert_eq!(
        input["transcription"],
        json!({ "model": "m", "language": "en" })
    );
    assert_eq!(input["turn_detection"], Value::Null);
    // A second of 16 kHz brought to 24 kHz, give or take the rounding of base64.
    assert!(bytes.abs_diff(48_000) < 200, "{bytes}");

    let (beta, bytes) = through_realtime("beta", "").await;
    assert_eq!(beta[0]["type"], "transcription_session.update");
    assert_eq!(beta[0]["session"]["input_audio_format"], "pcm16");
    assert!(bytes.abs_diff(32_000) < 200, "{bytes}");

    let (vllm, _) = through_realtime("vllm", "").await;
    assert_eq!(
        vllm[0],
        json!({ "type": "session.update", "model": "m", "language": "en" })
    );
    assert_eq!(vllm[1], json!({ "type": "input_audio_buffer.commit" }));
    assert_eq!(vllm[2]["final"], true);
}

// --- wyoming ---

#[tokio::test]
async fn a_wyoming_server() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("tcp://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let (input, mut output) = stream.into_split();
        let mut input = BufReader::new(input);
        let mut bytes = 0;
        loop {
            let mut line = String::new();
            if input.read_line(&mut line).await.unwrap() == 0 {
                break;
            }
            let header: Value = serde_json::from_str(&line).unwrap();
            let length = |name: &str| header[name].as_u64().unwrap_or(0) as usize;
            let mut rest = vec![0; length("data_length") + length("payload_length")];
            input.read_exact(&mut rest).await.unwrap();
            bytes += length("payload_length");
            let answer = match header["type"].as_str().unwrap() {
                "audio-chunk" if bytes == length("payload_length") => {
                    "{\"type\":\"transcript-chunk\",\"data\":{\"text\":\"so far\"}}\n".into()
                }
                "audio-stop" => {
                    format!("{{\"type\":\"transcript\",\"data\":{{\"text\":\"{bytes}\"}}}}\n")
                }
                _ => String::new(),
            };
            output.write_all(answer.as_bytes()).await.unwrap();
        }
    });
    let node = node(&format!("protocol = \"wyoming\"\nurl = \"{url}\"\n")).await;
    let mut client = Listener::connect(&node, TOKEN).await;
    client.audio(&tone(SECOND)).await;
    assert_eq!(transcript(&client.next().await), "so far");
    client.say("Finalize").await;
    assert_eq!(client.until_finalized().await.1, SECOND.to_string());
    node.shutdown().await;
}
