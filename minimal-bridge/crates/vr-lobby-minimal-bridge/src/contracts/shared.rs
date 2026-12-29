//! What more than one module needs: refusals and how they reach the page, the page's connection
//! as a feature keeps it, and small helpers.

use std::borrow::Cow;
use std::sync::{Mutex, MutexGuard, PoisonError};

use tokio_util::sync::CancellationToken;
use vr_lobby_minimal_bridge_proto::BridgeFrame;

use super::FrameSink;

/// What fits an 8 MiB frame once in base64, with room for the rest of the frame.
pub const MAX_BODY_BYTES: usize = 6 * 1024 * 1024 - 64 * 1024;

/// The guard, even after a panic elsewhere: nothing is left half done where the bridge locks.
pub fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// An id that cannot be guessed: 16 random bytes in hex.
pub fn random_id() -> Result<String, getrandom::Error> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Why a request is not carried out: the `code` and `message` of an `error` frame.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct Refusal {
    pub code: &'static str,
    pub message: Cow<'static, str>,
}

impl Refusal {
    pub fn new(code: &'static str, message: impl Into<Cow<'static, str>>) -> Self {
        let message = message.into();
        Self { code, message }
    }

    pub fn frame(self, req_id: Option<u32>) -> BridgeFrame {
        BridgeFrame::Error {
            req_id,
            code: self.code.to_owned(),
            message: self.message.into_owned(),
        }
    }
}

/// Sends without waiting for room. Outside a runtime, as when the bridge stops, nothing is sent.
pub fn send_frame(sink: &FrameSink, frame: BridgeFrame) {
    let sink = sink.clone();
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn(async move {
            // A page that has gone needs no answer.
            let _ = sink.send(frame).await;
        });
    }
}

pub fn send_error(sink: &FrameSink, req_id: Option<u32>, refusal: Refusal) {
    send_frame(sink, refusal.frame(req_id));
}

/// The connection of the page: where to answer, and what ends with it.
#[derive(Clone)]
pub struct PageSession {
    pub sink: FrameSink,
    pub cancel: CancellationToken,
}

impl PageSession {
    pub fn new(sink: FrameSink) -> Self {
        let cancel = CancellationToken::new();
        Self { sink, cancel }
    }

    pub fn send(&self, frame: BridgeFrame) {
        send_frame(&self.sink, frame);
    }

    pub fn refuse(&self, req_id: u32, refusal: Refusal) {
        send_error(&self.sink, Some(req_id), refusal);
    }
}
