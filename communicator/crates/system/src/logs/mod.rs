//! What is written to disk: session logs, recordings, the crash recorder's ring and why the last run was powered off.

pub mod crash;
pub mod power_off;
pub mod service;

pub use service::{LogsState, RecordStatus, SaveStatus, SessionService};
