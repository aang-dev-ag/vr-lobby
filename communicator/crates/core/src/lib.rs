//! The platform-free core of the panel, ported from `core/` of frame-perf-overlay (MIT, © sasaken1102r and
//! contributors). Added here: the lobby widget and its metrics.

pub mod atomic;
pub mod layout;
pub mod layout_edit;
pub mod log;
pub mod metric;
pub mod printf;
pub mod reason;
pub mod registry;
pub mod scheduler;
pub mod series;
pub mod session;
pub mod store;
pub mod text;
mod text_table;
pub mod thresholds;

pub use metric::{SourceId, WidgetType, WireType};
pub use reason::Reason;
