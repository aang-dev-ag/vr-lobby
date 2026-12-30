//! A stream to a `tcp` endpoint, in TLS where its url says `tls`: the page's binary messages are the
//! byte stream, both ways.

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use bytes::BytesMut;
use futures_util::future::BoxFuture;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::rustls::pki_types::ServerName;
use url::Url;

use super::{
    CONNECT_TIMEOUT, StreamGuard, StreamRequest, address, endpoint_secret, nothing_extra,
    target_url,
};
use crate::contracts::{BridgeState, EndpointConfig, Refusal, StreamTarget};

const READ_BYTES: usize = 32 * 1024;
/// "Unsupported data": a text message on a byte stream.
const CLOSE_UNSUPPORTED: u16 = 1003;
const CLOSE_NORMAL: u16 = 1000;

trait Bytes: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Bytes for T {}

struct TcpTarget {
    upstream: Box<dyn Bytes>,
    guard: StreamGuard,
}

async fn dial(url: &Url) -> Option<Box<dyn Bytes>> {
    let (host, port) = address(url).ok()?;
    let plain = TcpStream::connect((host, port)).await.ok()?;
    let _ = plain.set_nodelay(true);
    if url.scheme() != "tls" {
        return Some(Box::new(plain));
    }
    let name = ServerName::try_from(host.to_owned()).ok()?;
    let secured = crate::tls::connector().ok()?.connect(name, plain).await;
    Some(Box::new(secured.ok()?))
}

pub(super) async fn connect(
    state: &BridgeState,
    endpoint: &EndpointConfig,
    request: &StreamRequest,
    guard: StreamGuard,
) -> Result<Box<dyn StreamTarget>, Refusal> {
    nothing_extra(request)?;
    let url = target_url(endpoint, None, None)?;
    let failed = || Refusal::new("failed", "could not connect to the endpoint");
    let mut upstream = tokio::time::timeout(CONNECT_TIMEOUT, dial(&url))
        .await
        .ok()
        .flatten()
        .ok_or_else(failed)?;
    if let (Some(preamble), Some(secret)) =
        (&endpoint.preamble, endpoint_secret(state, endpoint).await?)
    {
        let first = preamble.replace("{secret}", secret.expose());
        let sent = upstream.write_all(first.as_bytes()).await;
        sent.and(upstream.flush().await).map_err(|_| failed())?;
    }
    Ok(Box::new(TcpTarget { upstream, guard }))
}

/// Gives the close code for the page when it sent what a byte stream cannot carry.
async fn to_upstream(
    page: &mut (impl Stream<Item = Result<Message, axum::Error>> + Unpin),
    upstream: &mut (impl AsyncWrite + Unpin),
) -> Option<u16> {
    while let Some(Ok(message)) = page.next().await {
        match message {
            Message::Binary(bytes) => {
                // TLS keeps what it has not been told to send.
                if upstream.write_all(&bytes).await.is_err() || upstream.flush().await.is_err() {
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
                upstream,
                mut guard,
            } = *self;
            let (mut up_rx, mut up_tx) = tokio::io::split(upstream);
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
