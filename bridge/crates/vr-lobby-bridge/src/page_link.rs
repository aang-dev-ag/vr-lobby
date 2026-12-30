//! The one connected lobby client: sends it ops, matches up the replies, pushes frames to it.
//! The socket itself is in [`crate::http`]; this holds what outlives a connection.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use vr_lobby_bridge_proto::CLOSE_REPLACED;
use vr_lobby_bridge_proto::v2_page::{BridgeMessage, OpError};

pub const NO_PAGE_MESSAGE: &str = "No lobby page is connected. The player has to open the VR lobby in a browser on this computer and turn the agent on there. Ask them to do that, then try again.";

/// How long the client has to answer an op.
pub const OP_TIMEOUT: Duration = Duration::from_secs(5);
/// Hashing and saving 4 MiB takes the page longer than its other ops.
pub const PUT_TIMEOUT: Duration = Duration::from_secs(30);

/// Frames waiting to be written. A client that lets this many pile up is closed.
const OUTBOUND_QUEUE: usize = 1024;

/// An op that failed: the page's own `code`, or `no_page`, `page_gone` or `timeout` from here.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{code}: {message}")]
pub struct PageError {
    pub code: String,
    pub message: String,
}

impl PageError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid", message)
    }

    pub fn no_page() -> Self {
        Self::new("no_page", NO_PAGE_MESSAGE)
    }
}

/// What the socket writer is to do.
#[derive(Debug)]
pub enum Outbound {
    Frame(String),
    Close(u16, &'static str),
}

struct Connection {
    serial: u64,
    personas: bool,
    /// It said `script_approval`: it knows the question about a script.
    script_asks: bool,
    /// It said `puppet_voices`: it is told when a puppet's voice changes.
    voices: bool,
    tx: mpsc::Sender<Outbound>,
}

#[derive(Default)]
struct Inner {
    connection: Option<Connection>,
    pending: HashMap<u64, oneshot::Sender<Result<Value, PageError>>>,
    serial: u64,
    next_op: u64,
}

impl Inner {
    fn fail_pending(&mut self, message: &str) {
        for (_, waiting) in self.pending.drain() {
            let _ = waiting.send(Err(PageError::new("page_gone", message)));
        }
    }

    /// False when there is no client, or it is too far behind and was dropped.
    fn send(&mut self, frame: String) -> bool {
        let Some(connection) = &self.connection else {
            return false;
        };
        if connection.tx.try_send(Outbound::Frame(frame)).is_ok() {
            return true;
        }
        self.connection = None;
        self.fail_pending("The lobby page stopped reading and was disconnected.");
        false
    }
}

#[derive(Default)]
pub struct PageLink {
    inner: Mutex<Inner>,
}

impl PageLink {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn connected(&self) -> bool {
        self.lock().connection.is_some()
    }

    /// Makes a new client the page, closing the previous one. The serial names the connection in
    /// [`PageLink::detach`] and [`PageLink::resolve`].
    pub fn attach(&self) -> (u64, mpsc::Receiver<Outbound>) {
        let (tx, rx) = mpsc::channel(OUTBOUND_QUEUE);
        let mut inner = self.lock();
        inner.serial += 1;
        let serial = inner.serial;
        if let Some(old) = inner.connection.replace(Connection {
            serial,
            tx,
            personas: false,
            script_asks: false,
            voices: false,
        }) {
            inner.fail_pending("Another lobby page connected before this one answered. Try again.");
            let _ = old.tx.try_send(Outbound::Close(
                CLOSE_REPLACED,
                "replaced by another lobby page",
            ));
        }
        (serial, rx)
    }

    /// Whether the page that is connected said it knows `persona.*` frames.
    pub fn takes_personas(&self) -> bool {
        let inner = self.lock();
        inner.connection.as_ref().is_some_and(|c| c.personas)
    }

    pub fn set_takes_personas(&self, serial: u64) {
        if let Some(connection) = &mut self.lock().connection
            && connection.serial == serial
        {
            connection.personas = true;
        }
    }

    /// The connection that is the page, if it said it knows the question about a script
    /// (`script.prompt`): only such a page is asked, and only it is listened to for the answer.
    pub fn asks_scripts(&self) -> Option<u64> {
        let inner = self.lock();
        let connection = inner.connection.as_ref()?;
        connection.script_asks.then_some(connection.serial)
    }

    pub fn set_asks_scripts(&self, serial: u64) {
        if let Some(connection) = &mut self.lock().connection
            && connection.serial == serial
        {
            connection.script_asks = true;
        }
    }

    /// Whether the page that is connected said it knows the `voice.*` frames.
    pub fn takes_voices(&self) -> bool {
        let inner = self.lock();
        inner.connection.as_ref().is_some_and(|c| c.voices)
    }

    pub fn set_takes_voices(&self, serial: u64) {
        if let Some(connection) = &mut self.lock().connection
            && connection.serial == serial
        {
            connection.voices = true;
        }
    }

    /// The connection `serial` is gone. True when it was still the page.
    pub fn detach(&self, serial: u64) -> bool {
        let mut inner = self.lock();
        if inner.connection.as_ref().is_none_or(|c| c.serial != serial) {
            return false;
        }
        inner.connection = None;
        inner.fail_pending(
            "The lobby page went away before answering (closed or reloaded). Check with world_get.",
        );
        true
    }

    /// Whether `serial` is the page now: frames of a replaced one are not listened to.
    pub fn is_current(&self, serial: u64) -> bool {
        self.lock()
            .connection
            .as_ref()
            .is_some_and(|c| c.serial == serial)
    }

    /// Sends a frame, if there is a client.
    pub fn notify(&self, message: &BridgeMessage) {
        match serde_json::to_string(message) {
            Ok(frame) => {
                self.lock().send(frame);
            }
            Err(error) => tracing::error!(%error, "a frame could not be written"),
        }
    }

    /// The `sys.result` of an op. Late and unknown ids are ignored.
    pub fn resolve(&self, id: u64, ok: bool, result: Option<Value>, error: Option<OpError>) {
        let Some(waiting) = self.lock().pending.remove(&id) else {
            return;
        };
        let _ = waiting.send(if ok {
            Ok(result.unwrap_or(Value::Null))
        } else {
            let error = error.unwrap_or_else(|| OpError {
                code: "internal".into(),
                message: "unknown page error".into(),
            });
            Err(PageError::new(error.code, error.message))
        });
    }

    /// Has the client carry out `op`.
    pub async fn request(
        &self,
        op: &str,
        args: Value,
        timeout: Duration,
    ) -> Result<Value, PageError> {
        let (id, answer) = {
            let mut inner = self.lock();
            if inner.connection.is_none() {
                return Err(PageError::no_page());
            }
            inner.next_op += 1;
            let id = inner.next_op;
            let (tx, rx) = oneshot::channel();
            inner.pending.insert(id, tx);
            let message = BridgeMessage::Op {
                id,
                op: op.to_owned(),
                args,
            };
            let frame = serde_json::to_string(&message)
                .map_err(|e| PageError::new("internal", e.to_string()))?;
            if !inner.send(frame) {
                inner.pending.remove(&id);
                return Err(PageError::no_page());
            }
            (id, rx)
        };
        // Also when the caller stops waiting for this future.
        let _forget = Forget { link: self, id };
        match tokio::time::timeout(timeout, answer).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(PageError::new(
                "page_gone",
                "The lobby page went away before answering.",
            )),
            Err(_) => Err(PageError::new(
                "timeout",
                format!(
                    "The lobby page did not answer \"{op}\" within {} s. It may still be carried out: check with world_get before repeating it.",
                    timeout.as_secs_f64()
                ),
            )),
        }
    }
}

struct Forget<'a> {
    link: &'a PageLink,
    id: u64,
}

impl Drop for Forget<'_> {
    fn drop(&mut self) {
        self.link.lock().pending.remove(&self.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    async fn op(rx: &mut mpsc::Receiver<Outbound>) -> Value {
        match rx.recv().await.unwrap() {
            Outbound::Frame(text) => serde_json::from_str(&text).unwrap(),
            other => panic!("not a frame: {other:?}"),
        }
    }

    #[tokio::test]
    async fn ops_are_answered_by_id_and_fail_when_the_page_goes() {
        let link = std::sync::Arc::new(PageLink::default());
        let none = link.request("get", json!({}), OP_TIMEOUT).await;
        assert_eq!(none.unwrap_err().code, "no_page");

        let (serial, mut rx) = link.attach();
        let asking = tokio::spawn({
            let link = link.clone();
            async move { link.request("get", json!({}), OP_TIMEOUT).await }
        });
        let frame = op(&mut rx).await;
        assert_eq!(frame["type"], "sys.op");
        link.resolve(frame["id"].as_u64().unwrap(), true, Some(json!(1)), None);
        assert_eq!(asking.await.unwrap().unwrap(), json!(1));

        let asking = tokio::spawn({
            let link = link.clone();
            async move { link.request("get", json!({}), OP_TIMEOUT).await }
        });
        op(&mut rx).await;
        let (next, _rx2) = link.attach();
        assert_eq!(asking.await.unwrap().unwrap_err().code, "page_gone");
        assert!(matches!(
            rx.recv().await,
            Some(Outbound::Close(CLOSE_REPLACED, _))
        ));
        assert!(!link.detach(serial));
        assert!(link.detach(next));
        assert!(!link.connected());
    }

    #[tokio::test(start_paused = true)]
    async fn an_op_times_out() {
        let link = PageLink::default();
        let (_, _rx) = link.attach();
        let error = link
            .request("spawn", json!({}), OP_TIMEOUT)
            .await
            .unwrap_err();
        assert_eq!(error.code, "timeout");
        assert!(error.message.contains("within 5 s"), "{}", error.message);
    }
}
