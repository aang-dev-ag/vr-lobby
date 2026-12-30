//! The interfaces shared by the modules, frozen before they are written
//! (docs/MINIMAL-BRIDGE-PLAN.md, §3.2 and §4): the configuration, secrets, the two WebSocket
//! handoffs and the seam by which the page's connection drives each feature.

mod config_types;
mod handoff;
mod secret;
mod shared;

use std::sync::Arc;

use vr_lobby_minimal_bridge_proto::{BridgeFrame, PageFrame};

pub use config_types::*;
pub use handoff::*;
pub use secret::*;
pub use shared::*;

/// Where a feature sends its frames to the page. A new one for every connection.
pub type FrameSink = tokio::sync::mpsc::Sender<BridgeFrame>;

/// What every feature is built from.
#[derive(Clone)]
pub struct BridgeState {
    pub config: Arc<Config>,
    pub secrets: Arc<dyn SecretResolver>,
    pub streams: Arc<StreamRegistry>,
    pub video_sockets: Arc<VideoWsRegistry>,
}

/// One feature as the server of `/minimal/v1` sees it. It gets only the frames that are its own,
/// and answers through the sink of the current connection. No call blocks: longer work is a task
/// of the feature's.
pub trait FeatureSeam: Send + Sync {
    /// A page finished its handshake. Replaces any earlier one.
    fn page_connected(&self, sink: FrameSink);

    /// An error is answered to the page as an `error` frame.
    fn page_frame(&self, frame: PageFrame) -> anyhow::Result<()>;

    fn page_disconnected(&self);

    /// Gives up the request `req_id`, if it is this feature's and not yet answered.
    fn cancel(&self, _req_id: u32) {}
}
