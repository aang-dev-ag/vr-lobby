//! The two places where the server (`crate::http`) hands an upgraded WebSocket to a feature
//! without knowing it: a `stream.open` ticket, and a video source's binary socket.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::ws::WebSocket;
use futures_util::future::BoxFuture;

use super::{locked, random_id};

/// How long the page has to open the socket of a `stream.opened`.
pub const STREAM_TICKET_TTL: Duration = Duration::from_secs(10);
/// Tickets waiting at one time.
pub const MAX_STREAM_TICKETS: usize = 64;

/// What one `stream.open` leads to: the feature that serves the page's socket, usually holding
/// its connection to the endpoint already. Dropping it closes that connection.
pub trait StreamTarget: Send {
    fn run(self: Box<Self>, socket: WebSocket) -> BoxFuture<'static, ()>;
}

/// A target waiting for its socket.
pub struct StreamTicket {
    pub expires_at: Instant,
    pub target: Box<dyn StreamTarget>,
}

/// The tickets of `/minimal/v1/stream/{id}`. Each is taken once.
#[derive(Default)]
pub struct StreamRegistry {
    tickets: Mutex<HashMap<String, StreamTicket>>,
}

impl StreamRegistry {
    /// Gives the new `stream_id`, which cannot be guessed.
    pub fn register(&self, target: Box<dyn StreamTarget>) -> anyhow::Result<String> {
        let id = random_id()?;
        let mut tickets = locked(&self.tickets);
        let now = Instant::now();
        tickets.retain(|_, ticket| ticket.expires_at > now);
        anyhow::ensure!(
            tickets.len() < MAX_STREAM_TICKETS,
            "too many streams are waiting to be opened"
        );
        let ticket = StreamTicket {
            expires_at: now + STREAM_TICKET_TTL,
            target,
        };
        tickets.insert(id.clone(), ticket);
        Ok(id)
    }

    /// `None` for an id that is unknown, taken or too old.
    pub fn take(&self, stream_id: &str) -> Option<Box<dyn StreamTarget>> {
        let ticket = locked(&self.tickets).remove(stream_id)?;
        (ticket.expires_at > Instant::now()).then_some(ticket.target)
    }

    /// Drops the tickets that are too old, and gives how many.
    pub fn expire(&self) -> usize {
        let mut tickets = locked(&self.tickets);
        let before = tickets.len();
        let now = Instant::now();
        tickets.retain(|_, ticket| ticket.expires_at > now);
        before - tickets.len()
    }

    /// Forgets all of them, when the page goes.
    pub fn clear(&self) {
        locked(&self.tickets).clear();
    }
}

/// Serves the binary sockets of one video source, as often as one is opened.
pub trait VideoSocketHandler: Send + Sync {
    fn accept(self: Arc<Self>, socket: WebSocket) -> BoxFuture<'static, ()>;
}

/// The handlers of `/minimal/v1/video/{source_id}`.
#[derive(Default)]
pub struct VideoWsRegistry {
    handlers: Mutex<HashMap<String, Arc<dyn VideoSocketHandler>>>,
}

impl VideoWsRegistry {
    pub fn register(&self, source_id: impl Into<String>, handler: Arc<dyn VideoSocketHandler>) {
        locked(&self.handlers).insert(source_id.into(), handler);
    }

    pub fn lookup(&self, source_id: &str) -> Option<Arc<dyn VideoSocketHandler>> {
        locked(&self.handlers).get(source_id).cloned()
    }
}
