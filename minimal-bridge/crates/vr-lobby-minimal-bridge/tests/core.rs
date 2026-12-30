//! The core of the bridge: configuration, secrets, the guards and the server. Every test has a
//! folder and a port of its own, and changes no environment.

#![expect(clippy::unwrap_used, reason = "the helpers of a test fail it too")]

use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{Message as ServerMessage, WebSocket};
use futures_util::future::BoxFuture;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::client::Request;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use vr_lobby_minimal_bridge::config::{self, build_manifest};
use vr_lobby_minimal_bridge::contracts::*;
use vr_lobby_minimal_bridge::http::{self, Features};
use vr_lobby_minimal_bridge::secrets::{self, HostSecrets};
use vr_lobby_minimal_bridge::{security, tls};
use vr_lobby_minimal_bridge_proto::{BridgeFrame, PageFrame};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789a";
const ORIGIN: &str = "https://lobby.example";
const HEAD: &str = r#"
schema_version = 1
[server]
bind = "127.0.0.1:0"
origins = ["https://lobby.example/vr-lobby/"]
"#;

fn load(text: &str) -> anyhow::Result<Config> {
    let folder = tempfile::tempdir()?;
    let path = folder.path().join("config.toml");
    fs::write(&path, text)?;
    config::load(&path)
}

fn refusal(extra: &str) -> String {
    format!("{:#}", load(&format!("{HEAD}{extra}")).unwrap_err())
}

#[test]
fn a_full_configuration_loads_and_its_manifest_names_no_url() {
    let config = load(&format!(
        r#"{HEAD}
[features.mcp_ingress]
enabled = true
[[features.executables]]
id = "agent"
kind = "stdio-lines"
command = "agent --acp"
cwd = "~/work"
env_secrets = {{ KEY = "env:ZED_KEY" }}
[[features.endpoints]]
id = "stt"
protocol = "ws"
url = "wss://stt.example/v1"
secret_ref = "env:A_KEY"
auth = "token"
[[features.endpoints]]
id = "tts"
protocol = "tcp"
url = "tcp://127.0.0.1:10200"
[features.video]
enabled = true
executable = "vr-lobby-moonlight"
[[features.video.sources]]
id = "laptop"
host = "laptop.local"
control = true
[features.open_url]
enabled = true
"#
    ))
    .unwrap();
    assert!(
        config
            .features
            .video
            .identities_dir
            .as_ref()
            .unwrap()
            .is_absolute()
    );
    let cwd = config.features.executables[0].cwd.clone().unwrap();
    assert!(!cwd.starts_with('~'));

    let secrets = HostSecrets::for_config(&config);
    assert_eq!(secrets.env_secret_names(), ["A_KEY", "ZED_KEY"]);

    let local = "0.0.0.0:47815".parse().unwrap();
    let manifest = build_manifest(&config, &local, Path::new("/bin/bridge"));
    let ingress = manifest.mcp_ingress.as_ref().unwrap();
    assert_eq!(ingress.url, "http://127.0.0.1:47815/mcp");
    assert_eq!(ingress.mcp_stdio, "/bin/bridge");
    assert!(manifest.video[0].control && manifest.features.open_url);
    let text = serde_json::to_string(&manifest).unwrap();
    for hidden in ["stt.example", "laptop.local", "--acp", "A_KEY", "10200"] {
        assert!(!text.contains(hidden), "{hidden}");
    }
}

#[test]
fn a_wrong_configuration_is_refused_without_repeating_secrets() {
    assert!(refusal("surprise = 1").contains("surprise"));
    let inline = refusal(
        "[[features.endpoints]]\nid = \"a\"\nprotocol = \"http\"\nurl = \"http://h\"\nsecret_ref = \"hunter2\"",
    );
    assert!(
        inline.contains("never written inline") && !inline.contains("hunter2"),
        "{inline}"
    );
    assert!(!refusal("x = \"hunter2").contains("hunter2"));
    let endpoint = |protocol: &str, url: &str, rest: &str| {
        format!(
            "[[features.endpoints]]\nid = \"a\"\nprotocol = \"{protocol}\"\nurl = \"{url}\"\n{rest}"
        )
    };
    for wrong in [
        endpoint("http", "ws://h", ""),
        endpoint("ws", "https://h", ""),
        endpoint("tcp", "tcp://h", ""),
        endpoint("http", "http://user:pw@h", ""),
        endpoint("http", "http://h", "auth = \"bearer\""),
        endpoint("http", "http://h", "secret_ref = \"env:K\""),
        endpoint("http", "http://h", "") + &endpoint("http", "http://i", ""),
        "[features.file_read]\nenabled = true".to_owned(),
        "[features.file_read]\nenabled = true\nroots = [\"relative\"]".to_owned(),
        "[features.video]\nenabled = true".to_owned(),
    ] {
        assert!(load(&format!("{HEAD}{wrong}")).is_err(), "{wrong}");
    }
    for wrong in [
        HEAD.replace("schema_version = 1", "schema_version = 2"),
        HEAD.replace(
            "origins = [\"https://lobby.example/vr-lobby/\"]",
            "origins = []",
        ),
        format!("{HEAD}tls_cert = \"cert.pem\""),
    ] {
        assert!(load(&wrong).is_err(), "{wrong}");
    }
}

#[test]
fn the_starter_configuration_loads_and_is_not_overwritten() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("new/config.toml");
    config::init(&path).unwrap();
    config::load(&path).unwrap();
    assert!(config::init(&path).is_err());
}

#[test]
fn the_pairing_token_and_file_secrets() {
    let folder = tempfile::tempdir().unwrap();
    let token = secrets::pairing_token(folder.path()).unwrap();
    assert_eq!(token.expose().len(), 43);
    assert_eq!(
        secrets::pairing_token(folder.path()).unwrap().expose(),
        token.expose()
    );
    assert!(secrets::store_pairing_token(folder.path(), &Secret::new("short")).is_err());
    assert_eq!(format!("{token:?}"), "[redacted]");

    let path = folder.path().join("key");
    let reference = SecretRef::File(path.clone());
    secrets::store(&reference, &Secret::new("hunter2")).unwrap();
    let resolver = HostSecrets::default();
    assert_eq!(resolver.resolve(&reference).unwrap().expose(), "hunter2");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let error = resolver.resolve(&reference).unwrap_err();
        assert!(error.to_string().contains("chmod 600"));
    }
    assert!(secrets::store(&SecretRef::Env("X".into()), &Secret::new("a")).is_err());
}

#[test]
fn hosts_and_origins() {
    let loopback: SocketAddr = "127.0.0.1:1".parse().unwrap();
    for host in ["127.0.0.1:1", "localhost", "[::1]:47815"] {
        assert!(security::host_allowed(loopback, Some(host)), "{host}");
    }
    for host in [None, Some("evil.example"), Some("127.0.0.1.evil.example:1")] {
        assert!(!security::host_allowed(loopback, host), "{host:?}");
    }
    assert!(security::host_allowed(
        "0.0.0.0:1".parse().unwrap(),
        Some("any.example")
    ));
}

/// Records what reaches the features, and refuses `exec` frames.
#[derive(Default)]
struct Recorder {
    events: Mutex<Vec<String>>,
    sink: Mutex<Option<FrameSink>>,
}

struct Seam(&'static str, Arc<Recorder>);

impl Seam {
    fn note(&self, what: &str) {
        self.1
            .events
            .lock()
            .unwrap()
            .push(format!("{} {what}", self.0));
    }
}

impl FeatureSeam for Seam {
    fn page_connected(&self, sink: FrameSink) {
        *self.1.sink.lock().unwrap() = Some(sink);
        self.note("connected");
    }

    fn page_frame(&self, _frame: PageFrame) -> anyhow::Result<()> {
        self.note("frame");
        anyhow::ensure!(self.0 != "exec", "no such program");
        Ok(())
    }

    fn page_disconnected(&self) {
        self.note("disconnected");
    }
}

struct Echo;

impl StreamTarget for Echo {
    fn run(self: Box<Self>, mut socket: WebSocket) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            if let Some(Ok(message)) = socket.recv().await {
                let _ = socket.send(message).await;
            }
        })
    }
}

impl VideoSocketHandler for Echo {
    fn accept(self: Arc<Self>, mut socket: WebSocket) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let _ = socket.send(ServerMessage::Text("config".into())).await;
        })
    }
}

struct Bridge {
    address: SocketAddr,
    state: BridgeState,
    recorder: Arc<Recorder>,
}

async fn start(config: Config, acceptor: Option<tokio_rustls::TlsAcceptor>) -> Bridge {
    let state = BridgeState {
        secrets: Arc::new(HostSecrets::for_config(&config)),
        config: Arc::new(config),
        streams: Arc::default(),
        video_sockets: Arc::default(),
    };
    let recorder = Arc::new(Recorder::default());
    let seam = |name| Arc::new(Seam(name, recorder.clone()));
    let features = Features {
        exec: seam("exec"),
        mcp: seam("mcp"),
        mcp_router: axum::Router::new(),
        endpoints: seam("endpoints"),
        optional: seam("optional"),
        video: seam("video"),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = http::router(
        state.clone(),
        features,
        Secret::new(TOKEN),
        address,
        PathBuf::from("bridge"),
    );
    tokio::spawn(http::serve_on(listener, router, acceptor));
    Bridge {
        address,
        state,
        recorder,
    }
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn request(url: String, headers: &[(&'static str, &str)]) -> Request {
    let mut request = url.into_client_request().unwrap();
    for (name, value) in headers {
        let value = HeaderValue::from_str(value).unwrap();
        request.headers_mut().insert(*name, value);
    }
    request
}

/// Opens a socket with these headers, or gives the status that refused it.
async fn open(
    bridge: &Bridge,
    path: &str,
    headers: &[(&'static str, &str)],
) -> Result<Socket, u16> {
    let request = request(format!("ws://{}{path}", bridge.address), headers);
    match tokio_tungstenite::connect_async(request).await {
        Ok((socket, _)) => Ok(socket),
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            Err(response.status().as_u16())
        }
        Err(error) => panic!("{error}"),
    }
}

/// Opens a socket as the lobby page does.
async fn as_page(bridge: &Bridge, path: &str) -> Result<Socket, u16> {
    let protocols = format!("token, {TOKEN}");
    let headers = [
        ("origin", ORIGIN),
        ("sec-websocket-protocol", protocols.as_str()),
    ];
    open(bridge, path, &headers).await
}

async fn page_socket(bridge: &Bridge, path: &str) -> Socket {
    as_page(bridge, path).await.unwrap()
}

async fn next(socket: &mut Socket) -> Message {
    let message = tokio::time::timeout(Duration::from_secs(5), socket.next());
    message.await.unwrap().unwrap().unwrap()
}

async fn frame(socket: &mut Socket) -> Value {
    serde_json::from_str(next(socket).await.to_text().unwrap()).unwrap()
}

async fn close_code(socket: &mut Socket) -> u16 {
    match next(socket).await {
        Message::Close(Some(close)) => close.code.into(),
        other => panic!("{other:?}"),
    }
}

async fn say(socket: &mut Socket, value: Value) {
    socket.send(Message::text(value.to_string())).await.unwrap();
}

async fn connect(bridge: &Bridge) -> (Socket, Value) {
    let mut socket = page_socket(bridge, "/minimal/v1").await;
    say(
        &mut socket,
        json!({"type": "hello", "protocol": "minimal", "version": 7, "new": 1}),
    )
    .await;
    let welcome = frame(&mut socket).await;
    (socket, welcome)
}

#[tokio::test]
async fn who_may_connect() {
    let bridge = start(load(HEAD).unwrap(), None).await;
    let good = format!("token, {TOKEN}");
    let bearer = format!("Bearer {TOKEN}");
    let page = "/minimal/v1";
    let mut wrong = open(
        &bridge,
        page,
        &[("origin", ORIGIN), ("sec-websocket-protocol", "token, no")],
    )
    .await
    .unwrap();
    assert_eq!(close_code(&mut wrong).await, 4401);
    let mut without = open(&bridge, page, &[("origin", ORIGIN)]).await.unwrap();
    assert_eq!(close_code(&mut without).await, 4401);
    for (headers, status) in [
        (vec![], 401),
        (vec![("authorization", "Bearer no")], 401),
        (vec![("authorization", bearer.as_str())], 403),
        (
            vec![
                ("origin", "https://evil.example"),
                ("sec-websocket-protocol", good.as_str()),
            ],
            403,
        ),
        (
            vec![
                ("host", "evil.example"),
                ("origin", ORIGIN),
                ("sec-websocket-protocol", good.as_str()),
            ],
            403,
        ),
    ] {
        let refused = open(&bridge, page, &headers).await.map(|_| ());
        assert_eq!(refused, Err(status), "{headers:?}");
    }
    assert!(bridge.recorder.events.lock().unwrap().is_empty());

    let other = start(
        load(&format!("{HEAD}allow_no_origin = true")).unwrap(),
        None,
    )
    .await;
    open(&other, page, &[("authorization", bearer.as_str())])
        .await
        .unwrap();
}

#[tokio::test]
async fn the_handshake_the_routing_and_one_page_at_a_time() {
    let bridge = start(load(HEAD).unwrap(), None).await;
    for first in [
        json!({"type": "hello", "protocol": "other", "version": 1}),
        json!({"type": "hello", "protocol": "minimal", "version": 0}),
        json!({"type": "exec.list", "req_id": 1}),
    ] {
        let mut socket = page_socket(&bridge, "/minimal/v1").await;
        say(&mut socket, first).await;
        assert_eq!(close_code(&mut socket).await, 4400);
    }

    let (mut first, welcome) = connect(&bridge).await;
    assert_eq!(welcome["type"], "welcome");
    assert_eq!(welcome["version"], 2);
    assert_eq!(welcome["manifest"]["features"]["web_fetch"], false);

    say(&mut first, json!({"type": "exec.list", "req_id": 4})).await;
    let error = frame(&mut first).await;
    assert_eq!(error["req_id"], 4);
    assert_eq!(error["code"], "failed");
    assert_eq!(error["message"], "no such program");
    say(&mut first, json!({"type": "nonsense", "req_id": 5})).await;
    assert_eq!(frame(&mut first).await["code"], "invalid");
    for message in [
        json!({"type": "mcp.response", "call_id": 1, "payload": {}}),
        json!({"type": "stream.close", "stream_id": "x"}),
        json!({"type": "url.open", "req_id": 1, "url": "https://a.example"}),
        json!({"type": "video.stop", "source_id": "x"}),
    ] {
        say(&mut first, message).await;
    }
    // Answered, so all before it has been handed on.
    say(&mut first, json!({"type": "exec.list", "req_id": 6})).await;
    assert_eq!(frame(&mut first).await["req_id"], 6);
    for name in ["mcp", "endpoints", "optional", "video"] {
        let events = bridge.recorder.events.lock().unwrap();
        assert!(events.contains(&format!("{name} frame")), "{name}");
    }
    let sink = bridge.recorder.sink.lock().unwrap().clone().unwrap();
    let opened = BridgeFrame::UrlOpened { req_id: 9 };
    sink.send(opened).await.unwrap();
    assert_eq!(frame(&mut first).await["type"], "url.opened");

    let ticket = bridge.state.streams.register(Box::new(Echo)).unwrap();
    bridge.recorder.events.lock().unwrap().clear();
    let (mut second, _) = connect(&bridge).await;
    assert_eq!(close_code(&mut first).await, 4409);
    assert!(bridge.state.streams.take(&ticket).is_none());
    say(&mut second, json!({"type": "video.stop", "source_id": "x"})).await;
    second.close(None).await.unwrap();
    while second.next().await.is_some() {}
    tokio::time::sleep(Duration::from_millis(100)).await;
    let events = bridge.recorder.events.lock().unwrap().clone();
    let count = |end: &str| events.iter().filter(|e| e.ends_with(end)).count();
    assert_eq!(count(" connected"), 5);
    assert_eq!(count(" disconnected"), 10);
    assert_eq!(events[0], "exec disconnected");
    assert_eq!(events[5], "exec connected");
}

#[tokio::test]
async fn streams_are_taken_once_and_video_sockets_are_found() {
    let bridge = start(load(HEAD).unwrap(), None).await;
    let id = bridge.state.streams.register(Box::new(Echo)).unwrap();
    let path = format!("/minimal/v1/stream/{id}");
    let mut wrong = open(&bridge, &path, &[("origin", ORIGIN)]).await.unwrap();
    assert_eq!(close_code(&mut wrong).await, 4401);
    let mut socket = page_socket(&bridge, &path).await;
    socket.send(Message::binary(vec![1, 2, 3])).await.unwrap();
    assert_eq!(next(&mut socket).await.into_data().as_ref(), [1, 2, 3]);
    assert_eq!(as_page(&bridge, &path).await.map(|_| ()), Err(404));

    let unknown = as_page(&bridge, "/minimal/v1/video/laptop").await;
    assert_eq!(unknown.map(|_| ()), Err(404));
    bridge
        .state
        .video_sockets
        .register("laptop", Arc::new(Echo));
    let mut video = page_socket(&bridge, "/minimal/v1/video/laptop").await;
    assert_eq!(next(&mut video).await.to_text().unwrap(), "config");
}

#[tokio::test]
async fn a_configured_certificate_is_served() {
    let folder = tempfile::tempdir().unwrap();
    let made = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
    fs::write(folder.path().join("cert.pem"), made.cert.pem()).unwrap();
    fs::write(
        folder.path().join("key.pem"),
        made.signing_key.serialize_pem(),
    )
    .unwrap();
    let path = folder.path().join("config.toml");
    let text = format!("{HEAD}tls_cert = \"cert.pem\"\ntls_key = \"key.pem\"");
    fs::write(&path, text).unwrap();
    let config = config::load(&path).unwrap();
    tls::ensure_crypto_provider();
    let acceptor = tls::acceptor(&config.server).unwrap();
    let bridge = start(config, acceptor).await;

    let mut roots = rustls::RootCertStore::empty();
    roots.add(made.cert.der().clone()).unwrap();
    let client = rustls::ClientConfig::builder_with_provider(
        rustls::crypto::CryptoProvider::get_default()
            .unwrap()
            .clone(),
    )
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_root_certificates(roots)
    .with_no_client_auth();
    // A connection that never shakes hands must not hold up the next.
    let _idle = TcpStream::connect(bridge.address).await.unwrap();
    let url = format!("wss://localhost:{}/minimal/v1", bridge.address.port());
    let bearer = format!("Bearer {TOKEN}");
    let request = request(url, &[("origin", ORIGIN), ("authorization", &bearer)]);
    let stream = TcpStream::connect(bridge.address).await.unwrap();
    let connector = tokio_tungstenite::Connector::Rustls(Arc::new(client));
    let (mut socket, _) =
        tokio_tungstenite::client_async_tls_with_config(request, stream, None, Some(connector))
            .await
            .unwrap();
    say(
        &mut socket,
        json!({"type": "hello", "protocol": "minimal", "version": 1}),
    )
    .await;
    assert_eq!(frame(&mut socket).await["type"], "welcome");
}
