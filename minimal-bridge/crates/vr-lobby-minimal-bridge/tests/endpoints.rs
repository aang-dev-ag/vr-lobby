//! The endpoint forwarders and opt-in features against local stand-in servers.

#![expect(
    clippy::unwrap_used,
    reason = "a failed step of a test's helper fails the test"
)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::ws::{WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::routing::any;
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::{Receiver, channel};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use vr_lobby_minimal_bridge::contracts::*;
use vr_lobby_minimal_bridge::endpoints::EndpointsFeature;
use vr_lobby_minimal_bridge::optional::OptionalFeature;
use vr_lobby_minimal_bridge_proto::{BridgeFrame, HttpHeader, PageFrame};

struct TestSecrets;

impl SecretResolver for TestSecrets {
    fn env_secret_names(&self) -> Vec<String> {
        Vec::new()
    }

    fn resolve(&self, _reference: &SecretRef) -> anyhow::Result<Secret> {
        Ok(Secret::new("s3cret"))
    }
}

fn state(features: &str) -> BridgeState {
    let text =
        format!("schema_version = 1\n[server]\nbind = \"127.0.0.1:0\"\norigins = []\n{features}");
    BridgeState {
        config: Arc::new(toml::from_str(&text).unwrap()),
        secrets: Arc::new(TestSecrets),
        streams: Arc::default(),
        video_sockets: Arc::default(),
    }
}

fn endpoint(id: &str, protocol: &str, url: &str, auth: &str) -> String {
    format!(
        "[[features.endpoints]]\nid = \"{id}\"\nprotocol = \"{protocol}\"\nurl = \"{url}\"\n\
         secret_ref = \"env:TEST\"\nauth = \"{auth}\"\n"
    )
}

fn connected(feature: &dyn FeatureSeam) -> Receiver<BridgeFrame> {
    let (sink, frames) = channel(32);
    feature.page_connected(sink);
    frames
}

async fn next(frames: &mut Receiver<BridgeFrame>) -> BridgeFrame {
    tokio::time::timeout(Duration::from_secs(10), frames.recv())
        .await
        .expect("a frame in time")
        .expect("an open sink")
}

async fn error_code(frames: &mut Receiver<BridgeFrame>) -> String {
    match next(frames).await {
        BridgeFrame::Error { code, .. } => code,
        other => panic!("expected an error, got {other:?}"),
    }
}

async fn serve(router: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    address
}

type Seen = Arc<Mutex<Vec<(String, HeaderMap)>>>;

async fn record(State(seen): State<Seen>, uri: Uri, headers: HeaderMap) -> (StatusCode, HeaderMap) {
    seen.lock().unwrap().push((uri.to_string(), headers));
    let mut answer = HeaderMap::new();
    answer.insert("location", "/elsewhere".parse().unwrap());
    answer.insert("set-cookie", "a=b".parse().unwrap());
    (StatusCode::FOUND, answer)
}

fn get(req_id: u32, id: &str, path_suffix: &str) -> PageFrame {
    let header = |name: &str, value: &str| HttpHeader {
        name: name.to_owned(),
        value: value.to_owned(),
    };
    PageFrame::HttpRequest {
        req_id,
        id: id.to_owned(),
        method: "GET".to_owned(),
        path_suffix: Some(path_suffix.to_owned()),
        query: Some("b=2".to_owned()),
        headers: Some(vec![
            header("Authorization", "Bearer mine"),
            header("Host", "evil.example"),
            header("Cookie", "c=1"),
            header("X-Kept", "yes"),
        ]),
        body_b64: None,
        timeout_ms: None,
    }
}

#[tokio::test]
async fn http_adds_the_secret_and_follows_no_redirect() {
    let seen = Seen::default();
    let router = Router::new().fallback(any(record)).with_state(seen.clone());
    let address = serve(router).await;
    let url = format!("http://{address}/v1?a=1");
    let features =
        endpoint("bearer", "http", &url, "bearer") + &endpoint("token", "http", &url, "token");
    let feature = EndpointsFeature::new(state(&features));
    let mut frames = connected(&feature);

    for (id, expected) in [("bearer", "Bearer s3cret"), ("token", "Token s3cret")] {
        feature.page_frame(get(1, id, "speech")).unwrap();
        let BridgeFrame::HttpResponse {
            ok,
            status,
            headers,
            ..
        } = next(&mut frames).await
        else {
            panic!("expected a response");
        };
        assert!(ok);
        assert_eq!(status, Some(302));
        assert!(headers.unwrap().iter().all(|h| h.name != "set-cookie"));
        let requests = std::mem::take(&mut *seen.lock().unwrap());
        assert_eq!(requests.len(), 1, "the redirect was not followed");
        let (uri, headers) = &requests[0];
        assert_eq!(uri, "/v1/speech?a=1&b=2");
        assert_eq!(headers["authorization"], expected);
        assert_eq!(headers["host"], address.as_str());
        assert_eq!(headers["x-kept"], "yes");
        assert!(!headers.contains_key("cookie"));
    }

    for suffix in [
        "../admin",
        "a/%2e%2e/admin",
        "a\\b",
        "@evil.example",
        "//evil.example",
        "http://evil.example",
    ] {
        feature.page_frame(get(2, "bearer", suffix)).unwrap();
        assert_eq!(error_code(&mut frames).await, "denied", "{suffix}");
    }
    feature.page_frame(get(3, "nobody", "")).unwrap();
    assert_eq!(error_code(&mut frames).await, "unknown_id");
    assert!(seen.lock().unwrap().is_empty());
}

type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Stands in for `/minimal/v1/stream/{id}`.
async fn stream_server(streams: Arc<StreamRegistry>) -> String {
    async fn upgrade(
        State(streams): State<Arc<StreamRegistry>>,
        Path(id): Path<String>,
        upgrade: WebSocketUpgrade,
    ) -> axum::response::Response {
        let target = streams.take(&id).expect("a ticket");
        upgrade.on_upgrade(|socket: WebSocket| target.run(socket))
    }
    let router = Router::new()
        .route("/{id}", any(upgrade))
        .with_state(streams);
    serve(router).await
}

fn open(id: &str) -> PageFrame {
    PageFrame::StreamOpen {
        req_id: 7,
        id: id.to_owned(),
        path_suffix: None,
        query: None,
        subprotocols: None,
        method: None,
        headers: None,
        body_b64: None,
    }
}

async fn opened(frames: &mut Receiver<BridgeFrame>) -> String {
    match next(frames).await {
        BridgeFrame::StreamOpened {
            req_id: 7,
            stream_id,
            ..
        } => stream_id,
        other => panic!("expected stream.opened, got {other:?}"),
    }
}

async fn page_socket(server: &str, stream_id: &str) -> Client {
    let url = format!("ws://{server}/{stream_id}");
    tokio_tungstenite::connect_async(url).await.unwrap().0
}

async fn received(client: &mut Client) -> Message {
    tokio::time::timeout(Duration::from_secs(10), client.next())
        .await
        .expect("a message in time")
        .expect("an open socket")
        .unwrap()
}

/// Echoes messages, and tells the subprotocols it was offered.
async fn ws_echo() -> (String, Arc<Mutex<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let offered = Arc::new(Mutex::new(String::new()));
    let seen = offered.clone();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let seen = seen.clone();
            let callback = move |request: &Request, mut response: Response| {
                let header = &request.headers()["sec-websocket-protocol"];
                *seen.lock().unwrap() = header.to_str().unwrap().to_owned();
                response
                    .headers_mut()
                    .insert("sec-websocket-protocol", "token".parse().unwrap());
                Ok(response)
            };
            let mut socket = tokio_tungstenite::accept_hdr_async(socket, callback)
                .await
                .unwrap();
            while let Some(Ok(message)) = socket.next().await {
                if message.is_text() || message.is_binary() {
                    socket.send(message).await.unwrap();
                }
            }
        }
    });
    (url, offered)
}

#[tokio::test]
async fn ws_passes_messages_as_they_are_until_closed() {
    let (url, offered) = ws_echo().await;
    let state = state(&endpoint("speech", "ws", &url, "ws-subprotocol"));
    let server = stream_server(state.streams.clone()).await;
    let feature = EndpointsFeature::new(state.clone());
    let mut frames = connected(&feature);

    feature.page_frame(open("speech")).unwrap();
    let stream_id = opened(&mut frames).await;
    assert_eq!(*offered.lock().unwrap(), "token, s3cret");
    let mut page = page_socket(&server, &stream_id).await;
    for message in [Message::text("héllo"), Message::binary(vec![0, 255, 7])] {
        page.send(message.clone()).await.unwrap();
        assert_eq!(received(&mut page).await, message);
    }

    let close = PageFrame::StreamClose {
        stream_id: stream_id.clone(),
    };
    feature.page_frame(close).unwrap();
    let closed = next(&mut frames).await;
    assert!(matches!(closed, BridgeFrame::StreamClosed { stream_id: id, .. } if id == stream_id));
}

#[tokio::test]
async fn a_tcp_stream_is_bytes_only() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("tcp://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buffer = [0; 64];
                while let Ok(n @ 1..) = socket.read(&mut buffer).await {
                    socket.write_all(&buffer[..n]).await.unwrap();
                }
            });
        }
    });
    let state = state(&endpoint("piper", "tcp", &url, "none"));
    let server = stream_server(state.streams.clone()).await;
    let feature = EndpointsFeature::new(state.clone());
    let mut frames = connected(&feature);

    feature.page_frame(open("piper")).unwrap();
    let stream_id = opened(&mut frames).await;
    let mut page = page_socket(&server, &stream_id).await;
    page.send(Message::binary(vec![1, 2, 3])).await.unwrap();
    assert_eq!(received(&mut page).await, Message::binary(vec![1, 2, 3]));
    page.send(Message::text("no")).await.unwrap();
    let Message::Close(Some(close)) = received(&mut page).await else {
        panic!("expected a close");
    };
    assert_eq!(u16::from(close.code), 1003);
    assert!(matches!(
        next(&mut frames).await,
        BridgeFrame::StreamClosed { .. }
    ));

    // Closed before its socket was opened: the ticket is gone.
    feature.page_frame(open("piper")).unwrap();
    let stream_id = opened(&mut frames).await;
    let close = PageFrame::StreamClose {
        stream_id: stream_id.clone(),
    };
    feature.page_frame(close).unwrap();
    assert!(matches!(
        next(&mut frames).await,
        BridgeFrame::StreamClosed { .. }
    ));
    assert!(state.streams.take(&stream_id).is_none());

    // A page that goes leaves no ticket behind.
    feature.page_frame(open("piper")).unwrap();
    let stream_id = opened(&mut frames).await;
    feature.page_disconnected();
    assert!(state.streams.take(&stream_id).is_none());
}

fn fetch(url: &str) -> PageFrame {
    PageFrame::WebFetch {
        req_id: 1,
        url: url.to_owned(),
        offset: None,
        length: None,
    }
}

fn read(path: &std::path::Path) -> PageFrame {
    PageFrame::FsRead {
        req_id: 2,
        path: path.to_str().unwrap().to_owned(),
        offset: None,
        length: None,
    }
}

fn open_url(url: &str) -> PageFrame {
    PageFrame::UrlOpen {
        req_id: 3,
        url: url.to_owned(),
    }
}

#[tokio::test]
async fn optional_features_are_off_unless_configured() {
    let feature = OptionalFeature::new(state(""));
    let mut frames = connected(&feature);
    for frame in [
        fetch("https://example.com/"),
        read(std::path::Path::new("/etc/hosts")),
        open_url("https://example.com/"),
    ] {
        feature.page_frame(frame).unwrap();
        assert_eq!(error_code(&mut frames).await, "disabled");
    }
}

#[tokio::test]
async fn web_fetch_reaches_no_private_address() {
    let feature = OptionalFeature::new(state("[features.web_fetch]\nenabled = true\n"));
    let mut frames = connected(&feature);
    for url in [
        "http://127.0.0.1/",
        "http://[::1]/",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/",
        "http://[::ffff:127.0.0.1]/",
        "http://localhost/",
        "file:///etc/passwd",
    ] {
        feature.page_frame(fetch(url)).unwrap();
        let BridgeFrame::WebFetched {
            ok,
            body_b64,
            error,
            ..
        } = next(&mut frames).await
        else {
            panic!("expected web.fetched");
        };
        assert!(!ok && body_b64.is_none(), "{url}");
        assert!(error.unwrap().contains("only"), "{url}");
    }
}

#[tokio::test]
async fn open_url_takes_web_addresses_only() {
    let feature = OptionalFeature::new(state("[features.open_url]\nenabled = true\n"));
    let mut frames = connected(&feature);
    for url in ["file:///etc/passwd", "javascript:alert(1)", "-a Calculator"] {
        feature.page_frame(open_url(url)).unwrap();
        assert_eq!(error_code(&mut frames).await, "invalid", "{url}");
    }
}

#[tokio::test]
async fn file_read_stays_inside_the_roots() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().join("root");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("in.txt"), "hi").unwrap();
    let outside = folder.path().join("out.txt");
    std::fs::write(&outside, "secret").unwrap();
    let features = format!(
        "[features.file_read]\nenabled = true\nroots = ['{}']\n",
        root.display()
    );
    let feature = OptionalFeature::new(state(&features));
    let mut frames = connected(&feature);

    feature.page_frame(read(&root.join("in.txt"))).unwrap();
    let BridgeFrame::FsReadResult {
        ok,
        body_b64,
        size_bytes,
        ..
    } = next(&mut frames).await
    else {
        panic!("expected fs.read_result");
    };
    assert!(ok);
    assert_eq!(body_b64.as_deref(), Some("aGk="));
    assert_eq!(size_bytes, Some(2));

    let refused = [outside.clone(), root.join("../out.txt"), root.clone()];
    #[cfg(unix)]
    let mut refused = Vec::from(refused);
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        refused.push(root.join("link"));
    }
    for path in refused {
        feature.page_frame(read(&path)).unwrap();
        let BridgeFrame::FsReadResult { ok, body_b64, .. } = next(&mut frames).await else {
            panic!("expected fs.read_result");
        };
        assert!(!ok && body_b64.is_none(), "{}", path.display());
    }
}
