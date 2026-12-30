//! `http.request` and `stream.open`: one request to an `http` endpoint, its secret added here.
//! Redirects are not followed, and both bodies pass as bytes: the answer's at once, or piece by
//! piece to a stream's socket.

use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use futures_util::future::BoxFuture;
use futures_util::{SinkExt, StreamExt};
use http::header::{HeaderMap, HeaderName, HeaderValue};
use vr_lobby_minimal_bridge_proto::{BridgeFrame, HttpHeader};

use super::secret::{SecretLookup, present};
use super::{Answered, CONNECT_TIMEOUT, StreamGuard, StreamRequest, target_url};
use crate::contracts::{EndpointConfig, MAX_BODY_BYTES, Refusal, StreamTarget};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_TIMEOUT: Duration = Duration::from_secs(300);
const CLOSE_NORMAL: u16 = 1000;
/// "Internal error": the endpoint's answer broke off.
const CLOSE_FAILED: u16 = 1011;

/// Headers of one connection, never passed on in either direction.
const HOP_BY_HOP: [&str; 9] = [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
];
/// What the page may not set: credentials, the host, and compression it would have to undo.
const NOT_FROM_PAGE: [&str; 5] = [
    "accept-encoding",
    "authorization",
    "cookie",
    "host",
    "proxy-authorization",
];

pub(super) struct Request {
    pub method: String,
    pub path_suffix: Option<String>,
    pub query: Option<String>,
    pub headers: Vec<HttpHeader>,
    pub body_b64: Option<String>,
    pub timeout_ms: Option<u32>,
}

pub(super) fn client() -> reqwest::Result<reqwest::Client> {
    crate::tls::direct_client()
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
}

fn request_headers(headers: &[HttpHeader]) -> Result<HeaderMap, Refusal> {
    let invalid = || Refusal::new("invalid", "a header is not valid");
    let mut map = HeaderMap::new();
    for header in headers {
        let name = HeaderName::from_bytes(header.name.as_bytes()).map_err(|_| invalid())?;
        if HOP_BY_HOP.contains(&name.as_str()) || NOT_FROM_PAGE.contains(&name.as_str()) {
            continue;
        }
        let value = HeaderValue::from_str(&header.value).map_err(|_| invalid())?;
        map.append(name, value);
    }
    Ok(map)
}

fn response_headers(headers: &HeaderMap) -> Vec<HttpHeader> {
    headers
        .iter()
        .filter(|(name, _)| !HOP_BY_HOP.contains(&name.as_str()) && name.as_str() != "set-cookie")
        .filter_map(|(name, value)| {
            Some(HttpHeader {
                name: name.as_str().to_owned(),
                value: value.to_str().ok()?.to_owned(),
            })
        })
        .collect()
}

fn failed(req_id: u32, error: &str) -> BridgeFrame {
    BridgeFrame::HttpResponse {
        req_id,
        ok: false,
        status: None,
        headers: None,
        body_b64: None,
        error: Some(error.to_owned()),
    }
}

/// The request as it is to be sent, with the endpoint's secret.
async fn build(
    secrets: &SecretLookup,
    client: &reqwest::Client,
    endpoint: &EndpointConfig,
    request: &Request,
) -> Result<reqwest::RequestBuilder, Refusal> {
    let mut url = target_url(
        endpoint,
        request.path_suffix.as_deref(),
        request.query.as_deref(),
    )?;
    let method = http::Method::from_bytes(request.method.as_bytes())
        .ok()
        .filter(|method| *method != http::Method::CONNECT && *method != http::Method::TRACE)
        .ok_or_else(|| Refusal::new("invalid", "the method is not allowed"))?;
    let mut headers = request_headers(&request.headers)?;
    present(secrets, endpoint, &mut url, &mut headers).await?;
    let mut builder = client.request(method, url).headers(headers);
    if let Some(body) = &request.body_b64 {
        let body = STANDARD
            .decode(body)
            .map_err(|_| Refusal::new("invalid", "body_b64 is not base64"))?;
        builder = builder.body(body);
    }
    Ok(builder)
}

/// `Err` is a request that was refused; one that got no answer is an `http.response`.
pub(super) async fn forward(
    secrets: &SecretLookup,
    client: &reqwest::Client,
    endpoint: &EndpointConfig,
    req_id: u32,
    request: Request,
) -> Result<BridgeFrame, Refusal> {
    let timeout = request.timeout_ms.map_or(DEFAULT_TIMEOUT, |ms| {
        Duration::from_millis(ms.into()).min(MAX_TIMEOUT)
    });
    let builder = build(secrets, client, endpoint, &request).await?;
    Ok(answer(req_id, builder.timeout(timeout)).await)
}

/// The answer of a `stream.open`, whose body is still to come.
struct HttpTarget {
    response: reqwest::Response,
    guard: StreamGuard,
}

/// Sends the request and waits for the status and headers. The body then takes as long as it
/// takes: it ends with the socket.
pub(super) async fn stream(
    secrets: &SecretLookup,
    client: &reqwest::Client,
    endpoint: &EndpointConfig,
    request: StreamRequest,
    guard: StreamGuard,
) -> Result<(Answered, Box<dyn StreamTarget>), Refusal> {
    if !request.subprotocols.is_empty() {
        return Err(Refusal::new("invalid", "subprotocols are of a ws endpoint"));
    }
    let request = Request {
        method: request.method.unwrap_or_else(|| "GET".to_owned()),
        path_suffix: request.path_suffix,
        query: request.query,
        headers: request.headers,
        body_b64: request.body_b64,
        timeout_ms: None,
    };
    let builder = build(secrets, client, endpoint, &request).await?;
    let response = tokio::time::timeout(MAX_TIMEOUT, builder.send())
        .await
        .map_err(|_| Refusal::new("failed", "the endpoint did not answer in time"))?
        .map_err(|error| Refusal::new("failed", reason(&error)))?;
    let answered = (
        response.status().as_u16(),
        response_headers(response.headers()),
    );
    Ok((answered, Box::new(HttpTarget { response, guard })))
}

impl StreamTarget for HttpTarget {
    fn run(self: Box<Self>, socket: WebSocket) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let Self {
                mut response,
                mut guard,
            } = *self;
            let (mut page_tx, mut page_rx) = socket.split();
            let body = async {
                loop {
                    match response.chunk().await {
                        Ok(Some(chunk)) => {
                            if page_tx.send(Message::Binary(chunk)).await.is_err() {
                                return None;
                            }
                        }
                        Ok(None) => return Some((CLOSE_NORMAL, "")),
                        Err(error) => return Some((CLOSE_FAILED, reason(&error))),
                    }
                }
            };
            // The page has nothing to say but that it is done.
            let gone = async {
                while let Some(Ok(message)) = page_rx.next().await {
                    if matches!(message, Message::Close(_)) {
                        break;
                    }
                }
            };
            let close = tokio::select! {
                () = guard.cancel.cancelled() => Some((CLOSE_NORMAL, "")),
                () = gone => None,
                close = body => close,
            };
            if let Some((code, reason)) = close {
                guard.ended.1 = (!reason.is_empty()).then(|| reason.to_owned());
                let frame = CloseFrame {
                    code,
                    reason: reason.into(),
                };
                let _ = page_tx.send(Message::Close(Some(frame))).await;
            }
        })
    }
}

fn reason(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "the endpoint did not answer in time"
    } else if error.is_connect() {
        "could not connect to the endpoint"
    } else {
        "the request to the endpoint failed"
    }
}

async fn answer(req_id: u32, builder: reqwest::RequestBuilder) -> BridgeFrame {
    let mut response = match builder.send().await {
        Ok(response) => response,
        Err(error) => return failed(req_id, reason(&error)),
    };
    let status = response.status().as_u16();
    let headers = response_headers(response.headers());
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if body.len() + chunk.len() <= MAX_BODY_BYTES => {
                body.extend_from_slice(&chunk);
            }
            Ok(Some(_)) => return failed(req_id, "the response is too large"),
            Ok(None) => break,
            Err(error) => return failed(req_id, reason(&error)),
        }
    }
    BridgeFrame::HttpResponse {
        req_id,
        ok: true,
        status: Some(status),
        headers: Some(headers),
        body_b64: Some(STANDARD.encode(body)),
        error: None,
    }
}
