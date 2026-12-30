//! What an endpoint can be beyond a plain address: its secret elsewhere, an answer piece by piece,
//! datagrams, a login line, and a request that is given up.

#![expect(
    clippy::unwrap_used,
    reason = "a failed step of a test's helper fails the test"
)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Uri};
use axum::routing::any;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, UdpSocket};
use tokio::sync::mpsc::{Receiver, channel};
use tokio_tungstenite::tungstenite::Message;
use vr_lobby_minimal_bridge::contracts::*;
use vr_lobby_minimal_bridge::endpoints::EndpointsFeature;
use vr_lobby_minimal_bridge_proto::{BridgeFrame, PageFrame};

struct TestSecrets;

impl SecretResolver for TestSecrets {
    fn env_secret_names(&self) -> Vec<String> {
        Vec::new()
    }

    fn resolve(&self, _reference: &SecretRef) -> anyhow::Result<Secret> {
        Ok(Secret::new("s3cret"))
    }
}

struct Page {
    feature: EndpointsFeature,
    state: BridgeState,
    frames: Receiver<BridgeFrame>,
}

fn page(endpoints: &str) -> Page {
    let text =
        format!("schema_version = 1\n[server]\nbind = \"127.0.0.1:0\"\norigins = []\n{endpoints}");
    let state = BridgeState {
        config: Arc::new(toml::from_str(&text).unwrap()),
        secrets: Arc::new(TestSecrets),
        streams: Arc::default(),
        video_sockets: Arc::default(),
    };
    let feature = EndpointsFeature::new(state.clone());
    let (sink, frames) = channel(32);
    feature.page_connected(sink);
    Page {
        feature,
        state,
        frames,
    }
}

fn endpoint(protocol: &str, url: &str, extra: &str) -> String {
    format!(
        "[[features.endpoints]]\nid = \"one\"\nprotocol = \"{protocol}\"\nurl = \"{url}\"\n{extra}\n"
    )
}

impl Page {
    fn send(&self, frame: Value) {
        let frame: PageFrame = serde_json::from_value(frame).unwrap();
        self.feature.page_frame(frame).unwrap();
    }

    async fn next(&mut self) -> Value {
        let frame = tokio::time::timeout(Duration::from_secs(10), self.frames.recv()).await;
        serde_json::to_value(frame.expect("a frame in time").expect("an open sink")).unwrap()
    }
}

async fn serve(router: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    address
}

/// Stands in for `/minimal/v1/stream/{id}`, and opens the page's side of one.
async fn socket(
    streams: Arc<StreamRegistry>,
    stream_id: &str,
) -> impl futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>>
+ futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error>
+ Unpin {
    async fn upgrade(
        State(streams): State<Arc<StreamRegistry>>,
        Path(id): Path<String>,
        upgrade: WebSocketUpgrade,
    ) -> axum::response::Response {
        let target = streams.take(&id).expect("a ticket");
        upgrade.on_upgrade(|socket| target.run(socket))
    }
    let router = Router::new()
        .route("/{id}", any(upgrade))
        .with_state(streams);
    let url = format!("ws://{}/{stream_id}", serve(router).await);
    tokio_tungstenite::connect_async(url).await.unwrap().0
}

type Seen = Arc<Mutex<Vec<(String, HeaderMap, String)>>>;

async fn record(State(seen): State<Seen>, uri: Uri, headers: HeaderMap, body: String) -> String {
    seen.lock().unwrap().push((uri.to_string(), headers, body));
    "one two".to_owned()
}

async fn recorder() -> (String, Seen) {
    let seen = Seen::default();
    let router = Router::new().fallback(any(record)).with_state(seen.clone());
    (serve(router).await, seen)
}

#[tokio::test]
async fn the_secret_goes_where_the_endpoint_wants_it() {
    let (address, seen) = recorder().await;
    let url = format!("http://{address}/v1");
    let secret = "secret_ref = \"env:TEST\"\n";
    let get = json!({ "type": "http.request", "req_id": 1, "id": "one", "method": "GET",
                      "query": "key=mine&b=2",
                      "headers": [{ "name": "x-api-key", "value": "mine" }] });

    let header = format!("{secret}auth = \"header\"\nauth_name = \"x-api-key\"");
    let mut by_header = page(&endpoint("http", &url, &header));
    by_header.send(get.clone());
    assert_eq!(by_header.next().await["ok"], true);
    let query = format!("{secret}auth = \"query\"\nauth_name = \"key\"");
    let mut by_query = page(&endpoint("http", &url, &query));
    by_query.send(get);
    assert_eq!(by_query.next().await["ok"], true);

    let requests = seen.lock().unwrap();
    assert_eq!(requests[0].1["x-api-key"], "s3cret");
    assert_eq!(requests[1].0, "/v1?b=2&key=s3cret");
}

#[tokio::test]
async fn an_answer_comes_piece_by_piece() {
    let (address, seen) = recorder().await;
    let mut page = page(&endpoint("http", &format!("http://{address}/"), ""));
    page.send(
        json!({ "type": "stream.open", "req_id": 2, "id": "one", "method": "POST",
                "path_suffix": "say", "body_b64": "aGVsbG8=" }),
    );
    let opened = page.next().await;
    assert_eq!(opened["type"], "stream.opened");
    assert_eq!(opened["status"], 200);
    assert!(opened["headers"].is_array());
    let stream_id = opened["stream_id"].as_str().unwrap();

    let mut socket = socket(page.state.streams.clone(), stream_id).await;
    let mut body = Vec::new();
    let close = loop {
        match socket.next().await.unwrap().unwrap() {
            Message::Binary(chunk) => body.extend_from_slice(&chunk),
            Message::Close(Some(close)) => break u16::from(close.code),
            other => panic!("{other:?}"),
        }
    };
    assert_eq!((body.as_slice(), close), (b"one two".as_slice(), 1000));
    assert_eq!(page.next().await["type"], "stream.closed");
    let requests = seen.lock().unwrap();
    assert_eq!(
        (requests[0].0.as_str(), requests[0].2.as_str()),
        ("/say", "hello")
    );
}

#[tokio::test]
async fn datagrams_go_and_come() {
    let there = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let url = format!("udp://{}", there.local_addr().unwrap());
    tokio::spawn(async move {
        let mut buffer = [0; 64];
        while let Ok((n, from)) = there.recv_from(&mut buffer).await {
            there.send_to(&buffer[..n], from).await.unwrap();
        }
    });
    let mut page = page(&endpoint("udp", &url, ""));
    page.send(json!({ "type": "stream.open", "req_id": 3, "id": "one" }));
    let opened = page.next().await;
    let stream_id = opened["stream_id"].as_str().unwrap();
    let mut socket = socket(page.state.streams.clone(), stream_id).await;
    for datagram in [vec![1u8, 2], vec![3u8]] {
        socket
            .send(Message::binary(datagram.clone()))
            .await
            .unwrap();
        let back = socket.next().await.unwrap().unwrap();
        assert_eq!(back, Message::binary(datagram));
    }
}

#[tokio::test]
async fn a_tcp_endpoint_is_logged_in_first() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("tcp://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut socket = BufReader::new(socket);
        let mut login = String::new();
        socket.read_line(&mut login).await.unwrap();
        let mut buffer = [0; 64];
        let n = socket.read(&mut buffer).await.unwrap();
        let answer = [login.as_bytes(), &buffer[..n]].concat();
        socket.write_all(&answer).await.unwrap();
    });
    let preamble = "secret_ref = \"env:TEST\"\nauth = \"preamble\"\n\
                    preamble = \"AUTH {secret}\\n\"";
    let mut page = page(&endpoint("tcp", &url, preamble));
    page.send(json!({ "type": "stream.open", "req_id": 4, "id": "one" }));
    let opened = page.next().await;
    let stream_id = opened["stream_id"].as_str().unwrap();
    let mut socket = socket(page.state.streams.clone(), stream_id).await;
    socket.send(Message::binary(b"hi".to_vec())).await.unwrap();
    let mut heard = Vec::new();
    while heard.len() < b"AUTH s3cret\nhi".len() {
        heard.extend(socket.next().await.unwrap().unwrap().into_data());
    }
    assert_eq!(heard, b"AUTH s3cret\nhi");
}

#[tokio::test]
async fn a_request_given_up_is_not_answered() {
    let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", silent.local_addr().unwrap());
    let mut page = page(&endpoint("http", &url, ""));
    page.send(
        json!({ "type": "http.request", "req_id": 5, "id": "one", "method": "GET",
                      "timeout_ms": 1000 }),
    );
    let (_kept, _) = silent.accept().await.unwrap();
    page.feature.cancel(5);
    let nothing = tokio::time::timeout(Duration::from_secs(2), page.frames.recv()).await;
    assert!(nothing.is_err(), "{nothing:?}");
}
