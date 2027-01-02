//! A stream to a `tcp` endpoint, in TLS where its url says `tls`: the page's binary messages are the
//! byte stream, both ways.

use axum::extract::ws::{Message, WebSocket};
use bytes::BytesMut;
use futures_util::future::BoxFuture;
use futures_util::{Sink, SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::rustls::pki_types::ServerName;
use url::Url;

use super::binary::{CLOSE_NORMAL, end, next};
use super::secret::SecretLookup;
use super::{
    CONNECT_TIMEOUT, StreamGuard, StreamRequest, address, nothing_extra, target_url, unreachable,
};
use crate::contracts::{EndpointConfig, Refusal, StreamTarget};

const READ_BYTES: usize = 32 * 1024;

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
    secrets: &SecretLookup,
    endpoint: &EndpointConfig,
    request: &StreamRequest,
    guard: StreamGuard,
) -> Result<Box<dyn StreamTarget>, Refusal> {
    nothing_extra(request)?;
    let url = target_url(endpoint, None, None)?;
    let secret = secrets.get(endpoint).await?;
    let mut upstream = tokio::time::timeout(CONNECT_TIMEOUT, dial(&url))
        .await
        .ok()
        .flatten()
        .ok_or_else(unreachable)?;
    if let (Some(preamble), Some(secret)) = (&endpoint.preamble, secret) {
        let first = preamble.replace("{secret}", secret.expose());
        let sent = upstream.write_all(first.as_bytes()).await;
        sent.and(upstream.flush().await)
            .map_err(|_| unreachable())?;
    }
    Ok(Box::new(TcpTarget { upstream, guard }))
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
            let out = async {
                loop {
                    let bytes = match next(&mut page_rx).await {
                        Ok(bytes) => bytes,
                        Err(close) => return close,
                    };
                    // TLS keeps what it has not been told to send.
                    if up_tx.write_all(&bytes).await.is_err() || up_tx.flush().await.is_err() {
                        return None;
                    }
                }
            };
            let close = tokio::select! {
                () = guard.cancel.cancelled() => Some(CLOSE_NORMAL),
                close = out => close,
                close = to_page(&mut up_rx, &mut page_tx) => close,
            };
            let unsupported = "a tcp stream takes binary messages only";
            end(&mut page_tx, &mut guard, close, unsupported).await;
            let _ = up_tx.shutdown().await;
        })
    }
}
