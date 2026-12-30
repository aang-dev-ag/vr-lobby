//! fpsVR-style session logs: kept in RAM during play and written once when a game ends. Each column keeps running
//! stats and a histogram (p95 without keeping every sample) beside a timeline.

mod columns;
pub mod export;
pub mod files;
mod recent;
mod session;
mod stats;
mod timeline;

pub use columns::{any_value, fresh_value, sample_columns, LogColumn, LogKind, LOG_COLUMNS};
pub use recent::RecentRing;
pub use session::{SessionData, SessionLog};
pub use stats::{ColumnStats, Histogram};
pub use timeline::{Row, Timeline};

/// Sessions with less data than this are not saved.
pub const MIN_SESSION_SEC: i64 = 60;
/// 1 s rows up to here,
pub const FULL_RATE_SEC: i64 = 4 * 3600;
/// then 5 s rows,
pub const DOWNSAMPLED_STEP_SEC: i64 = 5;
/// and past this size the whole timeline is halved again.
pub const TIMELINE_CAP_BYTES: usize = 4 << 20;
/// Save's window.
pub const RECENT_SEC: usize = 600;
pub const KEEP_SESSIONS: usize = 10;
pub const KEEP_SAVES: usize = 20;
pub const KEEP_CRASH_LOGS: usize = 5;

#[cfg(test)]
mod tests;
