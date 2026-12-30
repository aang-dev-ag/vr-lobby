//! What a session log keeps, and reading it out of the store.

use crate::metric::{id, PER_UPDATE_MS};
use crate::registry;
use crate::store::{MetricStore, MetricValue, Value};

/// How samples of a column add up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogKind {
    /// Averaged; gets a histogram.
    Gauge,
    /// Per-read counts, summed.
    Count,
    /// A running total: what it rose by.
    Cumulative,
    /// Rises are counted.
    Flag,
}

#[derive(Clone, Copy, Debug)]
pub struct LogColumn {
    pub id: u16,
    pub kind: LogKind,
    /// The histogram's plausible range; its end bins catch the rest.
    pub hist_min: f32,
    pub hist_max: f32,
    pub bins: usize,
    /// The histogram is written into the summary file.
    pub summary_hist: bool,
}

const fn gauge(id: u16, hist_min: f32, hist_max: f32, bins: usize) -> LogColumn {
    LogColumn { id, kind: LogKind::Gauge, hist_min, hist_max, bins, summary_hist: false }
}

const fn shown(id: u16, hist_min: f32, hist_max: f32, bins: usize) -> LogColumn {
    LogColumn { summary_hist: true, ..gauge(id, hist_min, hist_max, bins) }
}

const fn counter(id: u16, kind: LogKind) -> LogColumn {
    LogColumn { id, kind, hist_min: 0.0, hist_max: 0.0, bins: 0, summary_hist: false }
}

pub const LOG_COLUMNS: [LogColumn; 38] = [
    shown(id::FRAME_APP_FPS, 0.0, 150.0, 150),
    gauge(id::FRAME_DISPLAY_HZ, 0.0, 150.0, 150),
    shown(id::FRAME_GPU_MS, 0.0, 50.0, 200),
    shown(id::FRAME_CPU_MS, 0.0, 50.0, 200),
    gauge(id::FRAME_GPU_MAX_MS, 0.0, 100.0, 200),
    gauge(id::FRAME_CPU_MAX_MS, 0.0, 100.0, 200),
    gauge(id::FRAME_REPROJECTED_PCT, 0.0, 100.0, 100),
    counter(id::FRAME_DROPPED, LogKind::Count),
    counter(id::FRAME_THROTTLED, LogKind::Flag),
    gauge(id::CPU_USAGE_PCT, 0.0, 100.0, 100),
    gauge(id::CPU_MAX_CORE_PCT, 0.0, 100.0, 100),
    gauge(id::CPU_FASTEST_CLOCK_MHZ, 0.0, 4000.0, 200),
    gauge(id::GPU_BUSY_PCT, 0.0, 100.0, 100),
    gauge(id::GPU_CLOCK_MHZ, 0.0, 1500.0, 150),
    gauge(id::RAM_USED_GIB, 0.0, 16.0, 160),
    gauge(id::POWER_VPH_W, 0.0, 30.0, 300),
    gauge(id::POWER_RAILS_W, 0.0, 30.0, 300),
    gauge(id::BATTERY_PCT, 0.0, 100.0, 100),
    // The 2-cell pack: 7.4-8.5 V.
    gauge(id::BATTERY_VOLTAGE_V, 6.0, 9.0, 150),
    gauge(id::BATTERY_CURRENT_MA, -6000.0, 6000.0, 240),
    gauge(id::BATTERY_POWER_W, -30.0, 30.0, 240),
    gauge(id::TEMP_CPU_C, 0.0, 120.0, 240),
    gauge(id::TEMP_GPU_C, 0.0, 120.0, 240),
    gauge(id::TEMP_DDR_C, 0.0, 120.0, 240),
    gauge(id::TEMP_BATTERY_C, 0.0, 80.0, 160),
    gauge(id::TEMP_DISPLAY_C, 0.0, 120.0, 240),
    gauge(id::TEMP_EXHAUST_C, 0.0, 120.0, 240),
    gauge(id::TEMP_HEATSINK_C, 0.0, 120.0, 240),
    counter(id::THROTTLE_CPU, LogKind::Flag),
    counter(id::THROTTLE_GPU, LogKind::Flag),
    gauge(id::FAN_RPM, 0.0, 10_000.0, 100),
    gauge(id::NET_RX_MBPS, 0.0, 1000.0, 200),
    gauge(id::NET_TX_MBPS, 0.0, 1000.0, 200),
    gauge(id::NET_SIGNAL_DBM, -100.0, 0.0, 100),
    gauge(id::CTRL_LEFT_PCT, 0.0, 100.0, 100),
    gauge(id::CTRL_RIGHT_PCT, 0.0, 100.0, 100),
    gauge(id::SELF_CPU_PCT, 0.0, 100.0, 200),
    gauge(id::SELF_RSS_MIB, 0.0, 1024.0, 256),
];

/// Ok and sampled within 2.5 read intervals (at least 3 s), so a paused source does not count with its last value.
pub fn fresh_value(value: &MetricValue, id: u16, now: f64, per_update_sec: f64) -> bool {
    if !value.ok() || value.sampled_at < 0.0 {
        return false;
    }
    let interval = match registry::find(id) {
        Some(d) if d.interval_ms == PER_UPDATE_MS && per_update_sec > 0.0 => per_update_sec,
        Some(d) => f64::from(d.interval_ms) / 1000.0,
        None => 1.0,
    };
    now - value.sampled_at <= (2.5 * interval).max(3.0)
}

/// One value per column, NaN where there is none.
pub fn sample_columns(store: &MetricStore, columns: &[LogColumn], now: f64, per_update_sec: f64) -> Vec<f32> {
    let read = |c: &LogColumn| {
        let value = store.get(c.id).filter(|v| fresh_value(v, c.id, now, per_update_sec))?;
        match value.value {
            Ok(Value::F32(x)) => Some(x),
            Ok(Value::I32(x)) => Some(x as f32),
            Ok(Value::Enum(x)) => Some(x as f32),
            _ => None,
        }
    };
    columns.iter().map(|c| read(c).unwrap_or(f32::NAN)).collect()
}

pub fn any_value(values: &[f32]) -> bool {
    values.iter().any(|v| !v.is_nan())
}
