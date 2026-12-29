//! The transparent MCP ingress: JSON-RPC from loopback clients to the page and back, without
//! looking into it. Wave 1, R3.
//!
//! What a message holds means something to the page alone. The bridge looks only at the envelope,
//! to know whether a `POST` waits for an answer.
//!
//! Sessions belong to the client, not to the page: they outlive a reload, and the next page is told
//! of one (`mcp.session_open`) before the first frame that names it. Calls do not: they fail when
//! the page goes.

mod guard;
mod server;
mod state;
pub mod stdio_proxy;

use std::sync::Arc;

use anyhow::{anyhow, bail};
use axum::routing::any;
use vr_lobby_minimal_bridge_proto::PageFrame;

use crate::contracts::{BridgeState, FeatureSeam, FrameSink};

/// The largest `POST` body: assets come inline, as base64.
pub const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;

pub struct McpFeature {
    pub state: BridgeState,
    ingress: Arc<state::Ingress>,
}

impl McpFeature {
    pub fn new(state: BridgeState) -> Self {
        Self {
            state,
            ingress: Arc::default(),
        }
    }

    /// The routes of `/mcp`, which the server mounts. None when the ingress is off.
    ///
    /// The server must give every request its peer's address (`ConnectInfo<SocketAddr>`):
    /// a request without one is refused.
    pub fn router(&self) -> axum::Router {
        if !self.enabled() {
            return axum::Router::new();
        }
        axum::Router::new()
            .route("/mcp", any(server::handle))
            .with_state(Arc::clone(&self.ingress))
    }

    fn enabled(&self) -> bool {
        self.state.config.features.mcp_ingress.enabled
    }
}

impl FeatureSeam for McpFeature {
    fn page_connected(&self, sink: FrameSink) {
        self.ingress.connect(Some(sink));
    }

    fn page_frame(&self, frame: PageFrame) -> anyhow::Result<()> {
        if !self.enabled() {
            bail!("mcp_ingress is disabled");
        }
        match frame {
            PageFrame::McpResponse { call_id, payload } => {
                self.ingress.answer(call_id, payload);
                Ok(())
            }
            PageFrame::McpNotifyClient {
                session_id,
                payload,
            } => self.ingress.notify_client(&session_id, payload),
            _ => Err(anyhow!("not an mcp frame")),
        }
    }

    fn page_disconnected(&self) {
        self.ingress.connect(None);
    }
}
