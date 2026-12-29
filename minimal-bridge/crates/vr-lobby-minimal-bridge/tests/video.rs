//! Video forwarding: the real feature, a stand-in sidecar, and str0m in the browser's place.

use std::collections::HashSet;
use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::WebSocketUpgrade;
use futures_util::StreamExt;
use serde_json::{Value, json};
use str0m::change::SdpOffer;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use vr_lobby_minimal_bridge::contracts::{
    BridgeState, Config, FeatureSeam, Secret, SecretRef, SecretResolver, StreamRegistry,
    VideoWsRegistry,
};
use vr_lobby_minimal_bridge::video::h264::{KeyframeGate, Parameters};
use vr_lobby_minimal_bridge::video::peer::from_here;
use vr_lobby_minimal_bridge::video::sidecar::{StreamParams, stream_arguments};
use vr_lobby_minimal_bridge::video::{Refused, VideoCommand, VideoFeature, input, run_command};
use vr_lobby_minimal_bridge_proto::{BridgeFrame, PageFrame};

#[path = "support/access_units.rs"]
mod access_units;

use access_units::split_access_units;

const SIDECAR: &str = env!("CARGO_BIN_EXE_moonlight_mock_sidecar");
const PATIENCE: Duration = Duration::from_secs(10);

struct NoSecrets;

impl SecretResolver for NoSecrets {
    fn env_secret_names(&self) -> Vec<String> {
        Vec::new()
    }

    fn resolve(&self, _reference: &SecretRef) -> anyhow::Result<Secret> {
        anyhow::bail!("there are none")
    }
}

fn state_in(dir: &Path, enabled: bool) -> BridgeState {
    let config: Config = serde_json::from_value(json!({
        "schema_version": 1,
        "server": { "bind": "127.0.0.1:0", "origins": [] },
        "features": { "video": {
            "enabled": enabled,
            "executable": SIDECAR,
            "identities_dir": dir,
            "sources": [
                { "id": "desk", "host": "desk.local", "control": true },
                { "id": "view", "host": "view.local" },
                { "id": "gone", "host": "fail.local" },
            ],
        }},
    }))
    .expect("a configuration");
    BridgeState {
        config: Arc::new(config),
        secrets: Arc::new(NoSecrets),
        streams: Arc::new(StreamRegistry::default()),
        video_sockets: Arc::new(VideoWsRegistry::default()),
    }
}

struct Page {
    video: VideoFeature,
    state: BridgeState,
    frames: mpsc::Receiver<BridgeFrame>,
    dir: tempfile::TempDir,
}

impl Page {
    fn connect() -> Self {
        let dir = tempfile::tempdir().expect("a folder");
        let state = state_in(dir.path(), true);
        let video = VideoFeature::new(state.clone());
        let (sink, frames) = mpsc::channel(4);
        video.page_connected(sink);
        Self {
            video,
            state,
            frames,
            dir,
        }
    }

    fn send(&self, frame: Value) -> anyhow::Result<()> {
        let frame: PageFrame = serde_json::from_value(frame).expect("a page frame");
        self.video.page_frame(frame)
    }

    fn start(&self, id: &str) {
        self.send(start(id, 640, "Desktop")).expect("started");
    }

    fn refusal(&self, frame: Value) -> &'static str {
        let error = self.send(frame).expect_err("refused");
        error.downcast_ref::<Refused>().expect("a refusal").code
    }

    async fn next(&mut self, kind: &str) -> Value {
        loop {
            let frame = tokio::time::timeout(PATIENCE, self.frames.recv())
                .await
                .unwrap_or_else(|_| panic!("no {kind}"))
                .expect("the page is connected");
            let frame = serde_json::to_value(frame).expect("a frame");
            if frame["type"] == kind {
                return frame;
            }
        }
    }

    /// The next `video.state` that says `state`.
    async fn state(&mut self, state: &str) -> Value {
        loop {
            let frame = self.next("video.state").await;
            if frame["state"] == state {
                return frame;
            }
        }
    }

    /// What the stand-in sidecar noted.
    fn log(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("mock.log")).unwrap_or_default()
    }

    async fn logged(&self, start: &str, times: usize) {
        let until = Instant::now() + PATIENCE;
        while self.log().lines().filter(|l| l.starts_with(start)).count() < times {
            assert!(
                Instant::now() < until,
                "no {times}× \"{start}\" in:\n{}",
                self.log()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

fn start(id: &str, width: u32, app: &str) -> Value {
    json!({ "type": "video.start", "source_id": id, "width": width, "height": 360,
            "fps": 30, "bitrate_kbps": 5000, "app": app })
}

fn pointer(id: &str, action: &str) -> Value {
    json!({ "type": "video.pointer", "source_id": id,
            "input": { "action": action, "u": 0.0, "v": 1.0 } })
}

fn typed(id: &str, text: &str) -> Value {
    json!({ "type": "video.keyboard", "source_id": id,
            "input": { "action": "text", "text": text } })
}

/// A browser: answers an offer and gives the first picture it receives.
async fn first_picture(page: &Page, offer: &str) -> Vec<u8> {
    // As Chrome does once the page may use the microphone: it asks from a network adapter's
    // address, from which loopback cannot be reached.
    let adapter = if_addrs::get_if_addrs()
        .expect("adapters")
        .into_iter()
        .map(|i| i.ip())
        .find(|ip| ip.is_ipv4() && !ip.is_loopback())
        .unwrap_or_else(|| "127.0.0.1".parse().expect("an address"));
    let socket = UdpSocket::bind((adapter, 0)).await.expect("a socket");
    let local = socket.local_addr().expect("its address");
    let mut rtc = Rtc::builder()
        .set_crypto_provider(Arc::new(str0m::crypto::from_feature_flags()))
        .clear_codecs()
        .enable_h264(true)
        .build(Instant::now());
    rtc.add_local_candidate(Candidate::host(local, "udp").expect("a candidate"));
    let offer = SdpOffer::from_sdp_string(offer).expect("an offer");
    let answer = rtc.sdp_api().accept_offer(offer).expect("an answer");
    page.send(json!({ "type": "video.answer", "source_id": "desk",
                      "sdp": answer.to_sdp_string() }))
        .expect("the answer is taken");
    let until = Instant::now() + PATIENCE;
    let mut buffer = vec![0u8; 2048];
    loop {
        assert!(Instant::now() < until, "no picture arrived");
        let wake = match rtc.poll_output().expect("output") {
            Output::Timeout(at) => at,
            Output::Transmit(out) => {
                let _ = socket.send_to(&out.contents, out.destination).await;
                continue;
            }
            Output::Event(Event::MediaData(media)) => return media.data.to_vec(),
            Output::Event(_) => continue,
        };
        tokio::select! {
            () = tokio::time::sleep_until(wake.into()) => {
                rtc.handle_input(Input::Timeout(Instant::now())).expect("time");
            }
            received = socket.recv_from(&mut buffer) => {
                let (length, source) = received.expect("a packet");
                let contents = buffer[..length].try_into().expect("a datagram");
                let receive = Receive {
                    proto: Protocol::Udp,
                    source,
                    destination: local,
                    contents,
                };
                rtc.handle_input(Input::Receive(Instant::now(), receive)).expect("input");
            }
        }
    }
}

const SPS: &[u8] = &[0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0x8c];
const PPS: &[u8] = &[0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80];
/// `first_mb_in_slice` 0: the picture's first slice.
const IDR_FIRST: &[u8] = &[0, 0, 0, 1, 0x65, 0x88, 0x84];
/// A later slice of the same picture.
const IDR_MORE: &[u8] = &[0, 0, 1, 0x65, 0x04, 0x22];
const P_FIRST: &[u8] = &[0, 0, 0, 1, 0x41, 0x9a, 0x02];
const P_MORE: &[u8] = &[0, 0, 1, 0x41, 0x02, 0x9a];

#[test]
fn several_slices_are_one_picture() {
    let stream = [
        SPS, PPS, IDR_FIRST, IDR_MORE, IDR_MORE, P_FIRST, P_MORE, P_FIRST,
    ]
    .concat();
    assert_eq!(
        split_access_units(&stream),
        [
            [SPS, PPS, IDR_FIRST, IDR_MORE, IDR_MORE].concat(),
            [P_FIRST, P_MORE].concat(),
            P_FIRST.to_vec(),
        ]
    );
}

#[test]
fn keyframes_get_their_parameter_sets_and_open_the_gate() {
    let mut parameters = Parameters::default();
    let mut gate = KeyframeGate::default();
    assert!(!gate.admit(&parameters.take(0, false, P_FIRST.to_vec())));
    let first = parameters.take(1, false, [SPS, PPS, IDR_FIRST].concat());
    assert!(first.keyframe, "seen by its NAL type");
    assert!(gate.admit(&first));
    let between = parameters.take(2, false, P_FIRST.to_vec());
    assert_eq!(between.data, P_FIRST);
    assert!(gate.admit(&between));
    gate.close();
    assert!(!gate.admit(&between));
    let bare = parameters.take(3, false, IDR_FIRST.to_vec());
    assert_eq!(bare.data, first.data);
    assert!(gate.admit(&bare));
}

#[test]
fn only_this_computer_is_heard() {
    let address = |text: &str| text.parse::<IpAddr>().expect("an address");
    let own: HashSet<IpAddr> = [address("192.0.2.7")].into();
    assert!(from_here(address("127.0.0.1"), &own));
    assert!(from_here(address("192.0.2.7"), &own));
    assert!(!from_here(address("192.0.2.8"), &own));
}

#[test]
fn no_value_can_pass_for_an_option() {
    let params = StreamParams {
        width: 1920,
        height: 1080,
        fps: 60,
        bitrate_kbps: 20000,
        app: "--quit-app-on-exit".into(),
    };
    let arguments = stream_arguments(Path::new("/ids"), &params, Path::new("/s"), "--port=1");
    assert_eq!(
        arguments,
        [
            "--config-dir=/ids",
            "stream",
            "--app=--quit-app-on-exit",
            "--width=1920",
            "--height=1080",
            "--fps=60",
            "--bitrate=20000",
            "--daemon-sock=/s",
            "--",
            "--port=1",
        ]
    );
}

#[test]
fn input_stays_on_the_picture_and_presses_no_enter() {
    let keys = |value: Value| input::keyboard(serde_json::from_value(value).expect("input"));
    let text = keys(json!({ "action": "text", "text": "a\nb\tc" }));
    assert_eq!(format!("{text:?}"), r#"Some(Text { text: "a b c" })"#);
    let erase = keys(json!({ "action": "erase", "count": 1_000_000 }));
    assert_eq!(format!("{erase:?}"), "Some(Erase { count: 2000 })");
    assert!(keys(json!({ "action": "erase", "count": 0 })).is_none());
    let mouse = |value: Value| input::pointer(serde_json::from_value(value).expect("input"));
    let outside = mouse(json!({ "action": "move", "u": -3.0, "v": 7.0 }));
    assert_eq!(format!("{outside:?}"), "Some(Move { x: 0, y: 65535 })");
    assert!(mouse(json!({ "action": "scroll", "u": 0.0, "v": 0.0, "dy": 0.001 })).is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stream_from_start_to_stop() {
    let mut page = Page::connect();
    page.start("desk");
    let starting = page.state("starting").await;
    assert_eq!(starting["pointer"], false);
    let offer = page.next("video.offer").await;
    let live = page.state("live").await;
    assert_eq!(
        (&live["width"], &live["height"], &live["fps"]),
        (&json!(640), &json!(360), &json!(30))
    );
    assert_eq!(
        (&live["pointer"], &live["keyboard"]),
        (&json!(true), &json!(true))
    );
    page.logged("start desk.local app=Desktop 640x360@30 bitrate=5000", 1)
        .await;

    let picture = first_picture(&page, offer["sdp"].as_str().expect("sdp")).await;
    assert!(picture.starts_with(&SPS[..6]), "a keyframe comes first");
    assert!(picture.len() > 3000);

    let asked = page.log().lines().filter(|l| *l == "keyframe").count();
    page.send(json!({ "type": "video.keyframe", "source_id": "desk" }))
        .expect("asked");
    page.logged("keyframe", asked + 1).await;

    page.send(pointer("desk", "move")).expect("moved");
    page.send(typed("desk", "hi\n")).expect("typed");
    page.logged("pointer Move { x: 0, y: 65535 }", 1).await;
    page.logged("keyboard Text { text: \"hi \" }", 1).await;

    page.send(pointer("desk", "down")).expect("pressed");
    page.send(json!({ "type": "video.stop", "source_id": "desk" }))
        .expect("stopped");
    page.state("idle").await;
    page.logged("shutdown", 1).await;
    let log = page.log();
    let at = |what: &str| log.lines().position(|l| l.starts_with(what));
    assert!(at("pointer Button") < at("pointer Release"), "{log}");
    assert!(at("pointer Release") < at("shutdown"), "{log}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_leaving_page_lets_go_and_ends_the_stream() {
    let mut page = Page::connect();
    page.start("desk");
    page.state("live").await;
    page.send(pointer("desk", "down")).expect("pressed");
    page.logged("pointer Button", 1).await;
    page.video.page_disconnected();
    page.logged("pointer Release", 1).await;
    page.logged("shutdown", 1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn new_parameters_start_anew() {
    let mut page = Page::connect();
    page.start("desk");
    page.state("live").await;
    page.send(start("desk", 1280, "Steam")).expect("started");
    page.logged("start desk.local app=Steam 1280x360@30", 1)
        .await;
    let log = page.log();
    let at = |what: &str| log.lines().position(|l| l.starts_with(what));
    assert!(at("shutdown") < at("start desk.local app=Steam"), "{log}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_source_without_control_takes_no_input() {
    let mut page = Page::connect();
    page.start("view");
    let live = page.state("live").await;
    assert_eq!(
        (&live["pointer"], &live["keyboard"]),
        (&json!(false), &json!(false))
    );
    for action in ["move", "down", "up", "scroll"] {
        assert_eq!(page.refusal(pointer("view", action)), "denied");
    }
    assert_eq!(page.refusal(typed("view", "x")), "denied");
    page.send(json!({ "type": "video.stop", "source_id": "view" }))
        .expect("stopped");
    page.logged("shutdown", 1).await;
    assert!(!page.log().contains("pointer"), "{}", page.log());
}

#[tokio::test(flavor = "multi_thread")]
async fn what_cannot_be_done_is_refused() {
    let mut page = Page::connect();
    for (field, value) in [
        ("width", json!(63)),
        ("width", json!(7681)),
        ("height", json!(4321)),
        ("fps", json!(0)),
        ("fps", json!(241)),
        ("bitrate_kbps", json!(99)),
        ("bitrate_kbps", json!(150_001)),
        ("app", json!("")),
        ("app", json!("a\nb")),
        ("app", json!("a".repeat(257))),
    ] {
        let mut frame = start("desk", 640, "Desktop");
        frame[field] = value;
        assert_eq!(page.refusal(frame), "invalid", "{field}");
    }
    assert_eq!(page.refusal(start("nobody", 640, "Desktop")), "unknown_id");
    let answer = json!({ "type": "video.answer", "source_id": "desk", "sdp": "" });
    assert_eq!(page.refusal(answer), "invalid");
    assert!(page.log().is_empty(), "nothing was started");

    page.start("gone");
    let failed = page.state("error").await;
    assert_eq!(failed["detail"], "Error: cannot reach fail.local");

    let off = VideoFeature::new(state_in(page.dir.path(), false));
    let frame = serde_json::from_value(start("desk", 640, "Desktop")).expect("a frame");
    let error = off.page_frame(frame).expect_err("video is off");
    assert_eq!(
        error.downcast_ref::<Refused>().map(|r| r.code),
        Some("disabled")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_video_socket_serves_a_started_source() {
    let mut page = Page::connect();
    let handler = page.state.video_sockets.lookup("desk").expect("registered");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("a port");
    let url = format!("ws://{}/", listener.local_addr().expect("its address"));
    let router = axum::Router::new().route(
        "/",
        axum::routing::get(move |upgrade: WebSocketUpgrade| {
            let handler = handler.clone();
            async move { upgrade.on_upgrade(move |socket| handler.accept(socket)) }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, router).await });
    let open = || async {
        let (socket, _) = tokio_tungstenite::connect_async(&url)
            .await
            .expect("a socket");
        socket
    };
    let mut next = open().await;
    let refused = next.next().await.expect("a message").expect("readable");
    assert!(refused.to_string().contains("not started"), "{refused}");

    page.start("desk");
    page.state("live").await;
    let mut socket = open().await;
    let config = socket.next().await.expect("a message").expect("readable");
    assert_eq!(
        serde_json::from_str::<Value>(&config.to_string()).expect("json"),
        json!({ "type": "config", "codec": "avc1.42c01f" })
    );
    let first = socket.next().await.expect("a message").expect("readable");
    let data = first.into_data();
    assert_eq!(data[8], 1, "a keyframe comes first");
    assert!(data[9..].starts_with(SPS));
}

#[tokio::test]
async fn pairing_runs_the_sidecar_in_the_terminal() {
    let dir = tempfile::tempdir().expect("a folder");
    let state = state_in(dir.path(), true);
    let command = |id: &str| VideoCommand::Pair {
        source_id: id.into(),
    };
    run_command(&state, command("desk")).expect("paired");
    let log = std::fs::read_to_string(dir.path().join("mock.log")).expect("a log");
    assert_eq!(log, "paired desk.local\n");
    assert!(run_command(&state, command("gone")).is_err());
    assert!(run_command(&state, command("nobody")).is_err());
}
