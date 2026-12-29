//! A stream to a `tcp` endpoint: the page's binary messages are the byte stream, both ways.

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use bytes::BytesMut;
use futures_util::future::BoxFuture;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use url::Url;

use super::{CONNECT_TIMEOUT, StreamGuard, StreamRequest};
use crate::contracts::{EndpointAuth, EndpointConfig, Refusal, StreamTarget};

const READ_BYTES: usize = 32 * 1024;
/// "Unsupported data": a text message on a byte stream.
const CLOSE_UNSUPPORTED: u16 = 1003;
const CLOSE_NORMAL: u16 = 1000;

struct TcpTarget {
    upstream: TcpStream,
    guard: StreamGuard,
}

pub(super) async fn connect(
    endpoint: &EndpointConfig,
    request: &StreamRequest,
    guard: StreamGuard,
) -> Result<Box<dyn StreamTarget>, Refusal> {
    let extras = request.path_suffix.is_some() || request.query.is_some();
    if extras || !request.subprotocols.is_empty() {
        return Err(Refusal::new(
            "invalid",
            "a tcp endpoint takes no path or query",
        ));
    }
    if endpoint.auth != EndpointAuth::None {
        return Err(Refusal::new(
            "failed",
            "a tcp endpoint cannot present a secret",
        ));
    }
    let invalid = || Refusal::new("failed", "the endpoint's URL is not valid");
    let url = Url::parse(&endpoint.url).map_err(|_| invalid())?;
    let (Some(host), Some(port), "tcp") = (url.host_str(), url.port(), url.scheme()) else {
        return Err(invalid());
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((host, port))).await {
        Ok(Ok(upstream)) => {
            let _ = upstream.set_nodelay(true);
            Ok(Box::new(TcpTarget { upstream, guard }))
        }
        _ => Err(Refusal::new("failed", "could not connect to the endpoint")),
    }
}

/// Gives the close code for the page when it sent what a byte stream cannot carry.
async fn to_upstream(
    page: &mut (impl Stream<Item = Result<Message, axum::Error>> + Unpin),
    upstream: &mut (impl AsyncWrite + Unpin),
) -> Option<u16> {
    while let Some(Ok(message)) = page.next().await {
        match message {
            Message::Binary(bytes) => {
                if upstream.write_all(&bytes).await.is_err() {
                    break;
                }
            }
            Message::Text(_) => return Some(CLOSE_UNSUPPORTED),
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) => {}
        }
    }
    None
}

async fn to_page(
    upstream: &mut (impl AsyncRead + Unpin),
    page: &mut (impl Sink<Message, Error = axum::Error> + Unpin),
) -> Option<u16> {
    let mut buffer = BytesMut::new();
    loop {
        buffer.reserve(READ_BYTES);
        match upstream.read_buf(&mut buffer).await {
            Ok(0) | Err(_) => return Some(CLOSE_NORMAL),
            Ok(_) => {
                let bytes = buffer.split().freeze();
                if page.send(Message::Binary(bytes)).await.is_err() {
                    return None;
                }
            }
        }
    }
}

impl StreamTarget for TcpTarget {
    fn run(self: Box<Self>, socket: WebSocket) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let Self {
                mut upstream,
                mut guard,
            } = *self;
            let (mut up_rx, mut up_tx) = upstream.split();
            let (mut page_tx, mut page_rx) = socket.split();
            let close = tokio::select! {
                () = guard.cancel.cancelled() => Some(CLOSE_NORMAL),
                close = to_upstream(&mut page_rx, &mut up_tx) => close,
                close = to_page(&mut up_rx, &mut page_tx) => close,
            };
            if close == Some(CLOSE_UNSUPPORTED) {
                guard.ended.1 = Some("a tcp stream takes binary messages only".to_owned());
            }
            if let Some(code) = close {
                let frame = CloseFrame {
                    code,
                    reason: guard.ended.1.as_deref().unwrap_or_default().into(),
                };
                let _ = page_tx.send(Message::Close(Some(frame))).await;
            }
            let _ = up_tx.shutdown().await;
        })
    }
}
