//! `/mcp` against a real server on a port of its own, with this test as the lobby page.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use reqwest::{Client, Response, StatusCode};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::time::timeout;
use vr_lobby_minimal_bridge::contracts::{
    BridgeState, Config, FeatureSeam, Secret, SecretRef, SecretResolver,
};
use vr_lobby_minimal_bridge::mcp::{MAX_BODY_BYTES, McpFeature, stdio_proxy};
use vr_lobby_minimal_bridge_proto::{BridgeFrame, PageFrame};

const SESSION: &str = "mcp-session-id";
const WAIT: Duration = Duration::from_secs(10);

struct NoSecrets;

impl SecretResolver for NoSecrets {
    fn env_secret_names(&self) -> Vec<String> {
        Vec::new()
    }

    fn resolve(&self, _reference: &SecretRef) -> anyhow::Result<Secret> {
        anyhow::bail!("no secrets here")
    }
}

fn feature(enabled: bool) -> McpFeature {
    let config: Config = serde_json::from_value(json!({
        "schema_version": 1,
        "server": { "bind": "127.0.0.1:0", "origins": [] },
        "features": { "mcp_ingress": { "enabled": enabled } },
    }))
    .expect("a config");
    McpFeature::new(BridgeState {
        config: Arc::new(config),
        secrets: Arc::new(NoSecrets),
        streams: Arc::default(),
        video_sockets: Arc::default(),
    })
}

struct Bridge {
    feature: McpFeature,
    address: SocketAddr,
    url: String,
    client: Client,
}

struct Page(mpsc::Receiver<BridgeFrame>);

impl Page {
    async fn next(&mut self) -> BridgeFrame {
        timeout(WAIT, self.0.recv())
            .await
            .expect("a frame in time")
            .expect("a frame")
    }

    async fn opened(&mut self) -> (String, Option<String>) {
        match self.next().await {
            BridgeFrame::McpSessionOpen { session_id, tag } => (session_id, tag),
            other => panic!("expected mcp.session_open, got {other:?}"),
        }
    }

    async fn request(&mut self) -> (String, u32, Value) {
        match self.next().await {
            BridgeFrame::McpRequest {
                session_id,
                call_id,
                payload,
            } => (session_id, call_id, payload),
            other => panic!("expected mcp.request, got {other:?}"),
        }
    }

    async fn notification(&mut self) -> (String, Value) {
        match self.next().await {
            BridgeFrame::McpNotify {
                session_id,
                payload,
            } => (session_id, payload),
            other => panic!("expected mcp.notify, got {other:?}"),
        }
    }
}

impl Bridge {
    async fn start() -> Self {
        #[expect(deprecated, reason = "ring is the one provider this workspace builds")]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let feature = feature(true);
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
        let address = listener.local_addr().expect("an address");
        let service = feature
            .router()
            .into_make_service_with_connect_info::<SocketAddr>();
        tokio::spawn(async move { axum::serve(listener, service).await });
        Self {
            feature,
            address,
            url: format!("http://{address}/mcp"),
            client: Client::builder().no_proxy().build().expect("a client"),
        }
    }

    fn page(&self) -> Page {
        let (sink, frames) = mpsc::channel(32);
        self.feature.page_connected(sink);
        Page(frames)
    }

    fn answer(&self, call_id: u32, payload: Value) {
        self.feature
            .page_frame(PageFrame::McpResponse { call_id, payload })
            .expect("an answer");
    }

    fn post(&self, session: Option<&str>, body: &Value) -> tokio::task::JoinHandle<Response> {
        let mut request = self.client.post(&self.url).body(body.to_string());
        if let Some(session) = session {
            request = request.header(SESSION, session);
        }
        tokio::spawn(async move { request.send().await.expect("a response") })
    }

    /// A session made by a notification.
    async fn session(&self, page: &mut Page) -> String {
        let response = self.post(None, &note()).await.expect("posted");
        assert_eq!(response.status(), StatusCode::ACCEPTED);
        let (id, _) = page.opened().await;
        page.notification().await;
        id
    }

    /// The status of a request written by hand.
    async fn raw(&self, request: &[u8]) -> u16 {
        let mut socket = TcpStream::connect(self.address).await.expect("connected");
        socket.write_all(request).await.expect("written");
        let mut start = [0u8; 12];
        timeout(WAIT, socket.read_exact(&mut start))
            .await
            .expect("in time")
            .expect("a status line");
        String::from_utf8_lossy(&start[9..])
            .parse()
            .expect("a status")
    }
}

fn call(id: u32) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "any/thing", "params": { "a": [1] } })
}

fn note() -> Value {
    json!({ "jsonrpc": "2.0", "method": "any/notice" })
}

fn session_header(response: &Response) -> String {
    let header = response.headers().get(SESSION).expect("a session id");
    header.to_str().expect("text").to_owned()
}

#[tokio::test]
async fn a_request_goes_to_the_page_and_its_answer_back() {
    let bridge = Bridge::start().await;
    let mut page = bridge.page();
    let posted = bridge.post(None, &call(7));
    let (session, tag) = page.opened().await;
    assert_eq!(tag, None);
    let (of, call_id, payload) = page.request().await;
    assert_eq!((of.as_str(), payload), (session.as_str(), call(7)));
    bridge.answer(call_id, json!({ "id": 7, "result": "done" }));
    let response = posted.await.expect("posted");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(session_header(&response), session);
    assert_eq!(response.headers()["content-type"], "application/json");
    let body = response.text().await.expect("a body");
    assert_eq!(
        serde_json::from_str::<Value>(&body).expect("JSON"),
        json!({ "id": 7, "result": "done" })
    );

    // The same session again, with a batch.
    let batch = json!([note(), call(8)]);
    let posted = bridge.post(Some(&session), &batch);
    let (_, call_id, payload) = page.request().await;
    assert_eq!(payload, batch);
    bridge.answer(call_id, json!([]));
    assert_eq!(posted.await.expect("posted").status(), StatusCode::OK);
}

#[tokio::test]
async fn notifications_and_client_answers_are_accepted_at_once() {
    let bridge = Bridge::start().await;
    let mut page = bridge.page();
    let session = bridge.session(&mut page).await;
    let answer = json!({ "jsonrpc": "2.0", "id": 1, "result": {} });
    for message in [note(), answer] {
        let response = bridge.post(Some(&session), &message).await.expect("posted");
        assert_eq!(response.status(), StatusCode::ACCEPTED);
        assert_eq!(page.notification().await, (session.clone(), message));
    }
}

#[tokio::test]
async fn the_tag_of_the_url_names_the_session() {
    let bridge = Bridge::start().await;
    let mut page = bridge.page();
    let request = bridge.client.post(format!("{}?tag=slot%202", bridge.url));
    let response = request.body(note().to_string()).send().await.expect("sent");
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    assert_eq!(page.opened().await.1.as_deref(), Some("slot 2"));
}

#[tokio::test]
async fn web_pages_and_other_hosts_are_refused() {
    let bridge = Bridge::start().await;
    let mut page = bridge.page();
    for method in ["POST", "GET", "DELETE", "OPTIONS"] {
        for headers in [
            "Host: localhost\r\nOrigin: http://localhost",
            "Host: 127.0.0.1\r\nOrigin: null",
            "Host: example.com:47815",
            "Host: 127.0.0.1\r\nHost: localhost",
        ] {
            let request = format!("{method} /mcp HTTP/1.1\r\n{headers}\r\n\r\n");
            assert_eq!(bridge.raw(request.as_bytes()).await, 403, "{request}");
        }
    }
    assert!(page.0.try_recv().is_err());
}

#[tokio::test]
async fn only_loopback_names_are_a_host() {
    let bridge = Bridge::start().await;
    let status = async |host: &str| {
        let request = format!("GET /mcp HTTP/1.1\r\nHost: {host}\r\n\r\n");
        bridge.raw(request.as_bytes()).await
    };
    // Past the guard, a GET without a session is a bad request.
    for good in [
        "127.0.0.1",
        "127.0.0.1:47815",
        "LocalHost:1",
        "[::1]",
        "[::1]:80",
    ] {
        assert_eq!(status(good).await, 400, "{good}");
    }
    for bad in [
        "127.0.0.1.example.com",
        "localhost.",
        "::1",
        "localhost:x",
        "user@localhost",
    ] {
        assert_eq!(status(bad).await, 403, "{bad}");
    }
}

#[tokio::test]
async fn a_body_over_the_limit_is_refused() {
    let bridge = Bridge::start().await;
    let mut page = bridge.page();
    let head = "POST /mcp HTTP/1.1\r\nHost: localhost\r\n";
    let declared = format!("{head}Content-Length: {}\r\n\r\n", MAX_BODY_BYTES + 1);
    assert_eq!(bridge.raw(declared.as_bytes()).await, 413);

    let mut chunked = format!(
        "{head}Transfer-Encoding: chunked\r\n\r\n{:x}\r\n",
        MAX_BODY_BYTES + 1
    )
    .into_bytes();
    chunked.resize(chunked.len() + MAX_BODY_BYTES + 1, b' ');
    chunked.extend_from_slice(b"\r\n0\r\n\r\n");
    assert_eq!(bridge.raw(&chunked).await, 413);
    assert!(page.0.try_recv().is_err());
}

#[tokio::test]
async fn a_client_that_hangs_up_cancels_its_call() {
    let bridge = Bridge::start().await;
    let mut page = bridge.page();
    let body = call(1).to_string();
    let request = format!(
        "POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    let mut socket = TcpStream::connect(bridge.address).await.expect("connected");
    socket.write_all(request.as_bytes()).await.expect("written");
    page.opened().await;
    let (_, call_id, _) = page.request().await;
    drop(socket);
    assert_eq!(page.next().await, BridgeFrame::McpCancel { call_id });
    // A late answer is dropped.
    bridge.answer(call_id, json!({}));
}

#[tokio::test]
async fn without_a_page_requests_fail_and_sessions_outlive_it() {
    let bridge = Bridge::start().await;
    let response = bridge.post(None, &call(1)).await.expect("posted");
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);

    let mut page = bridge.page();
    let session = bridge.session(&mut page).await;
    let posted = bridge.post(Some(&session), &call(2));
    page.request().await;
    bridge.feature.page_disconnected();
    let response = posted.await.expect("posted");
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);

    // The next page is told of the session before anything of it.
    let mut page = bridge.page();
    let posted = bridge.post(Some(&session), &call(3));
    assert_eq!(page.opened().await.0, session);
    let (_, call_id, _) = page.request().await;
    bridge.answer(call_id, json!({}));
    assert_eq!(posted.await.expect("posted").status(), StatusCode::OK);
}

#[tokio::test]
async fn the_page_notifies_over_get_and_delete_ends_the_session() {
    let bridge = Bridge::start().await;
    let mut page = bridge.page();
    let session = bridge.session(&mut page).await;
    let notify = |payload: Value| PageFrame::McpNotifyClient {
        session_id: session.clone(),
        payload,
    };
    bridge
        .feature
        .page_frame(notify(json!(0)))
        .expect("nobody listens");

    let get = bridge.client.get(&bridge.url).header(SESSION, &session);
    let mut stream = get.send().await.expect("a stream");
    assert_eq!(stream.headers()["content-type"], "text/event-stream");
    bridge.feature.page_frame(notify(note())).expect("told");
    let chunk = timeout(WAIT, stream.chunk()).await.expect("in time");
    let chunk = chunk.expect("read").expect("an event");
    assert_eq!(chunk, format!("data: {}\n\n", note()).as_bytes());

    let posted = bridge.post(Some(&session), &call(1));
    let (_, call_id, _) = page.request().await;
    let delete = bridge.client.delete(&bridge.url).header(SESSION, &session);
    let response = delete.send().await.expect("deleted");
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_eq!(page.next().await, BridgeFrame::McpCancel { call_id });
    assert_eq!(
        page.next().await,
        BridgeFrame::McpSessionClose {
            session_id: session.clone()
        }
    );
    assert_eq!(
        posted.await.expect("posted").status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        timeout(WAIT, stream.chunk())
            .await
            .expect("ended")
            .expect("read"),
        None
    );
    assert!(bridge.feature.page_frame(notify(note())).is_err());
    let gone = bridge.post(Some(&session), &note()).await.expect("posted");
    assert_eq!(gone.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_disabled_ingress_serves_nothing() {
    let feature = feature(false);
    let frame = PageFrame::McpResponse {
        call_id: 1,
        payload: json!({}),
    };
    assert!(feature.page_frame(frame).is_err());
    assert!(!feature.router().has_routes());
}

#[tokio::test]
async fn a_server_that_hides_the_peer_is_refused() {
    let _ = Bridge::start().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let url = format!("http://{}/mcp", listener.local_addr().expect("an address"));
    let router = feature(true).router();
    tokio::spawn(async move { axum::serve(listener, router).await });
    let client = Client::builder().no_proxy().build().expect("a client");
    let response = client.post(url).body(note().to_string()).send().await;
    assert_eq!(response.expect("sent").status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn stdio_round_trip() {
    let bridge = Bridge::start().await;
    let mut page = bridge.page();
    let (mut agent, input) = tokio::io::duplex(4096);
    let (output, answers) = tokio::io::duplex(4096);
    let url = bridge.url.clone();
    let proxy =
        tokio::spawn(async move { stdio_proxy::proxy(&url, BufReader::new(input), output).await });
    let mut answers = BufReader::new(answers).lines();
    let mut line = async || {
        let line = timeout(WAIT, answers.next_line()).await.expect("in time");
        serde_json::from_str::<Value>(&line.expect("read").expect("a line")).expect("JSON")
    };

    let first = format!("{}\n", call(1));
    agent.write_all(first.as_bytes()).await.expect("written");
    let (session, _) = page.opened().await;
    let (_, call_id, _) = page.request().await;
    bridge.answer(call_id, json!({ "id": 1, "result": "a\nb" }));
    assert_eq!(line().await, json!({ "id": 1, "result": "a\nb" }));

    // A waiting request holds up neither a later one nor a notification.
    let more = format!("{}\n\n{}\n{}\n", call(2), call(3), note());
    agent.write_all(more.as_bytes()).await.expect("written");
    let mut calls = Vec::new();
    let mut notes = 0;
    while calls.len() < 2 || notes < 1 {
        match page.next().await {
            BridgeFrame::McpRequest {
                session_id,
                call_id,
                payload,
            } => {
                assert_eq!(session_id, session);
                calls.push((payload["id"].clone(), call_id));
            }
            BridgeFrame::McpNotify { .. } => notes += 1,
            other => panic!("unexpected {other:?}"),
        }
    }
    calls.sort_by_key(|(id, _)| id.as_u64());
    for (id, call_id) in calls.into_iter().rev() {
        bridge.answer(call_id, json!({ "id": id }));
        assert_eq!(line().await, json!({ "id": id }));
    }

    // Told over the GET stream, which may still be opening.
    let told = async {
        loop {
            let frame = PageFrame::McpNotifyClient {
                session_id: session.clone(),
                payload: note(),
            };
            bridge.feature.page_frame(frame).expect("told");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::select! {
        received = line() => assert_eq!(received, note()),
        () = told => {}
    }

    // A session the bridge no longer has is replaced, and the line sent again.
    let delete = bridge.client.delete(&bridge.url).header(SESSION, &session);
    assert!(delete.send().await.expect("deleted").status().is_success());
    let line_4 = format!("{}\n", call(4));
    agent.write_all(line_4.as_bytes()).await.expect("written");
    assert!(matches!(
        page.next().await,
        BridgeFrame::McpSessionClose { .. }
    ));
    let (session, _) = page.opened().await;
    let (_, call_id, _) = page.request().await;
    bridge.answer(call_id, json!({ "id": 4 }));
    assert_eq!(line().await, json!({ "id": 4 }));

    drop(agent);
    loop {
        if let BridgeFrame::McpSessionClose { session_id } = page.next().await {
            assert_eq!(session_id, session);
            break;
        }
    }
    timeout(WAIT, proxy)
        .await
        .expect("ends")
        .expect("joined")
        .expect("ok");
}

#[tokio::test]
async fn stdio_answers_what_cannot_be_forwarded_and_only_dials_loopback() {
    let bridge = Bridge::start().await;
    let input = format!("{}\n", call(4));
    let mut output = Vec::new();
    stdio_proxy::proxy(&bridge.url, input.as_bytes(), &mut output)
        .await
        .expect("ran");
    let answer: Value = serde_json::from_slice(&output).expect("one line");
    assert_eq!(answer["id"], 4);
    assert_eq!(answer["error"]["code"], -32000);

    for url in [
        "http://example.com/mcp",
        "https://127.0.0.1/mcp",
        "http://user@127.0.0.1/mcp",
        "nonsense",
    ] {
        let refused = stdio_proxy::proxy(url, &b""[..], Vec::new()).await;
        assert!(refused.is_err(), "{url}");
    }
}
