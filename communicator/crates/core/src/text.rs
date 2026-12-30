//! The widgets' words, and the ones put together from a value.

pub use crate::text_table::{Text, ENGLISH};

use crate::printf::{printf, Arg};

/// SteamVR holding the app to 1/(throttled + 1) of the refresh rate.
pub fn throttle_badge(hz: f64, throttled: i64) -> String {
    format!("Throttled to 1/{} of {hz:.0}Hz (reproj)", throttled + 1)
}

pub fn crash_log_kept(t: &Text, clock: &str) -> String {
    printf(t.crash_log_kept_format, &[Arg::S(clock)])
}
