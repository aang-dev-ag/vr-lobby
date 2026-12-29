//! Streamable HTTP on `/mcp`: `POST` for messages of the client, `GET` for those of the page,
//! `DELETE` to end a session.

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::Arc;

use axum::Json;
use axum::body::Body;
use axum::extract::{Query, Request, State};
use axum::http::header::{ALLOW, CONTENT_LENGTH};
use axum::http::{HeaderMap, HeaderName, Method, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use futures_util::{StreamExt, stream};
use serde_json::Value;
use vr_lobby_minimal_bridge_proto::BridgeFrame;

use super::state::{Ingress, Refused};
use super::{MAX_BODY_BYTES, guard};

const SESSION: HeaderName = HeaderName::from_static("mcp-session-id");

impl IntoResponse for Refused {
    fn into_response(self) -> Response {
        match self {
            Self::NoPage => (
                StatusCode::SERVICE_UNAVAILABLE,
                "no lobby page is connected",
            ),
            Self::UnknownSession => (StatusCode::NOT_FOUND, "no such session"),
            Self::Busy => (StatusCode::TOO_MANY_REQUESTS, "too much is open"),
        }
        .into_response()
    }
}

pub(super) async fn handle(State(ingress): State<Arc<Ingress>>, request: Request) -> Response {
    if let Some(reason) = guard::refusal(&request) {
        return (StatusCode::FORBIDDEN, reason).into_response();
    }
    match *request.method() {
        Method::POST => post(&ingress, request).await,
        Method::GET => get(&ingress, request.headers()),
        Method::DELETE => delete(&ingress, request.headers()).await,
        _ => (
            StatusCode::METHOD_NOT_ALLOWED,
            [(ALLOW, "GET, POST, DELETE")],
        )
            .into_response(),
    }
}

fn session_of(headers: &HeaderMap) -> Result<Option<&str>, Refused> {
    let header = headers.get(SESSION);
    header
        .map(|value| value.to_str().map_err(|_| Refused::UnknownSession))
        .transpose()
}

async fn read_body(headers: &HeaderMap, body: Body) -> Result<Vec<u8>, StatusCode> {
    let declared = headers
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok()?.parse::<usize>().ok());
    if declared.is_some_and(|length| length > MAX_BODY_BYTES) {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let mut bytes = Vec::new();
    let mut chunks = body.into_data_stream();
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.map_err(|_| StatusCode::BAD_REQUEST)?;
        if bytes.len() + chunk.len() > MAX_BODY_BYTES {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Whether the client waits for an answer: a method with an id. Its own answers to the page's
/// requests have an id too, but nothing comes back for them.
fn is_request(message: &Value) -> bool {
    message.as_object().is_some_and(|fields| {
        fields.contains_key("id") && !fields.contains_key("result") && !fields.contains_key("error")
    })
}

async fn post(ingress: &Arc<Ingress>, request: Request) -> Response {
    let tag = Query::<HashMap<String, String>>::try_from_uri(request.uri())
        .ok()
        .and_then(|Query(mut query)| query.remove("tag"));
    let (parts, body) = request.into_parts();
    let bytes = match read_body(&parts.headers, body).await {
        Ok(bytes) => bytes,
        Err(status) => return status.into_response(),
    };
    let Ok(payload) = serde_json::from_slice::<Value>(&bytes) else {
        return (StatusCode::BAD_REQUEST, "not JSON").into_response();
    };
    let waits = match &payload {
        Value::Object(_) => is_request(&payload),
        Value::Array(batch) if !batch.is_empty() => batch.iter().any(is_request),
        _ => return (StatusCode::BAD_REQUEST, "not a JSON-RPC message").into_response(),
    };
    match forward(ingress, &parts.headers, tag, payload, waits).await {
        Ok(response) => response,
        Err(refused) => refused.into_response(),
    }
}

async fn forward(
    ingress: &Arc<Ingress>,
    headers: &HeaderMap,
    tag: Option<String>,
    payload: Value,
    waits: bool,
) -> Result<Response, Refused> {
    let session_id = ingress.session(session_of(headers)?, tag).await?;
    let header = [(SESSION, session_id.clone())];
    if waits {
        let answer = ingress.call(&session_id, payload).await?;
        return Ok((header, Json(answer)).into_response());
    }
    let notify = BridgeFrame::McpNotify {
        session_id: session_id.clone(),
        payload,
    };
    ingress.deliver(&session_id, Some(notify)).await?;
    Ok((StatusCode::ACCEPTED, header).into_response())
}

fn get(ingress: &Ingress, headers: &HeaderMap) -> Response {
    let session_id = match session_of(headers) {
        Ok(Some(id)) => id,
        Ok(None) => return (StatusCode::BAD_REQUEST, "no Mcp-Session-Id").into_response(),
        Err(refused) => return refused.into_response(),
    };
    let receiver = match ingress.listen(session_id) {
        Ok(receiver) => receiver,
        Err(refused) => return refused.into_response(),
    };
    let events = stream::unfold(receiver, |mut receiver| async move {
        let payload = receiver.recv().await?;
        let event = Event::default().data(payload.to_string());
        Some((Ok::<_, Infallible>(event), receiver))
    });
    Sse::new(events)
        .keep_alive(KeepAlive::default())
        .into_response()
}

async fn delete(ingress: &Ingress, headers: &HeaderMap) -> Response {
    let closed = match session_of(headers) {
        Ok(Some(id)) => ingress.close(id).await,
        Ok(None) => return (StatusCode::BAD_REQUEST, "no Mcp-Session-Id").into_response(),
        Err(refused) => Err(refused),
    };
    match closed {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(refused) => refused.into_response(),
    }
}
