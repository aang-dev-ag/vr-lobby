//! Slow or blocking `SecretResolver` tests (e.g. macOS Keychain prompt) across `http.request`,
//! `http` streams, `ws` (`ws-subprotocol` and header auth) and `tcp` (`preamble`).

#![expect(
    clippy::unwrap_used,
    reason = "a failed step of a test's helper fails the test"
)]

use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::Router;
use axum::http::HeaderMap;
use axum::routing::any;
use futures_util::StreamExt;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::mpsc::{Receiver, channel};
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use vr_lobby_minimal_bridge::contracts::*;
use vr_lobby_minimal_bridge::endpoints::EndpointsFeature;
use vr_lobby_minimal_bridge_proto::{BridgeFrame, PageFrame};

#[derive(Clone, Default)]
struct LogBuffer(Arc<Mutex<Vec<u8>>>);

impl Write for LogBuffer {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn logs() -> &'static LogBuffer {
    static LOGS: OnceLock<LogBuffer> = OnceLock::new();
    LOGS.get_or_init(|| {
        let buffer = LogBuffer::default();
        let writer = buffer.clone();
        let _ = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::WARN)
            .with_writer(move || writer.clone())
            .try_init();
        buffer
    })
}

fn log_text() -> String {
    String::from_utf8_lossy(&logs().0.lock().unwrap()).into_owned()
}

struct GateState {
    open: bool,
    value: Option<String>,
}

struct GatedSecrets {
    calls: AtomicUsize,
    gate: Mutex<GateState>,
    changed: Condvar,
}

impl GatedSecrets {
    fn blocked() -> Arc<Self> {
        Arc::new(Self {
            calls: AtomicUsize::new(0),
            gate: Mutex::new(GateState {
                open: false,
                value: None,
            }),
            changed: Condvar::new(),
        })
    }

    fn open_with(&self, value: Option<&str>) {
        let mut guard = self.gate.lock().unwrap();
        guard.open = true;
        guard.value = value.map(str::to_owned);
        self.changed.notify_all();
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl SecretResolver for GatedSecrets {
    fn env_secret_names(&self) -> Vec<String> {
        Vec::new()
    }

    fn resolve(&self, _reference: &SecretRef) -> anyhow::Result<Secret> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let mut guard = self.gate.lock().unwrap();
        while !guard.open {
            guard = self.changed.wait(guard).unwrap();
        }
        match &guard.value {
            Some(value) => Ok(Secret::new(value.clone())),
            None => Err(anyhow::anyhow!("denied")),
        }
    }
}

struct Harness {
    feature: EndpointsFeature,
    frames: Receiver<BridgeFrame>,
    secrets: Arc<GatedSecrets>,
}

impl Harness {
    fn new(endpoints: &str, timeout: Duration) -> Self {
        let _ = logs();
        let text = format!(
            "schema_version = 1\n[server]\nbind = \"127.0.0.1:0\"\norigins = []\n{endpoints}"
        );
        let secrets = GatedSecrets::blocked();
        let state = BridgeState {
            config: Arc::new(toml::from_str(&text).unwrap()),
            secrets: secrets.clone(),
            streams: Arc::default(),
            video_sockets: Arc::default(),
        };
        let feature = EndpointsFeature::new(state).with_secret_timeout(timeout);
        let (sink, frames) = channel(64);
        feature.page_connected(sink);
        Self {
            feature,
            frames,
            secrets,
        }
    }

    async fn next(&mut self) -> BridgeFrame {
        tokio::time::timeout(Duration::from_secs(5), self.frames.recv())
            .await
            .expect("a frame in time")
            .expect("an open sink")
    }
}

async fn http_echo_auth() -> (String, Arc<Mutex<Vec<String>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let state = seen.clone();
    let router = Router::new().fallback(any(move |headers: HeaderMap| {
        let state = state.clone();
        async move {
            if let Some(auth) = headers.get("authorization") {
                state
                    .lock()
                    .unwrap()
                    .push(auth.to_str().unwrap().to_owned());
            }
            "ok"
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (format!("http://{addr}/"), seen)
}

async fn ws_record_headers() -> (String, Arc<Mutex<Vec<(Option<String>, Option<String>)>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = seen.clone();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let recorded = recorded.clone();
            let callback = move |request: &Request, mut response: Response| {
                let auth = request
                    .headers()
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                let proto = request
                    .headers()
                    .get("sec-websocket-protocol")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                recorded.lock().unwrap().push((auth, proto.clone()));
                if proto.is_some() {
                    response
                        .headers_mut()
                        .insert("sec-websocket-protocol", "token".parse().unwrap());
                }
                Ok(response)
            };
            tokio::spawn(async move {
                if let Ok(mut ws) = tokio_tungstenite::accept_hdr_async(socket, callback).await {
                    let _ = ws.next().await;
                }
            });
        }
    });
    (url, seen)
}

async fn tcp_record_preamble() -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("tcp://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = seen.clone();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let recorded = recorded.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(socket);
                let mut line = String::new();
                if reader.read_line(&mut line).await.is_ok() {
                    recorded.lock().unwrap().push(line);
                }
                let _ = reader.into_inner().shutdown().await;
            });
        }
    });
    (url, seen)
}

fn http_req(req_id: u32, id: &str) -> PageFrame {
    PageFrame::HttpRequest {
        req_id,
        id: id.to_owned(),
        method: "GET".to_owned(),
        path_suffix: None,
        query: None,
        headers: None,
        body_b64: None,
        timeout_ms: Some(10_000),
    }
}

fn stream_open(req_id: u32, id: &str) -> PageFrame {
    PageFrame::StreamOpen {
        req_id,
        id: id.to_owned(),
        path_suffix: None,
        query: None,
        subprotocols: None,
        method: None,
        headers: None,
        body_b64: None,
    }
}

#[tokio::test]
async fn blocking_keyring_times_out_deduplicates_warns_and_recovers() {
    let (url, seen) = http_echo_auth().await;
    let endpoints = format!(
        "[[features.endpoints]]\nid = \"t3\"\nprotocol = \"http\"\nurl = \"{url}\"\n\
         auth = \"bearer\"\nsecret_ref = \"keyring:t3-watch\"\n"
    );
    let mut h = Harness::new(&endpoints, Duration::from_millis(80));
    let secret = "super-secret-t3-token";

    // First attempt times out well before timeout_ms (10 s) and explains the keyring prompt.
    let started = Instant::now();
    h.feature.page_frame(http_req(1, "t3")).unwrap();
    let BridgeFrame::Error {
        req_id,
        code,
        message,
    } = h.next().await
    else {
        panic!("expected an error refusal");
    };
    assert_eq!(req_id, Some(1));
    assert_eq!(code, "failed");
    assert!(started.elapsed() < Duration::from_secs(2));
    assert!(message.contains("keyring"), "{message}");
    assert!(message.contains("waiting for an answer"), "{message}");
    assert!(!message.contains(secret));

    // Concurrent and sequential retries share the single pending read.
    h.feature.page_frame(http_req(2, "t3")).unwrap();
    h.feature.page_frame(http_req(3, "t3")).unwrap();
    for _ in 0..2 {
        assert!(matches!(h.next().await, BridgeFrame::Error { code, .. } if code == "failed"));
    }
    h.feature.page_frame(http_req(4, "t3")).unwrap();
    assert!(matches!(h.next().await, BridgeFrame::Error { code, .. } if code == "failed"));
    assert_eq!(h.secrets.calls(), 1, "at most one read pending per secret");

    // Once the user answers, later requests succeed without restarting the bridge.
    h.secrets.open_with(Some(secret));
    h.feature.page_frame(http_req(5, "t3")).unwrap();
    let BridgeFrame::HttpResponse {
        req_id, ok, status, ..
    } = h.next().await
    else {
        panic!("expected http.response after unblock");
    };
    assert_eq!((req_id, ok, status), (5, true, Some(200)));
    assert_eq!(*seen.lock().unwrap(), vec![format!("Bearer {secret}")]);

    let logged = log_text();
    assert!(logged.contains("WARN"), "{logged}");
    assert!(logged.contains("t3"), "{logged}");
    assert!(logged.contains("t3-watch"), "{logged}");
    assert!(!logged.contains(secret), "secret must never be logged");
}

#[tokio::test]
async fn retry_joining_inflight_read_succeeds_when_answered_in_time() {
    let (url, seen) = http_echo_auth().await;
    let endpoints = format!(
        "[[features.endpoints]]\nid = \"t3\"\nprotocol = \"http\"\nurl = \"{url}\"\n\
         auth = \"bearer\"\nsecret_ref = \"keyring:join-test\"\n"
    );
    let mut h = Harness::new(&endpoints, Duration::from_millis(120));

    // Request 1 starts the read and times out.
    h.feature.page_frame(http_req(1, "t3")).unwrap();
    assert!(matches!(h.next().await, BridgeFrame::Error { code, .. } if code == "failed"));
    assert_eq!(h.secrets.calls(), 1);

    // Request 2 joins the same in-flight read; user answers before request 2 times out.
    h.feature.page_frame(http_req(2, "t3")).unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    h.secrets.open_with(Some("joined-secret"));
    let BridgeFrame::HttpResponse { req_id, ok, .. } = h.next().await else {
        panic!("expected joined request to succeed");
    };
    assert_eq!((req_id, ok), (2, true));
    assert_eq!(h.secrets.calls(), 1);
    assert_eq!(*seen.lock().unwrap(), vec!["Bearer joined-secret"]);
}

#[tokio::test]
async fn timed_out_secret_reads_release_request_permits() {
    let (url, _) = http_echo_auth().await;
    let endpoints = format!(
        "[[features.endpoints]]\nid = \"t3\"\nprotocol = \"http\"\nurl = \"{url}\"\n\
         auth = \"bearer\"\nsecret_ref = \"keyring:permit-test\"\n"
    );
    let mut h = Harness::new(&endpoints, Duration::from_millis(25));

    // 40 requests in waves of 10 exceed MAX_REQUESTS (32): none may hit `limit`.
    let mut req_id = 1;
    for _ in 0..4 {
        for _ in 0..10 {
            h.feature.page_frame(http_req(req_id, "t3")).unwrap();
            req_id += 1;
        }
        for _ in 0..10 {
            let BridgeFrame::Error { code, .. } = h.next().await else {
                panic!("expected timeout refusal");
            };
            assert_eq!(code, "failed");
        }
    }
    assert_eq!(h.secrets.calls(), 1);
    h.secrets.open_with(Some("done"));
}

#[tokio::test]
async fn denied_secret_fails_cleanly_and_allows_subsequent_retry() {
    let (url, seen) = http_echo_auth().await;
    let endpoints = format!(
        "[[features.endpoints]]\nid = \"t3\"\nprotocol = \"http\"\nurl = \"{url}\"\n\
         auth = \"bearer\"\nsecret_ref = \"keyring:deny-test\"\n"
    );
    let mut h = Harness::new(&endpoints, Duration::from_secs(2));

    h.feature.page_frame(http_req(1, "t3")).unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    h.secrets.open_with(None);
    let BridgeFrame::Error { code, message, .. } = h.next().await else {
        panic!("expected refusal on denied secret");
    };
    assert_eq!(code, "failed");
    assert_eq!(message, "the endpoint's secret is not available");

    h.secrets.open_with(Some("allowed-later"));
    h.feature.page_frame(http_req(2, "t3")).unwrap();
    assert!(matches!(
        h.next().await,
        BridgeFrame::HttpResponse { ok: true, .. }
    ));
    assert_eq!(*seen.lock().unwrap(), vec!["Bearer allowed-later"]);
}

#[tokio::test]
async fn streams_timeout_deduplicate_and_recover() {
    let (http_url, http_seen) = http_echo_auth().await;
    let (ws_url, ws_seen) = ws_record_headers().await;
    let (tcp_url, tcp_seen) = tcp_record_preamble().await;
    let endpoints = format!(
        "[[features.endpoints]]\nid = \"http_s\"\nprotocol = \"http\"\nurl = \"{http_url}\"\n\
         auth = \"bearer\"\nsecret_ref = \"keyring:shared\"\n\
         [[features.endpoints]]\nid = \"ws_sub\"\nprotocol = \"ws\"\nurl = \"{ws_url}\"\n\
         auth = \"ws-subprotocol\"\nsecret_ref = \"keyring:shared\"\n\
         [[features.endpoints]]\nid = \"ws_hdr\"\nprotocol = \"ws\"\nurl = \"{ws_url}\"\n\
         auth = \"bearer\"\nsecret_ref = \"keyring:shared\"\n\
         [[features.endpoints]]\nid = \"tcp_p\"\nprotocol = \"tcp\"\nurl = \"{tcp_url}\"\n\
         auth = \"preamble\"\npreamble = \"AUTH {{secret}}\\n\"\nsecret_ref = \"keyring:shared\"\n"
    );
    let mut h = Harness::new(&endpoints, Duration::from_millis(80));
    let ids = ["http_s", "ws_sub", "ws_hdr", "tcp_p"];

    // All four stream types time out with the keyring message and share one pending read.
    for (idx, id) in ids.iter().enumerate() {
        h.feature
            .page_frame(stream_open(idx as u32 + 1, id))
            .unwrap();
    }
    for _ in ids {
        let BridgeFrame::Error { code, message, .. } = h.next().await else {
            panic!("expected stream timeout refusal");
        };
        assert_eq!(code, "failed");
        assert!(message.contains("keyring"), "{message}");
    }
    assert_eq!(h.secrets.calls(), 1);

    // Once unblocked, all four stream types open and present the secret.
    h.secrets.open_with(Some("stream-secret"));
    for (idx, id) in ids.iter().enumerate() {
        h.feature
            .page_frame(stream_open(idx as u32 + 10, id))
            .unwrap();
        let opened = h.next().await;
        assert!(
            matches!(opened, BridgeFrame::StreamOpened { .. }),
            "{id}: {opened:?}"
        );
    }
    // Let the TCP server task finish reading the preamble line.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(*http_seen.lock().unwrap(), vec!["Bearer stream-secret"]);
    let ws = ws_seen.lock().unwrap();
    assert_eq!(ws.len(), 2);
    assert!(
        ws.iter()
            .any(|(_, p)| p.as_deref() == Some("token, stream-secret"))
    );
    assert!(
        ws.iter()
            .any(|(a, _)| a.as_deref() == Some("Bearer stream-secret"))
    );
    assert_eq!(*tcp_seen.lock().unwrap(), vec!["AUTH stream-secret\n"]);
}
