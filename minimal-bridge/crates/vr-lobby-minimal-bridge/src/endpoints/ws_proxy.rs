//! A stream to a `ws` endpoint: each message passed on as the same message, both ways.

use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message as PageMessage, WebSocket};
use futures_util::future::BoxFuture;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use http::header::{AUTHORIZATION, HeaderValue, SEC_WEBSOCKET_PROTOCOL};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::CloseFrame as UpstreamClose;
use tokio_tungstenite::tungstenite::{Error, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async_with_config};

use super::{
    CONNECT_TIMEOUT, StreamGuard, StreamRequest, authorization, endpoint_secret, target_url,
};
use crate::contracts::{BridgeState, EndpointAuth, EndpointConfig, Refusal, StreamTarget};
use crate::security::TOKEN_PROTOCOL;

/// How long closing waits for a side that does not read.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

type Upstream = WebSocketStream<MaybeTlsStream<TcpStream>>;
type Ended = (Option<u16>, Option<String>);

struct WsTarget {
    upstream: Box<Upstream>,
    guard: StreamGuard,
}

/// One subprotocol name, which cannot add a second one or a header.
fn is_token(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_graphic() && !br#"(),/:;<=>?@[\]{}""#.contains(&b))
}

pub(super) async fn connect(
    state: &BridgeState,
    endpoint: &EndpointConfig,
    request: StreamRequest,
    guard: StreamGuard,
) -> Result<Box<dyn StreamTarget>, Refusal> {
    let url = target_url(
        &endpoint.url,
        request.path_suffix.as_deref(),
        request.query.as_deref(),
    )?;
    if !matches!(url.scheme(), "ws" | "wss") {
        return Err(Refusal::new("failed", "the endpoint's URL is not valid"));
    }
    if !request.subprotocols.iter().all(|name| is_token(name)) {
        return Err(Refusal::new("invalid", "a subprotocol is not a token"));
    }
    let mut upstream = url
        .as_str()
        .into_client_request()
        .map_err(|_| Refusal::new("failed", "the endpoint's URL is not valid"))?;
    let mut protocols = request.subprotocols;
    if let Some(secret) = endpoint_secret(state, endpoint).await? {
        if let Some(value) = authorization(endpoint.auth, &secret)? {
            upstream.headers_mut().insert(AUTHORIZATION, value);
        } else if endpoint.auth == EndpointAuth::WsSubprotocol {
            // A second bridge takes the same pair: the configured secret replaces the page's,
            // as a subprotocol may be offered only once.
            if let Some(at) = protocols.iter().position(|name| name == TOKEN_PROTOCOL) {
                protocols.drain(at..protocols.len().min(at + 2));
            }
            let ours = [TOKEN_PROTOCOL.to_owned(), secret.expose().to_owned()];
            protocols.splice(0..0, ours);
        }
    }
    if !protocols.is_empty() {
        let mut value = HeaderValue::from_str(&protocols.join(", "))
            .map_err(|_| Refusal::new("failed", "the endpoint's secret cannot be sent"))?;
        value.set_sensitive(true);
        upstream.headers_mut().insert(SEC_WEBSOCKET_PROTOCOL, value);
    }
    // Nagle off: what goes through here is often live input or speech.
    let connecting = connect_async_with_config(upstream, None, true);
    match tokio::time::timeout(CONNECT_TIMEOUT, connecting).await {
        Ok(Ok((upstream, _))) => Ok(Box::new(WsTarget {
            upstream: Box::new(upstream),
            guard,
        })),
        _ => Err(Refusal::new("failed", "could not connect to the endpoint")),
    }
}

/// A close code that may be written on the wire.
fn sendable(code: u16) -> bool {
    !matches!(code, 1005 | 1006 | 1015)
}

async fn to_upstream(
    page: &mut (impl Stream<Item = Result<PageMessage, axum::Error>> + Unpin),
    upstream: &mut (impl Sink<Message, Error = Error> + Unpin),
) -> Ended {
    while let Some(Ok(message)) = page.next().await {
        let message = match message {
            PageMessage::Text(text) => Message::Text(text.as_str().into()),
            PageMessage::Binary(bytes) => Message::Binary(bytes),
            PageMessage::Close(frame) => {
                let frame = frame.filter(|f| sendable(f.code)).map(|f| UpstreamClose {
                    code: f.code.into(),
                    reason: f.reason.as_str().into(),
                });
                let _ = upstream.send(Message::Close(frame)).await;
                break;
            }
            PageMessage::Ping(_) | PageMessage::Pong(_) => continue,
        };
        if upstream.send(message).await.is_err() {
            break;
        }
    }
    (None, None)
}

async fn to_page(
    upstream: &mut (impl Stream<Item = Result<Message, Error>> + Unpin),
    page: &mut (impl Sink<PageMessage, Error = axum::Error> + Unpin),
) -> Ended {
    while let Some(Ok(message)) = upstream.next().await {
        let message = match message {
            Message::Text(text) => PageMessage::Text(text.as_str().into()),
            Message::Binary(bytes) => PageMessage::Binary(bytes),
            Message::Close(frame) => {
                let code = frame.as_ref().map(|f| u16::from(f.code));
                let reason = frame.map(|f| f.reason.as_str().to_owned());
                let close = code.filter(|c| sendable(*c)).map(|code| CloseFrame {
                    code,
                    reason: reason.as_deref().unwrap_or_default().into(),
                });
                let _ = page.send(PageMessage::Close(close)).await;
                return (code, reason.filter(|reason| !reason.is_empty()));
            }
            Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => continue,
        };
        if page.send(message).await.is_err() {
            break;
        }
    }
    (None, None)
}

impl StreamTarget for WsTarget {
    fn run(self: Box<Self>, socket: WebSocket) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let Self {
                upstream,
                mut guard,
            } = *self;
            let (mut up_tx, mut up_rx) = upstream.split();
            let (mut page_tx, mut page_rx) = socket.split();
            // Each direction waits on its own, so a slow one does not stop the other.
            guard.ended = tokio::select! {
                () = guard.cancel.cancelled() => (None, None),
                ended = to_upstream(&mut page_rx, &mut up_tx) => ended,
                ended = to_page(&mut up_rx, &mut page_tx) => ended,
            };
            let closing = futures_util::future::join(up_tx.close(), page_tx.close());
            let _ = tokio::time::timeout(CLOSE_TIMEOUT, closing).await;
        })
    }
}
