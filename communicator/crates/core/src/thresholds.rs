//! Where numbers turn yellow (warn) and red (crit).

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Thresholds {
    /// The app's fps below this share of the refresh rate.
    pub fps_warn_ratio: f64,
    pub fps_crit_ratio: f64,
    /// GPU / CPU frame time over this share of the budget.
    pub frame_warn_ratio: f64,
    pub frame_crit_ratio: f64,
    pub reproj_warn_pct: f64,
    pub reproj_crit_pct: f64,
    pub temp_warn_c: f64,
    pub temp_crit_c: f64,
    /// At or below.
    pub battery_warn_pct: f64,
    pub battery_crit_pct: f64,
    /// The main supply rail (vph).
    pub power_warn_w: f64,
    pub power_crit_w: f64,
    /// The busiest core.
    pub cpu_warn_pct: f64,
    pub cpu_crit_pct: f64,
    pub gpu_warn_pct: f64,
    pub gpu_crit_pct: f64,
    /// At or below.
    pub wifi_warn_dbm: f64,
    pub wifi_crit_dbm: f64,
    pub controller_warn_pct: f64,
    pub controller_crit_pct: f64,
}

impl Default for Thresholds {
    fn default() -> Self {
        Self {
            fps_warn_ratio: 0.95,
            fps_crit_ratio: 0.75,
            frame_warn_ratio: 0.9,
            frame_crit_ratio: 1.0,
            reproj_warn_pct: 5.0,
            reproj_crit_pct: 20.0,
            temp_warn_c: 70.0,
            temp_crit_c: 80.0,
            battery_warn_pct: 30.0,
            battery_crit_pct: 15.0,
            power_warn_w: 13.0,
            power_crit_w: 16.0,
            cpu_warn_pct: 85.0,
            cpu_crit_pct: 97.0,
            gpu_warn_pct: 85.0,
            gpu_crit_pct: 95.0,
            wifi_warn_dbm: -70.0,
            wifi_crit_dbm: -78.0,
            controller_warn_pct: 20.0,
            controller_crit_pct: 10.0,
        }
    }
}
