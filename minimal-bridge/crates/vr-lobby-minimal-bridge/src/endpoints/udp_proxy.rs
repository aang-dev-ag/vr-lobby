//! A stream to a `udp` endpoint: each binary message of the page is a datagram, and each datagram
//! that comes back is one message.

use axum::extract::ws::{Message, WebSocket};
use bytes::Bytes;
use futures_util::future::BoxFuture;
use futures_util::{SinkExt, StreamExt};
use tokio::net::{UdpSocket, lookup_host};

use super::binary::{CLOSE_NORMAL, end, next};
use super::{StreamGuard, StreamRequest, address, nothing_extra, target_url, unreachable};
use crate::contracts::{EndpointConfig, Refusal, StreamTarget};

const MAX_DATAGRAM: usize = 65_535;

struct UdpTarget {
    upstream: UdpSocket,
    guard: StreamGuard,
}

/// A socket that hears the endpoint only.
async fn dial(host: &str, port: u16) -> Option<UdpSocket> {
    let there = lookup_host((host, port)).await.ok()?.next()?;
    let here = if there.is_ipv4() {
        "0.0.0.0:0"
    } else {
        "[::]:0"
    };
    let socket = UdpSocket::bind(here).await.ok()?;
    socket.connect(there).await.ok()?;
    Some(socket)
}

pub(super) async fn connect(
    endpoint: &EndpointConfig,
    request: &StreamRequest,
    guard: StreamGuard,
) -> Result<Box<dyn StreamTarget>, Refusal> {
    nothing_extra(request)?;
    let url = target_url(endpoint, None, None)?;
    let (host, port) = address(&url)?;
    let upstream = dial(host, port).await.ok_or_else(unreachable)?;
    Ok(Box::new(UdpTarget { upstream, guard }))
}

impl StreamTarget for UdpTarget {
    fn run(self: Box<Self>, socket: WebSocket) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let Self {
                upstream,
                mut guard,
            } = *self;
            let (mut page_tx, mut page_rx) = socket.split();
            let out = async {
                loop {
                    match next(&mut page_rx).await {
                        // Nobody there is no end: datagrams are not owed an answer.
                        Ok(datagram) => {
                            let _ = upstream.send(&datagram).await;
                        }
                        Err(close) => return close,
                    }
                }
            };
            let back = async {
                let mut buffer = vec![0u8; MAX_DATAGRAM];
                loop {
                    let Ok(length) = upstream.recv(&mut buffer).await else {
                        // Windows and Linux say here that a datagram found nobody.
                        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                        continue;
                    };
                    let datagram = Bytes::copy_from_slice(&buffer[..length]);
                    if page_tx.send(Message::Binary(datagram)).await.is_err() {
                        return None;
                    }
                }
            };
            let close = tokio::select! {
                () = guard.cancel.cancelled() => Some(CLOSE_NORMAL),
                close = out => close,
                close = back => close,
            };
            let unsupported = "a udp stream takes binary messages only";
            end(&mut page_tx, &mut guard, close, unsupported).await;
        })
    }
}
