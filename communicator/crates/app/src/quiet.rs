//! Thresholds nothing crosses, for a panel without warning colours.

use comm_core::thresholds::Thresholds;

pub fn no_warnings() -> Thresholds {
    const NEVER: f64 = f64::MAX;
    Thresholds {
        fps_warn_ratio: 0.0,
        fps_crit_ratio: 0.0,
        frame_warn_ratio: NEVER,
        frame_crit_ratio: NEVER,
        reproj_warn_pct: NEVER,
        reproj_crit_pct: NEVER,
        temp_warn_c: NEVER,
        temp_crit_c: NEVER,
        battery_warn_pct: -1.0,
        battery_crit_pct: -1.0,
        power_warn_w: NEVER,
        power_crit_w: NEVER,
        cpu_warn_pct: NEVER,
        cpu_crit_pct: NEVER,
        gpu_warn_pct: NEVER,
        gpu_crit_pct: NEVER,
        wifi_warn_dbm: -NEVER,
        wifi_crit_dbm: -NEVER,
        controller_warn_pct: -1.0,
        controller_crit_pct: -1.0,
    }
}
