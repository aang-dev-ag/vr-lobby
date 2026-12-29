//! A node on a free port, and a stand-in for the lobby page.
#![allow(dead_code)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use rmcp::RoleClient;
use rmcp::model::{CallToolRequestParams, CallToolResult, InitializeRequestParams};
use rmcp::service::RunningService;
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use vr_lobby_bridge::http::{self, Node, NodeOptions};
use vr_lobby_bridge::hub::Hub;
use vr_lobby_bridge::secrets::Secret;
use vr_lobby_bridge::stt::SttRouter;

pub const TOKEN: &str = "test-token-0123456789-0123456789-abcdef";
pub const ORIGIN: &str = "http://localhost:5173";
pub const PNG: &[u8] = b"\x89PNG\r\n\x1a\nnot really";

pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
pub type Client = RunningService<RoleClient, InitializeRequestParams>;

pub async fn start() -> Node {
    start_with(None).await
}

/// A node whose speech goes to `stt`.
pub async fn start_with(stt: Option<Arc<SttRouter>>) -> Node {
    http::start(
        Arc::new(Hub::default()),
        NodeOptions {
            bind: "127.0.0.1:0".parse().unwrap(),
            token: Secret::new(TOKEN),
            origins: vec![ORIGIN.into()],
            tls: None,
            video: None,
            allow_native_client: false,
            stt,
        },
    )
    .await
    .unwrap()
}

pub fn mcp_url(node: &Node) -> String {
    format!("http://127.0.0.1:{}/mcp", node.addr.port())
}

pub async fn connect_page(
    node: &Node,
    token: &str,
    origin: Option<&str>,
) -> Result<Socket, String> {
    connect_page_at(node.addr.port(), token, origin).await
}

pub async fn connect_page_at(
    port: u16,
    token: &str,
    origin: Option<&str>,
) -> Result<Socket, String> {
    let url = format!("ws://127.0.0.1:{port}/v2/page?token={token}");
    let mut request = url.into_client_request().unwrap();
    if let Some(origin) = origin {
        request
            .headers_mut()
            .insert("Origin", origin.parse().unwrap());
    }
    tokio_tungstenite::connect_async(request)
        .await
        .map(|(socket, _)| socket)
        .map_err(|e| e.to_string())
}

pub async fn send(socket: &mut Socket, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

/// The next frame, or the close code as `{"closed": code}`.
pub async fn next(socket: &mut Socket) -> Value {
    loop {
        let message = tokio::time::timeout(Duration::from_secs(10), socket.next())
            .await
            .expect("a frame within 10 s");
        match message {
            Some(Ok(Message::Text(text))) => return serde_json::from_str(&text).unwrap(),
            Some(Ok(Message::Close(frame))) => {
                return json!({ "closed": frame.map(|f| u16::from(f.code)) });
            }
            Some(Ok(_)) => {}
            Some(Err(_)) | None => return json!({ "closed": null }),
        }
    }
}

pub fn hello() -> Value {
    json!({ "type": "sys.hello", "protocol_version": 2, "client_kind": "web" })
}

/// What the page answers an op with.
fn answer(op: &str, args: &Value) -> Result<Value, (&'static str, &'static str)> {
    Ok(match op {
        "spawn" => json!({ "entity": args["spec"] }),
        "get" => json!({ "local_peer_id": 0, "entities": [], "engines": ["none", "simple"] }),
        "screenshot" => {
            json!({ "mime": "image/jpeg", "data_b64": "aGk=", "width": args["width"], "height": 576, "view": args["view"] })
        }
        "ui_screenshot" => {
            json!({ "mime": "image/png", "data_b64": "aGk=", "width": args["width"], "height": 100 })
        }
        "asset_put" => json!({ "hash": "ab".repeat(32), "size": 1 }),
        "remove" if args["id"] == "missing" => return Err(("not_found", "no entity of that id")),
        _ => json!({}),
    })
}

/// A connected page that answers every op and keeps what it was sent.
pub struct FakePage {
    pub ops: Arc<Mutex<Vec<(String, Value)>>>,
    /// Every frame that is not an op.
    pub frames: mpsc::UnboundedReceiver<Value>,
    pub out: mpsc::UnboundedSender<Value>,
}

impl FakePage {
    pub async fn connect(node: &Node) -> Self {
        Self::connect_at(node.addr.port(), TOKEN).await
    }

    pub async fn connect_at(port: u16, token: &str) -> Self {
        let mut socket = connect_page_at(port, token, Some(ORIGIN)).await.unwrap();
        send(&mut socket, hello()).await;
        assert_eq!(next(&mut socket).await["type"], "sys.welcome");
        let ops: Arc<Mutex<Vec<(String, Value)>>> = Arc::default();
        let (frames_tx, frames) = mpsc::unbounded_channel();
        let (out, mut out_rx) = mpsc::unbounded_channel::<Value>();
        let seen = ops.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    message = socket.next() => {
                        let Some(Ok(Message::Text(text))) = message else { break };
                        let frame: Value = serde_json::from_str(&text).unwrap();
                        if frame["type"] != "sys.op" {
                            let _ = frames_tx.send(frame);
                            continue;
                        }
                        let op = frame["op"].as_str().unwrap().to_owned();
                        seen.lock().unwrap().push((op.clone(), frame["args"].clone()));
                        let reply = match answer(&op, &frame["args"]) {
                            Ok(result) => json!({ "type": "sys.result", "id": frame["id"], "ok": true, "result": result }),
                            Err((code, message)) => json!({ "type": "sys.result", "id": frame["id"], "ok": false, "error": { "code": code, "message": message } }),
                        };
                        send(&mut socket, reply).await;
                    }
                    Some(value) = out_rx.recv() => send(&mut socket, value).await,
                }
            }
        });
        Self { ops, frames, out }
    }

    /// The next frame of this type.
    pub async fn frame(&mut self, kind: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let frame = self.frames.recv().await.expect("the page is connected");
                if frame["type"] == kind {
                    return frame;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no {kind} frame"))
    }

    pub fn op_names(&self) -> Vec<String> {
        self.ops
            .lock()
            .unwrap()
            .iter()
            .map(|(n, _)| n.clone())
            .collect()
    }

    pub fn send(&self, message: Value) {
        self.out.send(message).unwrap();
    }

    pub fn request(&self, text: &str) {
        self.out
            .send(json!({ "type": "acp.request", "request": { "text": text, "peer_id": 0, "at_ms": 1 } }))
            .unwrap();
    }
}

pub async fn mcp_client(url: &str) -> Client {
    vr_lobby_bridge::run_example::connect(url).await.unwrap()
}

pub async fn call(client: &Client, tool: &str, args: Value) -> CallToolResult {
    client
        .call_tool(
            CallToolRequestParams::new(tool.to_owned())
                .with_arguments(args.as_object().unwrap().clone()),
        )
        .await
        .unwrap()
}

pub fn text(result: &CallToolResult) -> String {
    result
        .content
        .iter()
        .filter_map(|c| c.as_text().map(|t| t.text.clone()))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The text of a call that has to succeed, as JSON.
pub async fn ok(client: &Client, tool: &str, args: Value) -> Value {
    let result = call(client, tool, args).await;
    assert_ne!(result.is_error, Some(true), "{tool}: {}", text(&result));
    serde_json::from_str(&text(&result)).unwrap_or(Value::Null)
}

/// Waits until `condition` holds.
pub async fn until(mut condition: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("within 10 s");
}
