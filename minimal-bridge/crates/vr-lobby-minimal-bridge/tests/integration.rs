//! The whole bridge as it runs, with all five features, a page, an agent on `/mcp` and a second
//! bridge behind one of its `ws` endpoints.
#![cfg(unix)]
#![expect(clippy::unwrap_used, reason = "the helpers of a test fail it too")]

use std::fs;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use vr_lobby_minimal_bridge::contracts::{
    BridgeState, Secret, SecretRef, SecretResolver, StreamRegistry, VideoWsRegistry,
};
use vr_lobby_minimal_bridge::{config, http, tls};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789a";
const REMOTE_TOKEN: &str = "zyxwvutsrqponmlkjihgfedcba9876543210ZYXWVUT";
const ORIGIN: &str = "https://lobby.example";
const SIDECAR: &str = env!("CARGO_BIN_EXE_moonlight_mock_sidecar");
const WAIT: Duration = Duration::from_secs(15);

/// The one secret of these configurations: the second bridge's token.
struct RemoteSecret;

impl SecretResolver for RemoteSecret {
    fn env_secret_names(&self) -> Vec<String> {
        Vec::new()
    }

    fn resolve(&self, _reference: &SecretRef) -> anyhow::Result<Secret> {
        Ok(Secret::new(REMOTE_TOKEN))
    }
}

/// Serves the whole bridge for `text` on a port of its own.
async fn bridge(folder: &tempfile::TempDir, text: &str, token: &str) -> SocketAddr {
    let path = folder.path().join("config.toml");
    fs::write(&path, format!("schema_version = 1\n{text}")).unwrap();
    let config = config::load(&path).unwrap();
    let listener = TcpListener::bind(config.server.bind).await.unwrap();
    let address = SocketAddr::from(([127, 0, 0, 1], listener.local_addr().unwrap().port()));
    let state = BridgeState {
        config: Arc::new(config),
        secrets: Arc::new(RemoteSecret),
        streams: Arc::new(StreamRegistry::default()),
        video_sockets: Arc::new(VideoWsRegistry::default()),
    };
    let token = Secret::new(token);
    tokio::spawn(http::run_on(listener, state, token, None, "bridge".into()));
    address
}

/// A WebSocket as the page's browser opens it.
struct Socket(WebSocketStream<MaybeTlsStream<TcpStream>>);

impl Socket {
    async fn open(address: SocketAddr, path: &str, bearer: bool) -> Self {
        let mut request = format!("ws://{address}{path}")
            .into_client_request()
            .unwrap();
        let headers = request.headers_mut();
        headers.insert("origin", HeaderValue::from_static(ORIGIN));
        let protocols = format!("token, {TOKEN}").parse().unwrap();
        headers.insert("sec-websocket-protocol", protocols);
        if bearer {
            let value = format!("Bearer {TOKEN}").parse().unwrap();
            headers.insert("authorization", value);
        }
        let (socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
        assert_eq!(response.headers()["sec-websocket-protocol"], "token");
        Self(socket)
    }

    /// The page's control socket, past its handshake.
    async fn page(address: SocketAddr) -> (Self, Value) {
        let mut socket = Self::open(address, "/minimal/v1", true).await;
        socket.say(hello()).await;
        let welcome = socket.until("welcome").await;
        let manifest = welcome["manifest"].clone();
        (socket, manifest)
    }

    async fn say(&mut self, frame: Value) {
        self.0.send(Message::text(frame.to_string())).await.unwrap();
    }

    async fn message(&mut self) -> Message {
        let next = timeout(WAIT, self.0.next()).await;
        next.expect("a message in time")
            .expect("an open socket")
            .unwrap()
    }

    /// The next frame of this type; an `error` that was not asked for fails the test.
    async fn until(&mut self, kind: &str) -> Value {
        loop {
            let text = self.message().await.into_text().unwrap();
            let frame: Value = serde_json::from_str(&text).unwrap();
            if frame["type"] == kind {
                return frame;
            }
            assert_ne!(frame["type"], "error", "waiting for {kind}: {frame}");
        }
    }

    async fn ask(&mut self, frame: Value, answer: &str) -> Value {
        self.say(frame).await;
        self.until(answer).await
    }
}

fn hello() -> Value {
    json!({ "type": "hello", "protocol": "minimal", "version": 1 })
}

async fn http_stand_in() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router =
        axum::Router::new().route("/say", axum::routing::post(|body: String| async { body }));
    tokio::spawn(async move { axum::serve(listener, router).await });
    address
}

struct Setup {
    address: SocketAddr,
    folder: tempfile::TempDir,
    _remote_folder: tempfile::TempDir,
}

async fn setup() -> Setup {
    let remote_folder = tempfile::tempdir().unwrap();
    let remote = bridge(
        &remote_folder,
        "[server]\nbind = \"127.0.0.1:0\"\norigins = []\nallow_no_origin = true\n",
        REMOTE_TOKEN,
    )
    .await;
    let stand_in = http_stand_in().await;
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().join("files");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("note.txt"), "inside").unwrap();
    fs::write(folder.path().join("outside.txt"), "outside").unwrap();
    let text = format!(
        r#"[server]
bind = "127.0.0.1:0"
origins = ["{ORIGIN}"]
[features.mcp_ingress]
enabled = true
[[features.executables]]
id = "echo"
kind = "stdio-lines"
command = '''sh -c 'while read line; do echo "got:$line"; done' '''
[[features.endpoints]]
id = "say"
protocol = "http"
url = "http://{stand_in}/say"
[[features.endpoints]]
id = "second"
protocol = "ws"
url = "ws://{remote}/minimal/v1"
secret_ref = "env:REMOTE_BRIDGE_TOKEN"
auth = "bearer"
[features.video]
enabled = true
executable = "{SIDECAR}"
[[features.video.sources]]
id = "view"
host = "view.local"
[features.web_fetch]
enabled = true
[features.file_read]
enabled = true
roots = ["{root}"]
"#,
        root = root.display()
    );
    let address = bridge(&folder, &text, TOKEN).await;
    Setup {
        address,
        folder,
        _remote_folder: remote_folder,
    }
}

#[tokio::test]
async fn a_process_outlives_the_page_and_is_taken_up_again() {
    let setup = setup().await;
    let (mut page, manifest) = Socket::page(setup.address).await;
    assert_eq!(manifest["executables"][0]["id"], "echo");
    let spawn = json!({ "type": "exec.spawn", "req_id": 1, "id": "echo" });
    let spawned = page.ask(spawn, "exec.spawned").await;
    let handle = spawned["handle_id"].clone();
    page.say(json!({ "type": "exec.write", "handle_id": handle, "line": "one" }))
        .await;
    assert_eq!(page.until("exec.stdout").await["line"], "got:one");
    page.0.close(None).await.unwrap();
    while page.0.next().await.is_some() {}

    let (mut page, _) = Socket::page(setup.address).await;
    let list = json!({ "type": "exec.list", "req_id": 2 });
    let listed = page.ask(list, "exec.listed").await;
    assert_eq!(listed["handles"][0]["handle_id"], handle);
    let attach = json!({ "type": "exec.attach", "req_id": 3, "handle_id": handle });
    page.ask(attach, "exec.attached").await;
    assert_eq!(page.until("exec.stdout").await["line"], "got:one");
    page.say(json!({ "type": "exec.close", "handle_id": handle }))
        .await;
    page.until("exec.exited").await;
}

#[tokio::test]
async fn an_agent_is_answered_by_the_page_even_with_the_largest_message() {
    let setup = setup().await;
    let (mut page, manifest) = Socket::page(setup.address).await;
    let url = manifest["mcp_ingress"]["url"].as_str().unwrap().to_owned();
    assert_eq!(url, format!("http://{}/mcp", setup.address));
    let client = tls::direct_client().build().unwrap();
    let request = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });
    let posted = client.post(&url).body(request.to_string()).send();
    let posted = tokio::spawn(posted);
    page.until("mcp.session_open").await;
    let call = page.until("mcp.request").await;
    assert_eq!(call["payload"], request);
    // As large as a POST may be: the envelope around it must still fit a frame.
    let large = "x".repeat(8 * 1024 * 1024);
    let answer = json!({ "type": "mcp.response", "call_id": call["call_id"], "payload": large });
    page.say(answer).await;
    let response = timeout(WAIT, posted).await.unwrap().unwrap().unwrap();
    let body: Value = serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
    assert_eq!(body.as_str().map(str::len), Some(large.len()));
}

#[tokio::test]
async fn mcp_has_a_plain_loopback_address_where_the_bridge_listens_to_the_network() {
    let folder = tempfile::tempdir().unwrap();
    let text = format!(
        "[server]\nbind = \"0.0.0.0:0\"\norigins = [\"{ORIGIN}\"]\n\
         [features.mcp_ingress]\nenabled = true\n"
    );
    let address = bridge(&folder, &text, TOKEN).await;
    let (mut page, manifest) = Socket::page(address).await;
    let url = manifest["mcp_ingress"]["url"].as_str().unwrap().to_owned();
    assert!(
        url.starts_with("http://127.0.0.1:") && url.ends_with("/mcp"),
        "{url}"
    );
    assert_ne!(url, format!("http://{address}/mcp"));
    let client = tls::direct_client().build().unwrap();
    let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    let response = client
        .post(&url)
        .body(note.to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 202);
    assert_eq!(page.until("mcp.notify").await["payload"], note);
}

#[tokio::test]
async fn endpoints_reach_a_server_and_a_second_bridge() {
    let setup = setup().await;
    let (mut page, _) = Socket::page(setup.address).await;
    let request = json!({
        "type": "http.request", "req_id": 1, "id": "say", "method": "POST",
        "body_b64": BASE64.encode("hi"),
    });
    let response = page.ask(request, "http.response").await;
    assert_eq!(response["status"], 200);
    assert_eq!(response["body_b64"], BASE64.encode("hi"));

    let open = json!({
        "type": "stream.open", "req_id": 2, "id": "second",
        "subprotocols": ["token", REMOTE_TOKEN],
    });
    let opened = page.ask(open, "stream.opened").await;
    let id = opened["stream_id"].as_str().unwrap();
    let path = format!("/minimal/v1/stream/{id}");
    let mut tunnel = Socket::open(setup.address, &path, false).await;
    tunnel.say(hello()).await;
    let welcome = tunnel.until("welcome").await;
    assert_eq!(welcome["manifest"]["features"]["file_read"], false);
    let list = json!({ "type": "exec.list", "req_id": 7 });
    assert_eq!(tunnel.ask(list, "exec.listed").await["req_id"], 7);
}

#[tokio::test]
async fn files_inside_the_roots_and_no_private_addresses() {
    let setup = setup().await;
    let (mut page, _) = Socket::page(setup.address).await;
    let root = setup.folder.path().join("files");
    let absolute = root.join("note.txt").display().to_string();
    let outside = setup
        .folder
        .path()
        .join("outside.txt")
        .display()
        .to_string();
    for (path, ok) in [
        ("note.txt", true),
        (absolute.as_str(), true),
        ("../outside.txt", false),
        (outside.as_str(), false),
        ("missing.txt", false),
    ] {
        let read = json!({ "type": "fs.read", "req_id": 1, "path": path });
        let result = page.ask(read, "fs.read_result").await;
        assert_eq!(result["ok"], ok, "{path}: {result}");
        if ok {
            assert_eq!(result["body_b64"], BASE64.encode("inside"));
        }
    }
    let url = format!("http://{}/say", setup.address);
    let fetch = json!({ "type": "web.fetch", "req_id": 2, "url": url });
    let fetched = page.ask(fetch, "web.fetched").await;
    assert_eq!(fetched["error"], "only public addresses can be fetched");
}

#[tokio::test]
async fn a_video_source_is_watched_and_not_controlled() {
    let setup = setup().await;
    let (mut page, _) = Socket::page(setup.address).await;
    page.say(json!({
        "type": "video.start", "source_id": "view", "width": 640, "height": 360,
        "fps": 30, "bitrate_kbps": 2000, "app": "Desktop",
    }))
    .await;
    let (mut offered, mut live) = (false, false);
    while !(offered && live) {
        let text = page.message().await.into_text().unwrap();
        let frame: Value = serde_json::from_str(&text).unwrap();
        assert_ne!(frame["type"], "error", "{frame}");
        offered |= frame["type"] == "video.offer";
        live |= frame["state"] == "live";
    }
    let pointer = json!({
        "type": "video.pointer", "source_id": "view",
        "input": { "action": "move", "u": 0.5, "v": 0.5 },
    });
    assert_eq!(page.ask(pointer, "error").await["code"], "denied");
    let unknown = json!({ "type": "video.stop", "source_id": "none" });
    assert_eq!(page.ask(unknown, "error").await["code"], "unknown_id");
    let stop = json!({ "type": "video.stop", "source_id": "view" });
    assert_eq!(page.ask(stop, "video.state").await["state"], "idle");
}
