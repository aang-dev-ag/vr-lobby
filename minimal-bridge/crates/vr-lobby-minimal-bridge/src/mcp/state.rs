//! The sessions and open calls, and the way of their frames to the page.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use anyhow::{Context, bail};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use vr_lobby_minimal_bridge_proto::BridgeFrame;

use crate::contracts::{FrameSink, locked, random_id};

/// Sessions kept at one time; the longest unused idle one makes room.
const MAX_SESSIONS: usize = 256;
/// Requests waiting for the page at one time.
const MAX_CALLS: usize = 256;
/// Notifications a client's stream may be behind.
const STREAM_BUFFER: usize = 64;

/// Why a request of a client cannot be served.
#[derive(Debug, Clone, Copy)]
pub(super) enum Refused {
    NoPage,
    UnknownSession,
    Busy,
}

struct Session {
    tag: Option<String>,
    used: Instant,
    /// The connection of the page that knows of this session.
    announced: Option<u64>,
    /// The client's open `GET`.
    stream: Option<mpsc::Sender<Value>>,
}

struct Call {
    session_id: String,
    answer: oneshot::Sender<Value>,
}

#[derive(Default)]
struct Shared {
    sink: Option<FrameSink>,
    /// Counts the connections of pages.
    connection: u64,
    sessions: HashMap<String, Session>,
    calls: HashMap<u32, Call>,
    last_call: u32,
}

#[derive(Default)]
pub(super) struct Ingress {
    shared: Mutex<Shared>,
    /// Held while frames are sent, so that `mcp.session_open` comes first.
    order: tokio::sync::Mutex<()>,
}

impl Ingress {
    fn shared(&self) -> MutexGuard<'_, Shared> {
        locked(&self.shared)
    }

    /// The page came or went. Calls of the one before are never answered.
    pub(super) fn connect(&self, sink: Option<FrameSink>) {
        let mut shared = self.shared();
        shared.connection += 1;
        shared.sink = sink;
        shared.calls.clear();
    }

    pub(super) fn answer(&self, call_id: u32, payload: Value) {
        // The client may have given up: a late answer is dropped.
        if let Some(call) = self.shared().calls.remove(&call_id) {
            let _ = call.answer.send(payload);
        }
    }

    /// Without an open stream there is nobody to tell, which is not an error.
    pub(super) fn notify_client(&self, session_id: &str, payload: Value) -> anyhow::Result<()> {
        let mut shared = self.shared();
        let session = shared
            .sessions
            .get_mut(session_id)
            .context("no such mcp session")?;
        let Some(stream) = &session.stream else {
            return Ok(());
        };
        match stream.try_send(payload) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => bail!("the mcp client reads too slowly"),
            Err(mpsc::error::TrySendError::Closed(_)) => session.stream = None,
        }
        Ok(())
    }

    /// The session a `POST` belongs to: the one it names, or a new one.
    pub(super) async fn session(
        &self,
        named: Option<&str>,
        tag: Option<String>,
    ) -> Result<String, Refused> {
        let (id, evicted) = {
            let mut shared = self.shared();
            if shared.sink.is_none() {
                return Err(Refused::NoPage);
            }
            if let Some(id) = named {
                let session = shared.sessions.get_mut(id);
                session.ok_or(Refused::UnknownSession)?.used = Instant::now();
                return Ok(id.to_owned());
            }
            let evicted = shared.make_room()?;
            let id = random_id().map_err(|_| Refused::Busy)?;
            let session = Session {
                tag,
                used: Instant::now(),
                announced: None,
                stream: None,
            };
            shared.sessions.insert(id.clone(), session);
            (id, evicted)
        };
        if let Some((old, session)) = evicted {
            self.closed(old, session.announced, Vec::new()).await;
        }
        self.deliver(&id, None).await?;
        Ok(id)
    }

    /// Sends `frame` of a session, after `mcp.session_open` if this page has not had it.
    pub(super) async fn deliver(
        &self,
        session_id: &str,
        frame: Option<BridgeFrame>,
    ) -> Result<(), Refused> {
        let _order = self.order.lock().await;
        let (sink, connection, open) = {
            let shared = self.shared();
            let sink = shared.sink.clone().ok_or(Refused::NoPage)?;
            let session = shared.sessions.get(session_id);
            let session = session.ok_or(Refused::UnknownSession)?;
            let open = (session.announced != Some(shared.connection)).then(|| {
                BridgeFrame::McpSessionOpen {
                    session_id: session_id.to_owned(),
                    tag: session.tag.clone(),
                }
            });
            (sink, shared.connection, open)
        };
        if let Some(open) = open {
            sink.send(open).await.map_err(|_| Refused::NoPage)?;
            if let Some(session) = self.shared().sessions.get_mut(session_id) {
                session.announced = Some(connection);
            }
        }
        if let Some(frame) = frame {
            sink.send(frame).await.map_err(|_| Refused::NoPage)?;
        }
        Ok(())
    }

    /// Sends a request to the page and waits for its answer. Dropping this future, as when the
    /// client hangs up, cancels the call.
    pub(super) async fn call(
        self: &Arc<Self>,
        session_id: &str,
        payload: Value,
    ) -> Result<Value, Refused> {
        let (answer, answered) = oneshot::channel();
        let call_id = {
            let mut shared = self.shared();
            if shared.calls.len() >= MAX_CALLS {
                return Err(Refused::Busy);
            }
            shared.last_call = shared.last_call.wrapping_add(1);
            let call = Call {
                session_id: session_id.to_owned(),
                answer,
            };
            let call_id = shared.last_call;
            shared.calls.insert(call_id, call);
            call_id
        };
        let mut guard = CallGuard {
            ingress: Arc::clone(self),
            call_id,
            sent: false,
        };
        let request = BridgeFrame::McpRequest {
            session_id: session_id.to_owned(),
            call_id,
            payload,
        };
        self.deliver(session_id, Some(request)).await?;
        guard.sent = true;
        answered.await.map_err(|_| {
            if self.shared().sessions.contains_key(session_id) {
                Refused::NoPage
            } else {
                Refused::UnknownSession
            }
        })
    }

    /// The client's stream of notifications. A new one replaces the old.
    pub(super) fn listen(&self, session_id: &str) -> Result<mpsc::Receiver<Value>, Refused> {
        let mut shared = self.shared();
        if shared.sink.is_none() {
            return Err(Refused::NoPage);
        }
        let session = shared.sessions.get_mut(session_id);
        let session = session.ok_or(Refused::UnknownSession)?;
        let (sender, receiver) = mpsc::channel(STREAM_BUFFER);
        session.stream = Some(sender);
        session.used = Instant::now();
        Ok(receiver)
    }

    /// `DELETE`: the session, its stream and its calls end.
    pub(super) async fn close(&self, session_id: &str) -> Result<(), Refused> {
        let (announced, calls) = {
            let mut shared = self.shared();
            let session = shared.sessions.remove(session_id);
            let session = session.ok_or(Refused::UnknownSession)?;
            let calls: Vec<u32> = shared
                .calls
                .iter()
                .filter(|(_, call)| call.session_id == session_id)
                .map(|(id, _)| *id)
                .collect();
            for id in &calls {
                shared.calls.remove(id);
            }
            (session.announced, calls)
        };
        self.closed(session_id.to_owned(), announced, calls).await;
        Ok(())
    }

    /// Tells the page, if it knows of the session.
    async fn closed(&self, session_id: String, announced: Option<u64>, calls: Vec<u32>) {
        let _order = self.order.lock().await;
        let sink = {
            let shared = self.shared();
            (announced == Some(shared.connection))
                .then(|| shared.sink.clone())
                .flatten()
        };
        let Some(sink) = sink else { return };
        for call_id in calls {
            let _ = sink.send(BridgeFrame::McpCancel { call_id }).await;
        }
        let _ = sink.send(BridgeFrame::McpSessionClose { session_id }).await;
    }
}

impl Shared {
    /// Takes out the longest unused idle session when there is no place for another.
    fn make_room(&mut self) -> Result<Option<(String, Session)>, Refused> {
        if self.sessions.len() < MAX_SESSIONS {
            return Ok(None);
        }
        let idle = self.sessions.iter().filter(|(id, session)| {
            session.stream.as_ref().is_none_or(mpsc::Sender::is_closed)
                && !self.calls.values().any(|call| &call.session_id == *id)
        });
        let oldest = idle.min_by_key(|(_, session)| session.used);
        let oldest = oldest.map(|(id, _)| id.clone()).ok_or(Refused::Busy)?;
        Ok(self.sessions.remove_entry(&oldest))
    }
}

/// Forgets a call that is no longer waited for, and tells the page if it has it.
struct CallGuard {
    ingress: Arc<Ingress>,
    call_id: u32,
    sent: bool,
}

impl Drop for CallGuard {
    fn drop(&mut self) {
        let sink = {
            let mut shared = self.ingress.shared();
            // Gone already: answered, or ended with its session or page.
            if shared.calls.remove(&self.call_id).is_none() || !self.sent {
                return;
            }
            shared.sink.clone()
        };
        let Some(sink) = sink else { return };
        let cancel = BridgeFrame::McpCancel {
            call_id: self.call_id,
        };
        if let Err(mpsc::error::TrySendError::Full(cancel)) = sink.try_send(cancel)
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            runtime.spawn(async move { sink.send(cancel).await });
        }
    }
}
