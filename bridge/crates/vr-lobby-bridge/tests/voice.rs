//! The agents' voices: what is said is written first and then heard, through stand-ins for a
//! speech server of either kind, through an endpoint, and in a puppet's own voice.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::routing::post;
use base64::Engine;
use common::{FakePage, TOKEN, call, mcp_client, mcp_url, ok, text, until};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Semaphore;
use tokio_tungstenite::tungstenite::Message;
use vr_lobby_bridge::config::Config;
use vr_lobby_bridge::endpoint::{self, Endpoint, EndpointOptions, agents::Agents};
use vr_lobby_bridge::hosted::{self, Hosted};
use vr_lobby_bridge::http::Node;
use vr_lobby_bridge::paths::Paths;
use vr_lobby_bridge::secrets::{OsKeyStore, Secret};
use vr_lobby_bridge::voice::{Speaker, TtsProtocol, TtsSection};

const AGENT: &str = env!("CARGO_BIN_EXE_acp_mock_agent");
const BRIDGE: &str = env!("CARGO_BIN_EXE_vr-lobby-bridge");
const ENDPOINT_TOKEN: &str = "endpoint-token-0123456789-0123456789";

fn wav(text: &str) -> Vec<u8> {
    let mut wav = b"RIFF\xff\xff\xff\xffWAVEfmt \x10\0\0\0".to_vec();
    wav.extend_from_slice(&[1, 0, 1, 0, 0x22, 0x56, 0, 0, 0x44, 0xac, 0, 0, 2, 0, 16, 0]);
    wav.extend_from_slice(b"data\xff\xff\xff\xff");
    wav.extend_from_slice(text.as_bytes());
    wav
}

/// What was asked: the `Authorization` header and the body.
type Asked = (Option<String>, Value);

/// A stand-in for `/v1/audio/speech`. Its sound holds the text it was given.
#[derive(Clone)]
struct OpenAi {
    asked: Arc<Mutex<Vec<Asked>>>,
    /// A request takes one permit, so that it can be made to wait.
    gate: Arc<Semaphore>,
}

async fn openai(open: usize) -> (OpenAi, String) {
    let server = OpenAi {
        asked: Arc::default(),
        gate: Arc::new(Semaphore::new(open)),
    };
    let router = Router::new()
        .route(
            "/v1/audio/speech",
            post(
                |State(s): State<OpenAi>, headers: HeaderMap, body: String| async move {
                    let key = headers
                        .get(header::AUTHORIZATION)
                        .map(|v| v.to_str().unwrap().to_owned());
                    let body: Value = serde_json::from_str(&body).unwrap();
                    let input = body["input"].as_str().unwrap().to_owned();
                    s.asked.lock().unwrap().push((key, body));
                    s.gate.acquire().await.unwrap().forget();
                    wav(&input)
                },
            ),
        )
        .route(
            "/moved",
            post(|| async {
                (
                    StatusCode::TEMPORARY_REDIRECT,
                    [("Location", "/v1/audio/speech")],
                )
            }),
        )
        .with_state(server.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1/audio/speech", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    (server, url)
}

/// A stand-in for wyoming-piper: two chunks of sound, or an `error` for the text "fail".
async fn wyoming() -> (Arc<Mutex<Vec<Value>>>, String) {
    let asked: Arc<Mutex<Vec<Value>>> = Arc::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("tcp://{}", listener.local_addr().unwrap());
    let seen = asked.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let seen = seen.clone();
            tokio::spawn(async move {
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                let header: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(header["type"], "synthesize");
                let mut data = vec![0; header["data_length"].as_u64().unwrap() as usize];
                stream.read_exact(&mut data).await.unwrap();
                let data: Value = serde_json::from_slice(&data).unwrap();
                seen.lock().unwrap().push(data.clone());
                let format = r#"{"rate":22050,"width":2,"channels":1}"#;
                let mut answer = Vec::new();
                let mut event = |kind: &str, data: &str, sound: &[u8]| {
                    let header = json!({ "type": kind, "data_length": data.len(), "payload_length": sound.len() });
                    answer.extend_from_slice(format!("{header}\n{data}").as_bytes());
                    answer.extend_from_slice(sound);
                };
                if data["text"] == "fail" {
                    event("error", r#"{"code":"VoiceNotFoundError","text":"x"}"#, &[]);
                } else {
                    event("audio-start", format, &[]);
                    event("audio-chunk", format, &[1, 2, 3, 4]);
                    event("audio-chunk", format, &[5, 6]);
                    event("audio-stop", "{}", &[]);
                }
                stream.write_all(&answer).await.unwrap();
            });
        }
    });
    (asked, url)
}

fn section(protocol: TtsProtocol, url: &str) -> TtsSection {
    TtsSection {
        protocol,
        url: Some(url.into()),
        cmd: None,
        secret_ref: None,
        model: None,
        voice: None,
        voices: None,
    }
}

fn speaker(section: &TtsSection, paths: &Paths) -> Arc<Speaker> {
    Speaker::new(section, Vec::new(), paths, &OsKeyStore).unwrap()
}

fn nowhere() -> Paths {
    Paths::new(std::env::temp_dir())
}

/// The sounds the page was given, decoded.
fn heard(page: &FakePage) -> Vec<(Vec<u8>, Value)> {
    let ops = page.ops.lock().unwrap();
    ops.iter()
        .filter(|(op, _)| op == "speak")
        .map(|(_, args)| {
            let audio = base64::engine::general_purpose::STANDARD
                .decode(args["audio_b64"].as_str().unwrap())
                .unwrap();
            (audio, args.clone())
        })
        .collect()
}

fn words(sound: &[u8]) -> &str {
    std::str::from_utf8(&sound[44..]).unwrap()
}

#[tokio::test]
async fn what_is_said_is_written_first_and_then_heard() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(std::fs::canonicalize(dir.path()).unwrap());
    vr_lobby_bridge::config_store::write_atomic(&paths.dir.join("key"), b"sk-test").unwrap();
    let (server, url) = openai(100).await;
    let node = common::start().await;
    let page = FakePage::connect(&node).await;
    let agent = mcp_client(&mcp_url(&node)).await;

    // Without a voice it is only written.
    ok(&agent, "lobby_say", json!({ "text": "silently" })).await;

    let mut tts = section(TtsProtocol::Openai, &url);
    tts.secret_ref = Some("file:key".into());
    tts.model = Some("kokoro".into());
    tts.voice = Some("af_heart".into());
    node.hub.voices.set_speaker(Some(speaker(&tts, &paths)));
    let text = "**Done**, the _ball_ is `red`.";
    ok(&agent, "lobby_say", json!({ "text": text })).await;
    until(|| !heard(&page).is_empty()).await;

    assert_eq!(page.op_names(), ["room_caption", "room_caption", "speak"]);
    let (key, asked) = server.asked.lock().unwrap()[0].clone();
    assert_eq!(key.as_deref(), Some("Bearer sk-test"));
    assert_eq!(
        asked,
        json!({ "input": "Done, the ball is red.", "response_format": "wav", "model": "kokoro", "voice": "af_heart" })
    );
    let (sound, args) = heard(&page).remove(0);
    assert_eq!(args["mime"], "audio/wav");
    assert_eq!(args["agent"]["name"], "Agent 1");
    assert!(args.get("convo").is_none());
    assert_eq!(words(&sound), "Done, the ball is red.");
    // The lengths a streaming server cannot know are filled in.
    assert_eq!(sound[40..44], 22u32.to_le_bytes());
    node.shutdown().await;
}

#[tokio::test]
async fn one_thing_is_said_at_a_time_and_at_most_three_wait() {
    let (server, url) = openai(0).await;
    let node = common::start().await;
    let page = FakePage::connect(&node).await;
    node.hub.voices.set_speaker(Some(speaker(
        &section(TtsProtocol::Openai, &url),
        &nowhere(),
    )));
    let agent = mcp_client(&mcp_url(&node)).await;
    ok(&agent, "lobby_say", json!({ "text": "one" })).await;
    until(|| server.asked.lock().unwrap().len() == 1).await;
    for text in ["two", "three", "four", "five", "six"] {
        ok(&agent, "lobby_say", json!({ "text": text })).await;
    }
    server.gate.add_permits(100);
    until(|| heard(&page).len() == 4).await;
    let said: Vec<String> = heard(&page)
        .iter()
        .map(|(sound, _)| words(sound).to_owned())
        .collect();
    assert_eq!(said, ["one", "four", "five", "six"]);
    assert_eq!(server.asked.lock().unwrap().len(), 4);
    node.shutdown().await;
}

#[tokio::test]
async fn a_server_is_not_followed_elsewhere_and_its_failure_is_no_sound() {
    let (server, url) = openai(100).await;
    let moved = url.replace("/v1/audio/speech", "/moved");
    let speaker = speaker(&section(TtsProtocol::Openai, &moved), &nowhere());
    let error = speaker.synthesize("hello", None).await.unwrap_err();
    assert!(error.contains("307"), "{error}");
    assert!(server.asked.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_wyoming_server_speaks_and_its_error_only_costs_the_sound() {
    let (asked, url) = wyoming().await;
    let node = common::start().await;
    let page = FakePage::connect(&node).await;
    let mut tts = section(TtsProtocol::Wyoming, &url);
    tts.voice = Some("en_US-lessac-low".into());
    node.hub.voices.set_speaker(Some(speaker(&tts, &nowhere())));
    let agent = mcp_client(&mcp_url(&node)).await;
    ok(&agent, "lobby_say", json!({ "text": "fail" })).await;
    ok(&agent, "lobby_say", json!({ "text": "hello" })).await;
    until(|| !heard(&page).is_empty()).await;
    let sounds = heard(&page);
    assert_eq!(sounds.len(), 1);
    let sound = &sounds[0].0;
    assert_eq!(&sound[..4], b"RIFF");
    assert_eq!(sound[24..28], 22_050u32.to_le_bytes());
    assert_eq!(sound[44..], [1, 2, 3, 4, 5, 6]);
    assert_eq!(
        asked.lock().unwrap()[1],
        json!({ "text": "hello", "voice": { "name": "en_US-lessac-low" } })
    );
    node.shutdown().await;
}

/// A page whose puppets are those of `puppets`, `bob` being the agent's body.
async fn puppet_page(
    node: &Node,
    puppets: Arc<Mutex<Vec<&'static str>>>,
) -> Arc<Mutex<Vec<String>>> {
    let mut socket = common::connect_page(node, TOKEN, Some(common::ORIGIN))
        .await
        .unwrap();
    common::send(&mut socket, common::hello()).await;
    common::next(&mut socket).await;
    let ops: Arc<Mutex<Vec<String>>> = Arc::default();
    let seen = ops.clone();
    tokio::spawn(async move {
        while let Some(Ok(message)) = socket.next().await {
            let Message::Text(text) = message else {
                continue;
            };
            let frame: Value = serde_json::from_str(&text).unwrap();
            if frame["type"] != "sys.op" {
                continue;
            }
            let op = frame["op"].as_str().unwrap().to_owned();
            let result = if op == "puppet_list" {
                let puppets: Vec<Value> = puppets
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|id| json!({ "id": id }))
                    .collect();
                json!({ "puppets": puppets, "yours": "bob" })
            } else {
                json!({})
            };
            seen.lock().unwrap().push(op);
            let reply =
                json!({ "type": "sys.result", "id": frame["id"], "ok": true, "result": result });
            common::send(&mut socket, reply).await;
        }
    });
    ops
}

#[tokio::test]
async fn a_puppet_has_a_voice_of_its_own() {
    let (server, url) = openai(100).await;
    let puppets = Arc::new(Mutex::new(vec!["bob", "eve"]));
    let node = common::start().await;
    puppet_page(&node, puppets.clone()).await;
    let agent = mcp_client(&mcp_url(&node)).await;
    let described = || async {
        let tools = agent.list_all_tools().await.unwrap();
        tools
            .iter()
            .find(|t| t.name == "puppet_voice")
            .and_then(|t| t.description.clone())
    };
    assert_eq!(described().await, None);

    let mut tts = section(TtsProtocol::Openai, &url);
    tts.voice = Some("af_heart".into());
    tts.voices = Some(vec!["am_michael".into()]);
    node.hub.voices.set_speaker(Some(speaker(&tts, &nowhere())));
    let description = described().await.unwrap();
    assert!(
        description.ends_with(" The voices: af_heart, am_michael."),
        "{description}"
    );

    let chosen = ok(&agent, "puppet_voice", json!({ "voice": "am_michael" })).await;
    assert_eq!(chosen, json!({ "puppet": "bob", "voice": "am_michael" }));
    let list = ok(&agent, "puppet_list", json!({})).await;
    assert_eq!(
        list["puppets"],
        json!([{ "id": "bob", "voice": "am_michael" }, { "id": "eve" }])
    );
    let voice = |n: usize| {
        let server = server.clone();
        async move {
            until(|| server.asked.lock().unwrap().len() == n).await;
            server.asked.lock().unwrap()[n - 1].1["voice"].clone()
        }
    };
    ok(&agent, "lobby_say", json!({ "text": "in my own" })).await;
    assert_eq!(voice(1).await, "am_michael");

    for (args, part) in [
        (json!({ "voice": "nobody" }), "there is no voice \"nobody\""),
        (json!({ "voice": "../x" }), "1 to 64 letters"),
        (
            json!({ "id": "mallory", "voice": null }),
            "no puppet \"mallory\"",
        ),
    ] {
        let refused = call(&agent, "puppet_voice", args).await;
        assert_eq!(refused.is_error, Some(true));
        assert!(
            common::text(&refused).contains(part),
            "{}",
            common::text(&refused)
        );
    }

    let back = ok(&agent, "puppet_voice", json!({ "voice": null })).await;
    assert_eq!(back, json!({ "puppet": "bob", "voice": "af_heart" }));
    ok(&agent, "lobby_say", json!({ "text": "as usual" })).await;
    assert_eq!(voice(2).await, "af_heart");

    // A puppet that is gone takes its voice with it: the next of its id has the usual one.
    ok(
        &agent,
        "puppet_voice",
        json!({ "id": "eve", "voice": "am_michael" }),
    )
    .await;
    *puppets.lock().unwrap() = vec!["bob"];
    ok(&agent, "puppet_list", json!({})).await;
    *puppets.lock().unwrap() = vec!["bob", "eve"];
    let list = ok(&agent, "puppet_list", json!({})).await;
    assert_eq!(list["puppets"], json!([{ "id": "bob" }, { "id": "eve" }]));
    node.shutdown().await;
}

/// A page that knows the `voice.*` frames and whose one puppet, `bob`, is the agent's body:
/// what it sends, and the `voice.*` frames it gets.
async fn picker_page(
    node: &Node,
) -> (
    tokio::sync::mpsc::UnboundedSender<Value>,
    tokio::sync::mpsc::UnboundedReceiver<Value>,
) {
    let mut socket = common::connect_page(node, TOKEN, Some(common::ORIGIN))
        .await
        .unwrap();
    let mut hello = common::hello();
    hello["capabilities"] = json!(["puppet_voices"]);
    common::send(&mut socket, hello).await;
    let welcome = common::next(&mut socket).await;
    let said = welcome["capabilities"].as_array().unwrap();
    assert!(said.contains(&json!("puppet_voices")), "{said:?}");
    let (out, mut out_rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let (frames_tx, frames) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                message = socket.next() => {
                    let Some(Ok(Message::Text(text))) = message else { break };
                    let frame: Value = serde_json::from_str(&text).unwrap();
                    if frame["type"] == "sys.op" {
                        let result = json!({ "puppets": [{ "id": "bob" }], "yours": "bob" });
                        let reply = json!({ "type": "sys.result", "id": frame["id"], "ok": true, "result": result });
                        common::send(&mut socket, reply).await;
                    } else if frame["type"].as_str().is_some_and(|t| t.starts_with("voice.")) {
                        let _ = frames_tx.send(frame);
                    }
                }
                Some(value) = out_rx.recv() => common::send(&mut socket, value).await,
            }
        }
    });
    (out, frames)
}

async fn voice_frame(frames: &mut tokio::sync::mpsc::UnboundedReceiver<Value>) -> Value {
    tokio::time::timeout(Duration::from_secs(10), frames.recv())
        .await
        .expect("a voice frame")
        .expect("the page is connected")
}

#[tokio::test]
async fn the_player_gives_a_puppet_a_voice_on_the_page_and_hears_a_sample() {
    let (server, url) = openai(0).await;
    let node = common::start().await;
    let mut tts = section(TtsProtocol::Openai, &url);
    tts.voice = Some("af_heart".into());
    tts.voices = Some(vec!["am_michael".into(), "bm_george".into()]);
    node.hub.voices.set_speaker(Some(speaker(&tts, &nowhere())));
    let (page, mut frames) = picker_page(&node).await;

    // A page that says it knows the frames is told how the voices stand when it connects.
    let state = voice_frame(&mut frames).await;
    assert_eq!(
        state,
        json!({ "type": "voice.state", "state": {
            "available": true,
            "voices": ["af_heart", "am_michael", "bm_george"],
            "usual": "af_heart",
            "puppets": {},
        } })
    );

    // What cannot be a voice is refused in words, and changes nothing.
    for (voice, part) in [("nobody", "there is no voice"), ("../x", "1 to 64 letters")] {
        page.send(json!({ "type": "voice.set", "puppet": "bob", "voice": voice }))
            .unwrap();
        let state = voice_frame(&mut frames).await["state"].clone();
        let problem = state["problem"].as_str().unwrap();
        assert!(problem.contains(part), "{problem}");
        assert_eq!(state["puppets"], json!({}));
    }

    page.send(json!({ "type": "voice.set", "puppet": "bob", "voice": "am_michael" }))
        .unwrap();
    let state = voice_frame(&mut frames).await["state"].clone();
    assert_eq!(state["puppets"], json!({ "bob": "am_michael" }));
    assert_eq!(state.get("problem"), None);

    // Samples: one is made at a time, and of those that wait only the newest is made.
    let sample = |id: &str, voice: Value| {
        page.send(json!({ "type": "voice.sample", "id": id, "voice": voice }))
            .unwrap();
    };
    sample("s1", json!("bm_george"));
    until(|| server.asked.lock().unwrap().len() == 1).await;
    sample("s2", json!("am_michael"));
    sample("s3", json!(null));
    let replaced = voice_frame(&mut frames).await;
    assert_eq!(replaced["sound"]["id"], "s2");
    assert!(
        replaced["sound"]["error"]
            .as_str()
            .unwrap()
            .contains("replaced")
    );
    server.gate.add_permits(100);
    let first = voice_frame(&mut frames).await["sound"].clone();
    assert_eq!(first["id"], "s1");
    assert_eq!(first["mime"], "audio/wav");
    let audio = base64::engine::general_purpose::STANDARD
        .decode(first["audio_b64"].as_str().unwrap())
        .unwrap();
    assert_eq!(words(&audio), vr_lobby_bridge::voice::SAMPLE_WORDS);
    let last = voice_frame(&mut frames).await["sound"].clone();
    assert_eq!(last["id"], "s3");
    assert_eq!(last.get("error"), None);
    sample("s4", json!("nobody"));
    let refused = voice_frame(&mut frames).await["sound"].clone();
    assert!(
        refused["error"]
            .as_str()
            .unwrap()
            .contains("there is no voice")
    );
    assert_eq!(refused.get("audio_b64"), None);
    let voices = || -> Vec<Value> {
        let asked = server.asked.lock().unwrap();
        asked
            .iter()
            .map(|(_, body)| body["voice"].clone())
            .collect()
    };
    assert_eq!(voices(), [json!("bm_george"), json!("af_heart")]);

    // The puppet speaks in the voice the player gave it, and the page hears what an agent chooses.
    let agent = mcp_client(&mcp_url(&node)).await;
    ok(&agent, "lobby_say", json!({ "text": "in the chosen one" })).await;
    until(|| server.asked.lock().unwrap().len() == 3).await;
    assert_eq!(voices()[2], "am_michael");
    ok(&agent, "puppet_voice", json!({ "voice": "bm_george" })).await;
    let state = voice_frame(&mut frames).await["state"].clone();
    assert_eq!(state["puppets"], json!({ "bob": "bm_george" }));
    page.send(json!({ "type": "voice.set", "puppet": "bob" }))
        .unwrap();
    let state = voice_frame(&mut frames).await["state"].clone();
    assert_eq!(state["puppets"], json!({}));
    node.shutdown().await;
}

#[tokio::test]
async fn a_page_from_before_is_told_nothing_of_voices_and_a_bridge_without_one_says_so() {
    let node = common::start().await;
    let mut page = FakePage::connect(&node).await;
    let agent = mcp_client(&mcp_url(&node)).await;
    page.send(json!({ "type": "voice.get" }));
    let state = page.frame("voice.state").await;
    assert_eq!(
        state["state"],
        json!({ "available": false, "voices": [], "puppets": {} })
    );
    page.send(json!({ "type": "voice.set", "puppet": "bob", "voice": "x" }));
    let state = page.frame("voice.state").await;
    assert!(
        state["state"]["problem"]
            .as_str()
            .unwrap()
            .contains("no voice")
    );
    page.send(json!({ "type": "voice.sample", "id": "s", "voice": "x" }));
    let sound = page.frame("voice.sound").await;
    assert!(
        sound["sound"]["error"]
            .as_str()
            .unwrap()
            .contains("no voice")
    );

    // With a voice, an agent's choice goes to no page that did not say it knows the frames.
    let (_server, url) = openai(100).await;
    let mut tts = section(TtsProtocol::Openai, &url);
    tts.voices = Some(vec!["am_michael".into()]);
    node.hub.voices.set_speaker(Some(speaker(&tts, &nowhere())));
    call(
        &agent,
        "puppet_voice",
        json!({ "id": "x", "voice": "am_michael" }),
    )
    .await;
    page.send(json!({ "type": "voice.get" }));
    let state = page.frame("voice.state").await;
    assert_eq!(state["state"]["voices"], json!(["am_michael"]));
    assert!(page.frames.try_recv().is_err());
    node.shutdown().await;
}

/// A node with a voice and a hosted agent that is ready, and what its server is asked to say.
async fn hosted_with_voice(dir: &std::path::Path) -> (OpenAi, Node, Arc<Hosted>, FakePage) {
    let (server, url) = openai(100).await;
    let paths = Paths::new(std::fs::canonicalize(dir).unwrap());
    let node = common::start().await;
    node.hub
        .voices
        .set_speaker(Some(speaker(&section(TtsProtocol::Openai, &url), &paths)));
    let sessions = paths.dir.join("sessions.json");
    let text = format!(
        "schema_version = 1\n[[providers]]\nid = \"a\"\ncommand = '''\"{AGENT}\" --sessions \"{}\" --http'''\n",
        sessions.display()
    );
    let config = Config::parse(&text).unwrap();
    let mut setup = hosted::setup(&config, &paths, node.addr.port())
        .unwrap()
        .unwrap();
    setup.shim = BRIDGE.into();
    let hosted = Hosted::start(node.hub.clone(), setup);
    let mut page = FakePage::connect(&node).await;
    while page.frame("acp.agent").await["agent"]["status"] != "idle" {}
    (server, node, hosted, page)
}

fn said(server: &OpenAi) -> Vec<Value> {
    let asked = server.asked.lock().unwrap();
    asked
        .iter()
        .map(|(_, body)| body["input"].clone())
        .collect()
}

#[tokio::test]
async fn an_answer_is_heard_sentence_by_sentence_as_it_is_written() {
    let dir = tempfile::tempdir().unwrap();
    let (server, node, hosted, mut page) = hosted_with_voice(dir.path()).await;

    // The agent goes on working; its first sentence is heard meanwhile.
    page.request("say:First sentence. And\nslow");
    until(|| heard(&page).len() == 1).await;
    assert_eq!(said(&server), ["First sentence."]);
    // What it had not finished when it was stopped is not said.
    page.send(json!({ "type": "acp.cancel" }));
    while page.frame("acp.agent").await["agent"]["status"] != "idle" {}
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(said(&server), ["First sentence."]);

    // What it says before a tool is a remark of its own.
    page.request("say:Let me look\ntool:Edit the file");
    until(|| heard(&page).len() == 3).await;
    assert_eq!(
        said(&server),
        ["First sentence.", "Let me lookbefore", "tool done"]
    );
    hosted.close().await;
    node.shutdown().await;
}

#[tokio::test]
async fn a_hosted_agents_answer_is_heard_once() {
    let dir = tempfile::tempdir().unwrap();
    let (server, node, hosted, page) = hosted_with_voice(dir.path()).await;

    // Its reply, which the page is told of without being asked.
    page.request("say:by itself");
    until(|| heard(&page).len() == 1).await;
    let (sound, args) = heard(&page).remove(0);
    assert_eq!(words(&sound), "by itself");
    assert_eq!(args["convo"], "c1");
    // A quick reaction and then more with lobby_say: not said again as the turn's answer.
    page.request("mcp:lobby_say:{\"text\":\"on it\"}\nmcp:lobby_say:{\"text\":\"with the tool\"}");
    until(|| heard(&page).len() == 3).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(said(&server), ["by itself", "on it", "with the tool"]);
    hosted.close().await;
    node.shutdown().await;
}

async fn endpoint_with(tts: &TtsSection, paths: &Paths) -> Endpoint {
    endpoint::start(EndpointOptions {
        bind: "127.0.0.1:0".parse().unwrap(),
        token: Secret::new(ENDPOINT_TOKEN),
        name: "Test box".into(),
        agents: Agents {
            list: Vec::new(),
            paths: paths.clone(),
            extra_path: Vec::new(),
            strip_env: Vec::new(),
        },
        stt: None,
        tts: Some(speaker(tts, paths)),
        tls: None,
        shim: BRIDGE.into(),
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn an_endpoint_speaks_for_the_node_whatever_speaks_there() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(std::fs::canonicalize(dir.path()).unwrap());
    vr_lobby_bridge::config_store::write_atomic(&paths.dir.join("key"), ENDPOINT_TOKEN.as_bytes())
        .unwrap();
    let (asked, url) = wyoming().await;
    let mut there = section(TtsProtocol::Wyoming, &url);
    there.voices = Some(vec!["amy".into()]);
    let endpoint = endpoint_with(&there, &paths).await;
    let base = format!("http://{}", endpoint.addr);

    vr_lobby_bridge::init_tls();
    let http = reqwest::Client::new();
    let info: Value = http
        .get(format!("{base}/info"))
        .bearer_auth(ENDPOINT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        info["tts"],
        json!({ "protocol": "wyoming", "voices": ["amy"] })
    );
    let speech = format!("{base}/v1/audio/speech");
    let ask = |body: Value| http.post(&speech).bearer_auth(ENDPOINT_TOKEN).json(&body);
    let unasked = http.post(&speech).json(&json!({ "input": "x" }));
    assert_eq!(unasked.send().await.unwrap().status(), 401);
    let from_a_page = ask(json!({ "input": "x" })).header("Origin", common::ORIGIN);
    assert_eq!(from_a_page.send().await.unwrap().status(), 403);
    for (body, status) in [
        (json!({}), 400),
        (json!({ "input": " " }), 400),
        (json!({ "input": "x", "response_format": "mp3" }), 400),
        (json!({ "input": "x", "voice": "nobody" }), 400),
        (json!({ "input": "fail" }), 502),
    ] {
        let answer = ask(body.clone()).send().await.unwrap();
        assert_eq!(answer.status(), status, "{body}");
    }

    let node = common::start().await;
    let page = FakePage::connect(&node).await;
    let mut tts = section(TtsProtocol::Openai, &speech);
    tts.secret_ref = Some("file:key".into());
    tts.voice = Some("amy".into());
    node.hub.voices.set_speaker(Some(speaker(&tts, &paths)));
    let agent = mcp_client(&mcp_url(&node)).await;
    ok(&agent, "lobby_say", json!({ "text": "from afar" })).await;
    until(|| !heard(&page).is_empty()).await;
    assert_eq!(heard(&page)[0].0[44..], [1, 2, 3, 4, 5, 6]);
    assert_eq!(
        asked.lock().unwrap().last().unwrap(),
        &json!({ "text": "from afar", "voice": { "name": "amy" } })
    );
    node.shutdown().await;
    endpoint.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_program_gets_the_words_and_the_voice_and_no_secret() {
    let cmd = r#"sh -c 'printf "RIFF0000WAVE" > "$0"; cat >> "$0"; printf "%s %s" "$1" "${HOME:-without}" >> "$0"' {file} {voice}"#;
    let tts = TtsSection {
        protocol: TtsProtocol::Cmd,
        url: None,
        cmd: Some(cmd.into()),
        secret_ref: None,
        model: None,
        voice: Some("Zira".into()),
        voices: None,
    };
    // HOME stands for a variable that holds a secret.
    let speaker = Speaker::new(&tts, vec!["HOME".into()], &nowhere(), &OsKeyStore).unwrap();
    let sound = speaker.synthesize("hello", speaker.usual()).await.unwrap();
    assert_eq!(sound.mime, "audio/wav");
    assert!(sound.audio.ends_with(b"hello\nZira without"), "{sound:?}");

    let mut broken = tts.clone();
    broken.cmd = Some("sh -c 'exit 3' {file} {voice}".into());
    let speaker = Speaker::new(&broken, Vec::new(), &nowhere(), &OsKeyStore).unwrap();
    let error = speaker.synthesize("hello", None).await.unwrap_err();
    assert!(error.contains("ended with"), "{error}");
}

#[tokio::test]
async fn lobby_say_rejects_links_over_mcp() {
    let node = common::start().await;
    let _page = FakePage::connect(&node).await;
    let agent = mcp_client(&mcp_url(&node)).await;
    for bad in [
        "See https://example.org/docs",
        "Read [the guide](https://example.org)",
        "Open file:///tmp/notes.md",
    ] {
        let result = call(&agent, "lobby_say", json!({ "text": bad })).await;
        assert_eq!(result.is_error, Some(true), "{bad}");
        assert!(
            text(&result).contains("invalid"),
            "{bad}: {}",
            text(&result)
        );
    }
    node.shutdown().await;
}
