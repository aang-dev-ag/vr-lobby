//! Video forwarding: a real node, a stand-in sidecar, and str0m in the browser's place.

mod common;

use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{FakePage, ORIGIN, TOKEN};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use str0m::change::SdpOffer;
use str0m::format::Codec;
use str0m::media::{KeyframeRequestKind, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use vr_lobby_bridge::config::{SourceKind, VideoSourceSection};
use vr_lobby_bridge::http::{self, Node, NodeOptions};
use vr_lobby_bridge::hub::Hub;
use vr_lobby_bridge::secrets::Secret;
use vr_lobby_bridge::video::VideoOptions;

const SIDECAR: &str = env!("CARGO_BIN_EXE_moonlight_mock_sidecar");

fn source(id: &str, host: &str) -> VideoSourceSection {
    VideoSourceSection {
        id: id.into(),
        label: Some(format!("Screen {id}")),
        kind: SourceKind::Moonlight,
        host: host.into(),
        width: 1920,
        height: 1080,
        fps: 30,
        bitrate_kbps: 20000,
        app: "Desktop".into(),
        control: true,
        audio: true,
        mute_host: false,
    }
}

struct Video {
    node: Node,
    dir: tempfile::TempDir,
}

impl Video {
    async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let node = http::start(
            Arc::new(Hub::default()),
            NodeOptions {
                bind: "127.0.0.1:0".parse().unwrap(),
                token: Secret::new(TOKEN),
                origins: vec![ORIGIN.into()],
                allow_native_client: false,
                stt: None,
                tls: None,
                video: Some(VideoOptions {
                    sources: vec![source("desk", "desk.local"), source("gone", "fail.local")],
                    program: SIDECAR.into(),
                    identities: dir.path().to_owned(),
                }),
            },
        )
        .await
        .unwrap();
        Self { node, dir }
    }

    /// What the stand-in sidecar noted.
    fn log(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("mock.log")).unwrap_or_default()
    }

    async fn logged(&self, line: &str, times: usize) {
        let until = Instant::now() + Duration::from_secs(10);
        while self.log().lines().filter(|l| *l == line).count() < times {
            assert!(
                Instant::now() < until,
                "no {times}× \"{line}\" in {}",
                self.log()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn state(&self, id: &str) -> String {
        let source = self
            .node
            .video()
            .unwrap()
            .list()
            .into_iter()
            .find(|s| s.id == id)
            .unwrap();
        serde_json::to_value(source.state)
            .unwrap()
            .as_str()
            .unwrap()
            .into()
    }
}

/// The next `video.state` of `id`.
async fn state(page: &mut FakePage, id: &str) -> Value {
    loop {
        let frame = page.frame("video.state").await;
        if frame["source_id"] == id {
            return frame;
        }
    }
}

/// A browser: answers an offer and receives.
struct Browser {
    rtc: Rtc,
    socket: UdpSocket,
    mid: Option<Mid>,
}

impl Browser {
    async fn answer(offer: &str) -> (Self, String) {
        // As Chrome does once the page may use the microphone: it asks from a network adapter's
        // address, from which loopback cannot be reached.
        let adapter = if_addrs::get_if_addrs()
            .unwrap()
            .into_iter()
            .map(|i| i.ip())
            .find(|ip| ip.is_ipv4() && !ip.is_loopback())
            .unwrap_or_else(|| "127.0.0.1".parse().unwrap());
        let socket = UdpSocket::bind((adapter, 0)).await.unwrap();
        let mut rtc = Rtc::builder()
            .set_crypto_provider(Arc::new(str0m::crypto::from_feature_flags()))
            .clear_codecs()
            .enable_h264(true)
            .enable_opus(true, false)
            .build(Instant::now());
        rtc.add_local_candidate(Candidate::host(socket.local_addr().unwrap(), "udp").unwrap());
        let answer = rtc
            .sdp_api()
            .accept_offer(SdpOffer::from_sdp_string(offer).unwrap())
            .unwrap()
            .to_sdp_string();
        (
            Self {
                rtc,
                socket,
                mid: None,
            },
            answer,
        )
    }

    /// The next picture that arrives.
    async fn picture(&mut self) -> Vec<u8> {
        loop {
            if let (false, picture) = self.media().await {
                return picture;
            }
        }
    }

    /// The next packet of sound that arrives.
    async fn sound(&mut self) -> Vec<u8> {
        loop {
            if let (true, packet) = self.media().await {
                return packet;
            }
        }
    }

    /// The next picture or packet of sound that arrives, and whether it is sound.
    async fn media(&mut self) -> (bool, Vec<u8>) {
        let mut buffer = vec![0u8; 2048];
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            assert!(Instant::now() < until, "nothing within 10 s");
            let wake = match self.rtc.poll_output().unwrap() {
                Output::Timeout(at) => at,
                Output::Transmit(out) => {
                    // Not every candidate can be reached from here.
                    let _ = self.socket.send_to(&out.contents, out.destination).await;
                    continue;
                }
                Output::Event(Event::MediaData(data)) => {
                    let sound = data.params.spec().codec == Codec::Opus;
                    return (sound, data.data.to_vec());
                }
                Output::Event(Event::MediaAdded(media)) => {
                    if media.kind.is_video() {
                        self.mid = Some(media.mid);
                    }
                    continue;
                }
                Output::Event(_) => continue,
            };
            tokio::select! {
                () = tokio::time::sleep_until(wake.into()) => {
                    self.rtc.handle_input(Input::Timeout(Instant::now())).unwrap();
                }
                received = self.socket.recv_from(&mut buffer) => {
                    // Windows says here that an earlier packet found nobody.
                    let Ok((length, source)) = received else { continue };
                    let input = Input::Receive(Instant::now(), Receive {
                        proto: Protocol::Udp,
                        source,
                        destination: self.socket.local_addr().unwrap(),
                        contents: buffer[..length].try_into().unwrap(),
                    });
                    self.rtc.handle_input(input).unwrap();
                }
            }
        }
    }

    fn ask_keyframe(&mut self) {
        let mid = self.mid.unwrap();
        self.rtc
            .writer(mid)
            .unwrap()
            .request_keyframe(None, KeyframeRequestKind::Pli)
            .unwrap();
    }
}

fn is_keyframe(picture: &[u8]) -> bool {
    let has = |kind: u8| {
        picture
            .windows(4)
            .any(|w| w[..3] == [0, 0, 1] && w[3] & 0x1f == kind)
    };
    has(7) && has(8) && has(5)
}

#[tokio::test]
async fn a_page_watches_a_source_over_webrtc() {
    let video = Video::start().await;
    let mut page = FakePage::connect(&video.node).await;
    let sources = page.frame("video.sources").await;
    assert_eq!(sources["sources"][0]["id"], "desk");
    assert_eq!(sources["sources"][0]["label"], "Screen desk");
    assert_eq!(sources["sources"][0]["state"], "idle");
    assert!(video.log().is_empty(), "nothing runs before it is watched");

    page.out
        .send(json!({ "type": "video.start", "source_id": "desk" }))
        .unwrap();
    let offer = page.frame("video.offer").await;
    let sdp = offer["sdp"].as_str().unwrap();
    assert!(sdp.contains("H264/90000"), "{sdp}");
    assert!(
        !sdp.contains("m=audio"),
        "a page that did not ask gets the picture only: {sdp}"
    );
    assert!(sdp.contains("a=ice-lite"));
    assert!(sdp.contains("127.0.0.1"));
    let (mut browser, answer) = Browser::answer(sdp).await;
    page.out
        .send(json!({ "type": "video.answer", "source_id": "desk", "sdp": answer }))
        .unwrap();

    let first = browser.picture().await;
    assert!(is_keyframe(&first), "it starts with a keyframe");
    assert!(first.len() > 3000, "the packets were put together");
    assert_eq!(video.state("desk"), "live");
    let next = browser.picture().await;
    assert!(!next.is_empty());

    // Once it is live the list says it can be clicked, and what the page does reaches the host.
    let listed = page.frame("video.sources").await;
    assert_eq!(listed["sources"][0]["pointer"], true);
    for message in [
        json!({ "type": "video.pointer", "source_id": "desk", "action": "down", "u": 0.5, "v": 0.0, "button": "right" }),
        json!({ "type": "video.pointer", "source_id": "desk", "action": "scroll", "u": 1.0, "v": 1.0, "dy": -1.0 }),
    ] {
        page.out.send(message).unwrap();
    }
    video
        .logged(
            "pointer Button { x: 32768, y: 0, button: Right, down: true }",
            1,
        )
        .await;
    video
        .logged("pointer Wheel { x: 65535, y: 65535, amount: -120 }", 1)
        .await;

    let asked = video.log().matches("keyframe").count();
    browser.ask_keyframe();
    let until = Instant::now() + Duration::from_secs(10);
    while video.log().matches("keyframe").count() == asked {
        assert!(Instant::now() < until, "the sidecar was not asked");
        browser.picture().await;
    }

    page.out
        .send(json!({ "type": "video.stop", "source_id": "desk" }))
        .unwrap();
    loop {
        if state(&mut page, "desk").await["state"] == "idle" {
            break;
        }
    }
    video.logged("shutdown", 1).await;
    video.node.shutdown().await;
}

#[tokio::test]
async fn the_sound_comes_with_the_picture_for_a_page_that_asks() {
    let video = Video::start().await;
    let mut page = FakePage::connect(&video.node).await;
    let sources = page.frame("video.sources").await;
    assert_eq!(sources["sources"][0]["audio"], true);

    page.out
        .send(json!({ "type": "video.start", "source_id": "desk", "audio": true }))
        .unwrap();
    let offer = page.frame("video.offer").await;
    let sdp = offer["sdp"].as_str().unwrap();
    assert!(sdp.contains("m=audio"), "{sdp}");
    assert!(sdp.contains("opus/48000/2"), "{sdp}");
    assert!(sdp.contains("stereo=1"), "{sdp}");
    let (mut browser, answer) = Browser::answer(sdp).await;
    page.out
        .send(json!({ "type": "video.answer", "source_id": "desk", "sdp": answer }))
        .unwrap();

    // The packets are the host's own, in order.
    let first = browser.sound().await;
    assert_eq!((first[0], first.len()), (0xec, 42), "{first:?}");
    let next = browser.sound().await;
    assert_eq!(next[1], first[1].wrapping_add(1) % 200);
    assert!(is_keyframe(&browser.picture().await), "and the picture too");
    video.node.shutdown().await;
}

#[tokio::test]
async fn a_source_may_be_without_sound() {
    let video = Video::start().await;
    video
        .node
        .video()
        .unwrap()
        .reconfigure(vec![VideoSourceSection {
            audio: false,
            ..source("desk", "desk.local")
        }]);
    let mut page = FakePage::connect(&video.node).await;
    let sources = page.frame("video.sources").await;
    assert_eq!(sources["sources"][0]["audio"], false);
    page.out
        .send(json!({ "type": "video.start", "source_id": "desk", "audio": true }))
        .unwrap();
    let offer = page.frame("video.offer").await;
    assert!(!offer["sdp"].as_str().unwrap().contains("m=audio"));
    video.node.shutdown().await;
}

#[tokio::test]
async fn a_page_that_leaves_ends_what_only_it_watched() {
    let video = Video::start().await;
    let mut page = FakePage::connect(&video.node).await;
    page.out
        .send(json!({ "type": "video.start", "source_id": "desk" }))
        .unwrap();
    loop {
        if state(&mut page, "desk").await["state"] == "live" {
            break;
        }
    }
    // Another page takes its place.
    let _other = FakePage::connect(&video.node).await;
    video.logged("shutdown", 1).await;
    assert_eq!(video.state("desk"), "idle");
    video.node.shutdown().await;
}

#[tokio::test]
async fn a_host_that_cannot_be_reached_is_told() {
    let video = Video::start().await;
    let mut page = FakePage::connect(&video.node).await;
    page.out
        .send(json!({ "type": "video.start", "source_id": "gone" }))
        .unwrap();
    let failed = loop {
        let frame = state(&mut page, "gone").await;
        if frame["state"] == "error" {
            break frame;
        }
    };
    assert_eq!(failed["detail"], "Error: cannot reach fail.local");
    page.out
        .send(json!({ "type": "video.start", "source_id": "none" }))
        .unwrap();
    let error = page.frame("sys.error").await;
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains("no video source"),
        "{error}"
    );
    video.node.shutdown().await;
}

#[tokio::test]
async fn pictures_go_over_a_socket_to_a_page_that_decodes_itself() {
    let video = Video::start().await;
    let url = format!(
        "ws://127.0.0.1:{}/v2/video/ws?source=desk",
        video.node.addr.port()
    );
    let connect = |token: &str, origin: &str| {
        let mut request = url.clone().into_client_request().unwrap();
        let headers = request.headers_mut();
        headers.insert("Origin", origin.parse().unwrap());
        headers.insert(
            "Sec-WebSocket-Protocol",
            format!("token, {token}").parse().unwrap(),
        );
        tokio_tungstenite::connect_async(request)
    };
    assert!(connect(TOKEN, "https://elsewhere.example").await.is_err());
    let (mut refused, _) = connect("wrong", ORIGIN).await.unwrap();
    assert!(matches!(refused.next().await, Some(Ok(Message::Close(_)))));
    assert!(video.log().is_empty(), "a stranger starts nothing");

    let (mut socket, _) = connect(TOKEN, ORIGIN).await.unwrap();
    let Some(Ok(Message::Text(config))) = socket.next().await else {
        panic!("no config");
    };
    let config: Value = serde_json::from_str(&config).unwrap();
    assert_eq!(config, json!({ "type": "config", "codec": "avc1.42c01f" }));
    let Some(Ok(Message::Binary(first))) = socket.next().await else {
        panic!("no picture");
    };
    assert_eq!(first[8], 1, "a keyframe first");
    assert!(is_keyframe(&first[9..]));
    let Some(Ok(Message::Binary(second))) = socket.next().await else {
        panic!("no second picture");
    };
    let time = |frame: &[u8]| u64::from_be_bytes(frame[..8].try_into().unwrap());
    assert!(time(&second) > time(&first));
    socket.send(Message::Text("keyframe".into())).await.unwrap();
    video.logged("keyframe", 1).await;
    socket.close(None).await.unwrap();
    video.logged("shutdown", 1).await;
    video.node.shutdown().await;
}

#[tokio::test]
async fn a_source_started_by_hand_runs_until_stopped_or_removed() {
    let mut video = Video::start().await;
    let api = format!("http://127.0.0.1:{}/v2/video", video.node.addr.port());
    let http = reqwest::Client::new();
    let post = |path: &str| http.post(format!("{api}/{path}")).send();
    assert_eq!(post("desk/start").await.unwrap().status(), 200);
    assert_eq!(post("none/start").await.unwrap().status(), 400);
    video.logged("start desk.local", 1).await;
    // A page comes and goes; it was not the page that started this.
    drop(FakePage::connect(&video.node).await);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let listed: Value = http.get(&api).send().await.unwrap().json().await.unwrap();
    assert_eq!(listed[0]["state"], "live");
    assert_eq!(listed[0]["width"], 640, "as the host gives it");
    assert_eq!(post("desk/stop").await.unwrap().status(), 200);
    video.logged("shutdown", 1).await;

    assert_eq!(post("desk/start").await.unwrap().status(), 200);
    video.logged("start desk.local", 2).await;
    // Not for web pages.
    let refused = http
        .post(format!("{api}/desk/stop"))
        .header("Origin", ORIGIN)
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), 403);
    video
        .node
        .reconfigure(vec![ORIGIN.into()], false, None, vec![source("other", "o")]);
    video.logged("shutdown", 2).await;
    assert_eq!(video.node.video().unwrap().list()[0].id, "other");
    video.node.shutdown().await;
}
