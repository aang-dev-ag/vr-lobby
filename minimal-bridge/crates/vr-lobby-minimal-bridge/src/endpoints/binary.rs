//! What the streams without messages of their own share, `tcp` and `udp`: the page sends binary
//! messages only, and is told how its stream ended.

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use bytes::Bytes;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};

use super::StreamGuard;

pub(super) const CLOSE_NORMAL: u16 = 1000;
/// "Unsupported data": a text message on a stream of bytes.
const CLOSE_UNSUPPORTED: u16 = 1003;

/// The page's next binary message, or at its end the close code for it: it has one if it sent a text.
pub(super) async fn next(page: &mut SplitStream<WebSocket>) -> Result<Bytes, Option<u16>> {
    while let Some(Ok(message)) = page.next().await {
        match message {
            Message::Binary(bytes) => return Ok(bytes),
            Message::Text(_) => return Err(Some(CLOSE_UNSUPPORTED)),
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) => {}
        }
    }
    Err(None)
}

/// Closes the page's socket with `code`, if there is one.
pub(super) async fn end(
    page: &mut SplitSink<WebSocket, Message>,
    guard: &mut StreamGuard,
    code: Option<u16>,
    unsupported: &str,
) {
    let Some(code) = code else { return };
    if code == CLOSE_UNSUPPORTED {
        guard.ended.1 = Some(unsupported.to_owned());
    }
    let reason = guard.ended.1.as_deref().unwrap_or_default().into();
    let close = Message::Close(Some(CloseFrame { code, reason }));
    let _ = page.send(close).await;
}
