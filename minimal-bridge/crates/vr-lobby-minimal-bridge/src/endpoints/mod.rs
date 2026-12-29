//! Forwards to the allowlisted `http`, `ws` and `tcp` endpoints. Wave 1, R4.
//!
//! A refused frame is answered here, with its `req_id` and code. Error messages are fixed texts:
//! an endpoint's URL and secret are never repeated to the page.

mod http_proxy;
mod tcp_proxy;
mod ws_proxy;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Context, anyhow};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;
use url::Url;
use vr_lobby_minimal_bridge_proto::{BridgeFrame, PageFrame};

use crate::contracts::{
    BridgeState, EndpointAuth, EndpointConfig, EndpointProtocol, FeatureSeam, FrameSink,
    PageSession, Refusal, STREAM_TICKET_TTL, Secret, StreamTarget, locked,
};

/// `http.request`s in flight at one time.
const MAX_REQUESTS: usize = 32;
/// Streams being connected, waiting for their socket or running, at one time.
const MAX_STREAMS: usize = 64;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

type OpenStreams = Arc<Mutex<HashMap<String, CancellationToken>>>;

/// Goes with one stream from its connection to its end, and says `stream.closed` when dropped:
/// after the pipe, or unclaimed (closed, expired or forgotten).
struct StreamGuard {
    session: PageSession,
    stream_id: Arc<OnceLock<String>>,
    cancel: CancellationToken,
    open: OpenStreams,
    ended: (Option<u16>, Option<String>),
    _permit: OwnedSemaphorePermit,
}

impl Drop for StreamGuard {
    fn drop(&mut self) {
        // Without an id it was never announced.
        let Some(stream_id) = self.stream_id.get().cloned() else {
            return;
        };
        locked(&self.open).remove(&stream_id);
        let (code, reason) = std::mem::take(&mut self.ended);
        self.session.send(BridgeFrame::StreamClosed {
            stream_id,
            code,
            reason,
        });
    }
}

pub struct EndpointsFeature {
    pub state: BridgeState,
    session: Mutex<Option<PageSession>>,
    open: OpenStreams,
    requests: Arc<Semaphore>,
    streams: Arc<Semaphore>,
    client: Option<reqwest::Client>,
}

impl EndpointsFeature {
    pub fn new(state: BridgeState) -> Self {
        Self {
            state,
            session: Mutex::new(None),
            open: OpenStreams::default(),
            requests: Arc::new(Semaphore::new(MAX_REQUESTS)),
            streams: Arc::new(Semaphore::new(MAX_STREAMS)),
            client: http_proxy::client().ok(),
        }
    }

    fn end_session(&self, next: Option<PageSession>) {
        let previous = std::mem::replace(&mut *locked(&self.session), next);
        if let Some(previous) = previous {
            previous.cancel.cancel();
            self.state.streams.clear();
        }
    }

    /// The endpoint of a request of this kind and its place among those at once, or why not.
    fn admit(
        &self,
        id: &str,
        http: bool,
    ) -> Result<(EndpointConfig, OwnedSemaphorePermit), Refusal> {
        let endpoints = &self.state.config.features.endpoints;
        let endpoint = endpoints
            .iter()
            .find(|endpoint| endpoint.id == id)
            .ok_or_else(|| Refusal::new("unknown_id", "no endpoint has this id"))?;
        let (slots, wrong, full) = if http {
            let full = "too many requests at once";
            (&self.requests, "not an http endpoint", full)
        } else {
            let full = "too many streams at once";
            (&self.streams, "not a stream endpoint", full)
        };
        if (endpoint.protocol == EndpointProtocol::Http) != http {
            return Err(Refusal::new("invalid", wrong));
        }
        let permit = slots.clone().try_acquire_owned();
        let permit = permit.map_err(|_| Refusal::new("limit", full))?;
        Ok((endpoint.clone(), permit))
    }

    fn http_request(
        &self,
        session: PageSession,
        req_id: u32,
        id: &str,
        request: http_proxy::Request,
    ) {
        let (endpoint, permit) = match self.admit(id, true) {
            Ok(admitted) => admitted,
            Err(refused) => return session.refuse(req_id, refused),
        };
        let Some(client) = self.client.clone() else {
            return session.refuse(
                req_id,
                Refusal::new("failed", "no HTTP client on this computer"),
            );
        };
        let state = self.state.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let answer = async {
                match http_proxy::forward(&state, &client, &endpoint, req_id, request).await {
                    Ok(frame) => session.send(frame),
                    Err(refused) => session.refuse(req_id, refused),
                }
            };
            tokio::select! {
                () = session.cancel.cancelled() => {}
                () = answer => {}
            }
        });
    }

    fn stream_open(&self, session: PageSession, req_id: u32, id: &str, request: StreamRequest) {
        let (endpoint, permit) = match self.admit(id, false) {
            Ok(admitted) => admitted,
            Err(refused) => return session.refuse(req_id, refused),
        };
        let guard = StreamGuard {
            session: session.clone(),
            stream_id: Arc::default(),
            cancel: session.cancel.child_token(),
            open: self.open.clone(),
            ended: (None, None),
            _permit: permit,
        };
        let state = self.state.clone();
        tokio::spawn(async move {
            let opening = open_stream(&state, &endpoint, request, guard);
            let opened = tokio::select! {
                () = session.cancel.cancelled() => return,
                opened = opening => opened,
            };
            match opened {
                Ok(stream_id) => {
                    let frame = BridgeFrame::StreamOpened { req_id, stream_id };
                    let _ = session.sink.send(frame).await;
                    tokio::time::sleep(STREAM_TICKET_TTL + Duration::from_millis(100)).await;
                    state.streams.expire();
                }
                Err(refused) => session.refuse(req_id, refused),
            }
        });
    }

    fn stream_close(&self, stream_id: &str) {
        let Some(cancel) = locked(&self.open).get(stream_id).cloned() else {
            // It may have just ended by itself.
            return;
        };
        cancel.cancel();
        // One whose socket was never opened ends here.
        drop(self.state.streams.take(stream_id));
    }
}

/// What a `stream.open` asks for beyond its endpoint.
struct StreamRequest {
    path_suffix: Option<String>,
    query: Option<String>,
    subprotocols: Vec<String>,
}

/// Connects to the endpoint, then makes its ticket.
async fn open_stream(
    state: &BridgeState,
    endpoint: &EndpointConfig,
    request: StreamRequest,
    guard: StreamGuard,
) -> Result<String, Refusal> {
    let stream_id = guard.stream_id.clone();
    let cancel = guard.cancel.clone();
    let open = guard.open.clone();
    let target: Box<dyn StreamTarget> = if endpoint.protocol == EndpointProtocol::Ws {
        ws_proxy::connect(state, endpoint, request, guard).await?
    } else {
        tcp_proxy::connect(endpoint, &request, guard).await?
    };
    let id = state
        .streams
        .register(target)
        .map_err(|_| Refusal::new("limit", "too many streams are waiting to be opened"))?;
    let _ = stream_id.set(id.clone());
    locked(&open).insert(id.clone(), cancel);
    Ok(id)
}

/// The endpoint's URL with `path_suffix` below its path and `query` after its query.
fn target_url(base: &str, path_suffix: Option<&str>, query: Option<&str>) -> Result<Url, Refusal> {
    let mut url =
        Url::parse(base).map_err(|_| Refusal::new("failed", "the endpoint's URL is not valid"))?;
    if let Some(suffix) = path_suffix.filter(|suffix| !suffix.is_empty()) {
        let lower = suffix.to_ascii_lowercase();
        let banned = ["..", "\\", "@", "://", "?", "#", "%2e", "%2f", "%5c", "%25"];
        if suffix.starts_with("//")
            || suffix.chars().any(char::is_control)
            || banned.iter().any(|part| lower.contains(part))
        {
            return Err(Refusal::new(
                "denied",
                "path_suffix may not leave the endpoint",
            ));
        }
        let below = url.path().trim_end_matches('/').to_owned() + "/";
        url.set_path(&(below.clone() + suffix.trim_start_matches('/')));
        if !url.path().starts_with(&below) {
            return Err(Refusal::new(
                "denied",
                "path_suffix may not leave the endpoint",
            ));
        }
    }
    if let Some(query) = query.filter(|query| !query.is_empty()) {
        if query.chars().any(char::is_control) {
            return Err(Refusal::new("invalid", "query holds control characters"));
        }
        let joined = match url.query() {
            Some(configured) => format!("{configured}&{query}"),
            None => query.to_owned(),
        };
        url.set_query(Some(&joined));
    }
    Ok(url)
}

/// The secret that `auth` presents, resolved off the async threads: a keyring may ask and wait.
async fn endpoint_secret(
    state: &BridgeState,
    endpoint: &EndpointConfig,
) -> Result<Option<Secret>, Refusal> {
    if endpoint.auth == EndpointAuth::None {
        return Ok(None);
    }
    let secrets = state.secrets.clone();
    let reference = endpoint.secret_ref.clone();
    let resolved = tokio::task::spawn_blocking(move || {
        let reference = reference.context("auth without a secret_ref")?;
        secrets.resolve(&reference)
    })
    .await;
    match resolved {
        Ok(Ok(secret)) => Ok(Some(secret)),
        _ => Err(Refusal::new(
            "failed",
            "the endpoint's secret is not available",
        )),
    }
}

/// `Authorization` for `bearer` and `token`, marked so that it is never printed.
fn authorization(
    auth: EndpointAuth,
    secret: &Secret,
) -> Result<Option<http::HeaderValue>, Refusal> {
    let scheme = match auth {
        EndpointAuth::Bearer => "Bearer",
        EndpointAuth::Token => "Token",
        EndpointAuth::None | EndpointAuth::WsSubprotocol => return Ok(None),
    };
    let mut value = http::HeaderValue::from_str(&format!("{scheme} {}", secret.expose()))
        .map_err(|_| Refusal::new("failed", "the endpoint's secret cannot be sent"))?;
    value.set_sensitive(true);
    Ok(Some(value))
}

impl FeatureSeam for EndpointsFeature {
    fn page_connected(&self, sink: FrameSink) {
        self.end_session(Some(PageSession::new(sink)));
    }

    fn page_frame(&self, frame: PageFrame) -> anyhow::Result<()> {
        let session = locked(&self.session)
            .clone()
            .context("no page is connected")?;
        match frame {
            PageFrame::HttpRequest {
                req_id,
                id,
                method,
                path_suffix,
                query,
                headers,
                body_b64,
                timeout_ms,
            } => {
                let request = http_proxy::Request {
                    method,
                    path_suffix,
                    query,
                    headers: headers.unwrap_or_default(),
                    body_b64,
                    timeout_ms,
                };
                self.http_request(session, req_id, &id, request);
            }
            PageFrame::StreamOpen {
                req_id,
                id,
                path_suffix,
                query,
                subprotocols,
            } => {
                let request = StreamRequest {
                    path_suffix,
                    query,
                    subprotocols: subprotocols.unwrap_or_default(),
                };
                self.stream_open(session, req_id, &id, request);
            }
            PageFrame::StreamClose { stream_id } => self.stream_close(&stream_id),
            _ => return Err(anyhow!("not a frame of the endpoints")),
        }
        Ok(())
    }

    fn page_disconnected(&self) {
        self.end_session(None);
    }
}
