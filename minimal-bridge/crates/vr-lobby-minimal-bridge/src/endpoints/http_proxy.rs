//! `http.request`: one request to an `http` endpoint, its secret added here. Redirects are not
//! followed, and both bodies pass as bytes.

use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use http::header::{AUTHORIZATION, HeaderMap, HeaderName, HeaderValue};
use vr_lobby_minimal_bridge_proto::{BridgeFrame, HttpHeader};

use super::{CONNECT_TIMEOUT, authorization, endpoint_secret, target_url};
use crate::contracts::{BridgeState, EndpointAuth, EndpointConfig, MAX_BODY_BYTES, Refusal};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_TIMEOUT: Duration = Duration::from_secs(300);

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

/// `Err` is a request that was refused; one that got no answer is an `http.response`.
pub(super) async fn forward(
    state: &BridgeState,
    client: &reqwest::Client,
    endpoint: &EndpointConfig,
    req_id: u32,
    request: Request,
) -> Result<BridgeFrame, Refusal> {
    let url = target_url(
        &endpoint.url,
        request.path_suffix.as_deref(),
        request.query.as_deref(),
    )?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(Refusal::new("failed", "the endpoint's URL is not valid"));
    }
    if endpoint.auth == EndpointAuth::WsSubprotocol {
        return Err(Refusal::new(
            "failed",
            "ws-subprotocol auth needs a ws endpoint",
        ));
    }
    let method = http::Method::from_bytes(request.method.as_bytes())
        .ok()
        .filter(|method| *method != http::Method::CONNECT && *method != http::Method::TRACE)
        .ok_or_else(|| Refusal::new("invalid", "the method is not allowed"))?;
    let mut headers = request_headers(&request.headers)?;
    if let Some(secret) = endpoint_secret(state, endpoint).await?
        && let Some(value) = authorization(endpoint.auth, &secret)?
    {
        headers.insert(AUTHORIZATION, value);
    }
    let timeout = request.timeout_ms.map_or(DEFAULT_TIMEOUT, |ms| {
        Duration::from_millis(ms.into()).min(MAX_TIMEOUT)
    });
    let mut builder = client
        .request(method, url)
        .headers(headers)
        .timeout(timeout);
    if let Some(body) = &request.body_b64 {
        let body = STANDARD
            .decode(body)
            .map_err(|_| Refusal::new("invalid", "body_b64 is not base64"))?;
        builder = builder.body(body);
    }
    Ok(answer(req_id, builder).await)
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
