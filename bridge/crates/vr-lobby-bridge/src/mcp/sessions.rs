//! MCP sessions: the SDK's own, at most [`MAX_SESSIONS`] of them. A new one past that closes the
//! one that has been idle longest.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::Stream;
use rmcp::model::{ClientJsonRpcMessage, ServerJsonRpcMessage};
use rmcp::transport::common::server_side_http::ServerSseMessage;
use rmcp::transport::streamable_http_server::session::local::{
    LocalSessionManager, LocalSessionManagerError,
};
use rmcp::transport::streamable_http_server::session::{SessionId, SessionManager};

use crate::hub::Hub;

pub const MAX_SESSIONS: usize = 32;
/// A session that is neither used nor evicted goes after this long.
const KEEP_ALIVE: Duration = Duration::from_secs(24 * 60 * 60);

pub struct Sessions {
    inner: LocalSessionManager,
    hub: Arc<Hub>,
    ids: Mutex<Vec<SessionId>>,
}

impl Sessions {
    pub fn new(hub: Arc<Hub>) -> Self {
        let mut inner = LocalSessionManager::default();
        inner.session_config.keep_alive = Some(KEEP_ALIVE);
        Self {
            inner,
            hub,
            ids: Mutex::default(),
        }
    }

    fn ids(&self) -> std::sync::MutexGuard<'_, Vec<SessionId>> {
        self.ids.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The idle session that has not been heard from the longest, if there is no room left.
    fn surplus(&self) -> Option<SessionId> {
        let ids = self.ids();
        if ids.len() < MAX_SESSIONS {
            return None;
        }
        ids.iter()
            .filter_map(|id| Some((id, self.hub.session_seen(id)?)))
            .filter(|(_, activity)| activity.open == 0)
            .min_by_key(|(_, activity)| activity.seen)
            .map(|(id, _)| id.clone())
    }

    /// Closes all of them: the bridge is stopping.
    pub async fn close_all(&self) {
        let ids = self.ids().clone();
        for id in ids {
            let _ = self.close_session(&id).await;
        }
    }
}

impl SessionManager for Sessions {
    type Error = LocalSessionManagerError;
    type Transport = <LocalSessionManager as SessionManager>::Transport;

    async fn create_session(&self) -> Result<(SessionId, Self::Transport), Self::Error> {
        if let Some(idle) = self.surplus() {
            self.close_session(&idle).await?;
        }
        let (id, transport) = self.inner.create_session().await?;
        self.ids().push(id.clone());
        self.hub.session_activity(&id, 0);
        Ok((id, transport))
    }

    fn initialize_session(
        &self,
        id: &SessionId,
        message: ClientJsonRpcMessage,
    ) -> impl Future<Output = Result<ServerJsonRpcMessage, Self::Error>> + Send {
        self.inner.initialize_session(id, message)
    }

    fn has_session(
        &self,
        id: &SessionId,
    ) -> impl Future<Output = Result<bool, Self::Error>> + Send {
        self.inner.has_session(id)
    }

    async fn close_session(&self, id: &SessionId) -> Result<(), Self::Error> {
        self.ids().retain(|other| other != id);
        // The agent leaves at once, even if one of its calls is still running.
        self.hub.session_closed(id);
        self.inner.close_session(id).await
    }

    fn create_stream(
        &self,
        id: &SessionId,
        message: ClientJsonRpcMessage,
    ) -> impl Future<
        Output = Result<impl Stream<Item = ServerSseMessage> + Send + Sync + 'static, Self::Error>,
    > + Send {
        self.inner.create_stream(id, message)
    }

    fn accept_message(
        &self,
        id: &SessionId,
        message: ClientJsonRpcMessage,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send {
        self.inner.accept_message(id, message)
    }

    fn create_standalone_stream(
        &self,
        id: &SessionId,
    ) -> impl Future<
        Output = Result<impl Stream<Item = ServerSseMessage> + Send + Sync + 'static, Self::Error>,
    > + Send {
        self.inner.create_standalone_stream(id)
    }

    fn resume(
        &self,
        id: &SessionId,
        last_event_id: String,
    ) -> impl Future<
        Output = Result<impl Stream<Item = ServerSseMessage> + Send + Sync + 'static, Self::Error>,
    > + Send {
        self.inner.resume(id, last_event_id)
    }
}
