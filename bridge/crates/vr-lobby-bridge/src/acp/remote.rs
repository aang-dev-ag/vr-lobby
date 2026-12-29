//! An agent that is not started here: through the tunnel of a `vr-lobby-bridge endpoint`, or at a
//! server that speaks ACP over HTTP or WebSocket. Both give the host the same two byte streams a
//! program would.

use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::{ByteStreams, Client, ConnectTo};
use agent_client_protocol_http::HttpClient;
use axum::Router;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use futures_util::future::BoxFuture;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto;
use hyper_util::service::TowerToHyperService;
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderValue, header};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_util::compat::{
    FuturesAsyncReadCompatExt, TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt,
};
use tokio_util::sync::CancellationToken;
use tokio_util::task::AbortOnDropHandle;
use vr_lobby_bridge_proto::discovery::BRIDGE_PATH;

use super::transport::{Control, McpReach, Peer, Transport, TransportError};
use crate::paths::Paths;
use crate::secrets::{OsKeyStore, Secret, SecretRef, resolve};
use crate::text::clean_line;
use crate::tunnel::{self, PEER_HEADER, PeerInfo};

/// To reach a server and have the agent started.
const CONNECT: Duration = Duration::from_secs(30);
const MAX_FRAME_BYTES: usize = 1024 * 1024;
const CLOSE_WAIT: Duration = Duration::from_secs(5);
/// Between an HTTP client and the byte streams the host reads.
const BUFFER: usize = 64 * 1024;

/// A provider with `endpoint`.
#[derive(Debug, Clone)]
pub struct EndpointTarget {
    pub url: String,
    pub agent: String,
    pub secret_ref: Option<String>,
    pub allow_auto: bool,
}

fn failed(code: &'static str, message: impl Into<String>) -> TransportError {
    TransportError {
        code,
        message: message.into(),
    }
}

/// Whether an address is this computer's own.
fn is_loopback(url: &url::Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(name)) => name.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// Looks the token up, which may ask the credential store.
async fn token(paths: &Paths, reference: Option<&str>) -> Result<Option<Secret>, TransportError> {
    let Some(reference) = reference else {
        return Ok(None);
    };
    let reference: SecretRef = reference
        .parse()
        .map_err(|e: String| failed("auth_required", e))?;
    let paths = paths.clone();
    tokio::task::spawn_blocking(move || resolve(&reference, &paths, &OsKeyStore))
        .await
        .map_err(|_| failed("auth_required", "the token could not be read"))?
        .map(Some)
        .map_err(|e| failed("auth_required", format!("secret_ref: {e}")))
}

fn bearer(token: &Secret) -> Result<HeaderValue, TransportError> {
    let mut value = HeaderValue::from_str(&format!("Bearer {}", token.expose())).map_err(|_| {
        failed(
            "auth_required",
            "the token has characters no header can carry",
        )
    })?;
    value.set_sensitive(true);
    Ok(value)
}

struct Tunnel {
    ended: tunnel::Ended,
    closer: tunnel::Closer,
    /// The connection, and the serving of the room's tools in it.
    _mux: tunnel::Mux,
    _tools: AbortOnDropHandle<()>,
}

impl Control for Tunnel {
    fn closed(&self) -> BoxFuture<'static, ()> {
        Box::pin(self.ended.gone.clone().cancelled_owned())
    }

    fn last_error(&self) -> String {
        let reason = self.ended.reason();
        if reason.is_empty() {
            "(the connection to the endpoint was lost).".into()
        } else {
            reason
        }
    }

    fn close(&self) -> BoxFuture<'static, ()> {
        self.closer.close("");
        let gone = self.ended.gone.clone();
        Box::pin(async move {
            let _ = tokio::time::timeout(CLOSE_WAIT, gone.cancelled()).await;
        })
    }
}

/// Serves the node's `/mcp` on every stream the endpoint opens: one for each connection its agent
/// makes.
async fn serve_tools(mut streams: mpsc::Receiver<yamux::Stream>, tools: Option<Router>) {
    let mut connections = JoinSet::new();
    while let Some(stream) = streams.recv().await {
        while connections.try_join_next().is_some() {}
        let Some(router) = tools.clone() else {
            continue;
        };
        connections.spawn(async move {
            let service = TowerToHyperService::new(router);
            let served = auto::Builder::new(TokioExecutor::new())
                .serve_connection_with_upgrades(TokioIo::new(stream.compat()), service)
                .await;
            if let Err(error) = served {
                tracing::debug!(%error, "a tool connection through the tunnel ended");
            }
        });
    }
}

/// Has the endpoint start its agent, and gives the two streams to it.
pub async fn reach_endpoint(
    target: &EndpointTarget,
    paths: &Paths,
    tools: Option<Router>,
) -> Result<Transport, TransportError> {
    crate::init_tls();
    let mut url = url::Url::parse(&target.url)
        .map_err(|_| failed("spawn_failed", "endpoint is not an address"))?;
    let shown = clean_line(url.host_str().unwrap_or_default(), 80);
    // A path of its own stays in front, for an endpoint behind a proxy.
    let path = format!("{}{BRIDGE_PATH}", url.path().trim_end_matches('/'));
    url.set_path(&path);
    url.query_pairs_mut()
        .clear()
        .append_pair("agent", &target.agent);
    if target.allow_auto {
        url.query_pairs_mut().append_pair("auto", "1");
    }
    let mut request = url
        .as_str()
        .into_client_request()
        .map_err(|_| failed("spawn_failed", "endpoint is not an address"))?;
    if let Some(token) = token(paths, target.secret_ref.as_deref()).await? {
        request
            .headers_mut()
            .insert(header::AUTHORIZATION, bearer(&token)?);
    }
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES));
    let connected = tokio::time::timeout(
        CONNECT,
        tokio_tungstenite::connect_async_with_config(request, Some(config), true),
    )
    .await
    .map_err(|_| {
        failed(
            "spawn_failed",
            format!("The endpoint at {shown} did not answer."),
        )
    })?;
    let (socket, response) = connected.map_err(|error| refusal(&shown, &target.agent, error))?;
    let info: PeerInfo = response
        .headers()
        .get(PEER_HEADER)
        .and_then(|h| URL_SAFE_NO_PAD.decode(h.as_bytes()).ok())
        .and_then(|json| serde_json::from_slice(&json).ok())
        .ok_or_else(|| {
            failed(
                "protocol",
                format!("{shown} is not an endpoint of this version of the bridge."),
            )
        })?;

    let pipe = tunnel::pipe(socket);
    let (closer, ended) = (pipe.closer(), pipe.ended.clone());
    let (mux, streams) = tunnel::mux(pipe.io, yamux::Mode::Client);
    let acp = mux.open().await.map_err(|_| {
        failed(
            "spawn_failed",
            format!("The connection to {shown} was lost."),
        )
    })?;
    let (output, input) = tokio::io::split(acp.compat());
    let peer = Peer {
        cwd: Some(info.cwd.into()),
        mcp: McpReach::Tunnel {
            url: info.mcp_url,
            shim: info.shim,
        },
        ask_mode: info.ask_mode,
        auto_modes: info.auto_modes,
        extra_mcp: info.extra_mcp,
        remote_disk: !is_loopback(&url),
    };
    Ok(Transport {
        input: Box::new(input),
        output: Box::new(output),
        control: Arc::new(Tunnel {
            ended,
            closer,
            _mux: mux,
            _tools: AbortOnDropHandle::new(tokio::spawn(serve_tools(streams, tools))),
        }),
        peer: Some(Arc::new(peer)),
    })
}

/// Why an endpoint did not open the tunnel, for the player.
fn refusal(
    shown: &str,
    agent: &str,
    error: tokio_tungstenite::tungstenite::Error,
) -> TransportError {
    use tokio_tungstenite::tungstenite::Error;
    match error {
        Error::Http(response) => {
            let status = response.status().as_u16();
            let said = response
                .body()
                .as_deref()
                .map(|b| clean_line(&String::from_utf8_lossy(b), 300))
                .unwrap_or_default();
            match status {
                401 => failed(
                    "auth_required",
                    format!("The endpoint at {shown} refused the token. Check secret_ref."),
                ),
                404 => failed(
                    "spawn_failed",
                    format!("The endpoint at {shown} has no agent \"{agent}\"."),
                ),
                502 if !said.is_empty() => failed("spawn_failed", format!("On {shown}: {said}")),
                _ => failed(
                    "spawn_failed",
                    format!("The endpoint at {shown} refused ({status}). {said}"),
                ),
            }
        }
        Error::Io(error) => failed(
            "spawn_failed",
            format!(
                "The endpoint at {shown} cannot be reached ({}).",
                error.kind()
            ),
        ),
        error => failed(
            "spawn_failed",
            format!(
                "The endpoint at {shown} cannot be reached: {}",
                clean_line(&error.to_string(), 200)
            ),
        ),
    }
}

/// The task that speaks HTTP for one connection.
struct Relay {
    ended: CancellationToken,
    why: Arc<std::sync::Mutex<String>>,
    task: tokio::task::AbortHandle,
}

impl Control for Relay {
    fn closed(&self) -> BoxFuture<'static, ()> {
        Box::pin(self.ended.clone().cancelled_owned())
    }

    fn last_error(&self) -> String {
        let why = self.why.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if why.is_empty() {
            "(connection closed).".into()
        } else {
            format!("({why}).")
        }
    }

    /// Its input is dropped by now, which ends it in good order.
    fn close(&self) -> BoxFuture<'static, ()> {
        let (ended, task) = (self.ended.clone(), self.task.clone());
        Box::pin(async move {
            if tokio::time::timeout(CLOSE_WAIT, ended.cancelled())
                .await
                .is_err()
            {
                task.abort();
                ended.cancel();
            }
        })
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A server that speaks ACP over HTTP or WebSocket (`url` of a provider).
pub async fn reach_url(
    url: &str,
    secret_ref: Option<&str>,
    paths: &Paths,
) -> Result<Transport, TransportError> {
    crate::init_tls();
    let address =
        url::Url::parse(url).map_err(|_| failed("spawn_failed", "url is not an address"))?;
    let mut builder = HttpClient::builder(url);
    if let Some(token) = token(paths, secret_ref).await? {
        let mut headers = tokio_tungstenite::tungstenite::http::HeaderMap::new();
        headers.insert(header::AUTHORIZATION, bearer(&token)?);
        builder = builder.configure_http(move |http| http.default_headers(headers));
    }
    let client = builder.build().map_err(|e| {
        failed(
            "spawn_failed",
            format!(
                "The server cannot be used: {}",
                clean_line(&e.to_string(), 200)
            ),
        )
    })?;
    let (input, their_input) = tokio::io::duplex(BUFFER);
    let (output, their_output) = tokio::io::duplex(BUFFER);
    let ended = CancellationToken::new();
    let why = Arc::new(std::sync::Mutex::new(String::new()));
    let task = tokio::spawn({
        let (ended, why) = (ended.clone(), why.clone());
        async move {
            let streams = ByteStreams::new(their_output.compat_write(), their_input.compat());
            if let Err(error) = ConnectTo::<Client>::connect_to(client, streams).await {
                *why.lock().unwrap_or_else(|e| e.into_inner()) =
                    clean_line(&error.to_string(), 240);
            }
            ended.cancel();
        }
    })
    .abort_handle();
    let remote = !is_loopback(&address);
    if remote {
        tracing::warn!(
            "the agent at {} is on another computer, so it cannot reach the room's tools; use a vr-lobby-bridge endpoint for that",
            clean_line(address.host_str().unwrap_or_default(), 80)
        );
    }
    Ok(Transport {
        input: Box::new(input),
        output: Box::new(output),
        control: Arc::new(Relay { ended, why, task }),
        peer: Some(Arc::new(Peer {
            mcp: if remote {
                McpReach::Nowhere
            } else {
                McpReach::Here
            },
            remote_disk: remote,
            ..Peer::default()
        })),
    })
}
