//! Logs go to stderr and to a bounded set of daily files. Secrets are of the type that does not
//! print ([`crate::secrets::Secret`]), so none can reach them.

use tracing_appender::non_blocking::WorkerGuard;
use tracing_appender::rolling::{RollingFileAppender, Rotation};
use tracing_subscriber::EnvFilter;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

use crate::config_store::create_private_dir;
use crate::paths::Paths;

/// How many days of logs are kept.
const KEPT: usize = 5;
pub const FILTER_ENV: &str = "VR_LOBBY_BRIDGE_LOG";

fn filter() -> EnvFilter {
    EnvFilter::try_from_env(FILTER_ENV).unwrap_or_else(|_| EnvFilter::new("info"))
}

/// Logs to stderr only (commands that run and end).
pub fn init_console() {
    let _ = tracing_subscriber::registry()
        .with(EnvFilter::try_from_env(FILTER_ENV).unwrap_or_else(|_| EnvFilter::new("warn")))
        .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr))
        .try_init();
}

/// For what keeps running. The returned guard writes out what is buffered when it is dropped.
/// Without a place for files it still logs to stderr.
pub fn init_service(paths: &Paths) -> Option<WorkerGuard> {
    let files = create_private_dir(&paths.logs()).ok().and_then(|()| {
        RollingFileAppender::builder()
            .rotation(Rotation::DAILY)
            .filename_prefix("bridge")
            .filename_suffix("log")
            .max_log_files(KEPT)
            .build(paths.logs())
            .ok()
    });
    let (writer, guard) = match files.map(tracing_appender::non_blocking) {
        Some((writer, guard)) => (Some(writer), Some(guard)),
        None => (None, None),
    };
    let _ = tracing_subscriber::registry()
        .with(filter())
        .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr))
        .with(writer.map(|writer| {
            tracing_subscriber::fmt::layer()
                .with_ansi(false)
                .with_writer(writer)
        }))
        .try_init();
    guard
}
