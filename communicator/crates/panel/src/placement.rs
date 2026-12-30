//! Placing the panel on the head or a wrist: the transform, the fade by viewing angle and what was last applied.

use crate::config::{Attachment, Config, WristPose};
use crate::rotation::panel_rotation;
use crate::Mat34;

/// How often the wrist panel is checked while its visibility is changing, seconds.
pub const WRIST_POLL_FADE_SEC: f64 = 1.0 / 30.0;
/// How often while it is fully shown or hidden; also how soon lost tracking is noticed.
pub const WRIST_POLL_STEADY_SEC: f64 = 0.1;
const WRIST_FADE_MAX_STEP_SEC: f64 = WRIST_POLL_FADE_SEC;
/// The angle over which it goes from shown to gone.
const FADE_BAND_DEG: f64 = 30.0;
const FADE_TIME_CONSTANT: f64 = 0.08;

fn from_rotation(r: [[f64; 3]; 3], position: [f64; 3]) -> Mat34 {
    std::array::from_fn(|row| {
        std::array::from_fn(|col| if col == 3 { position[row] as f32 } else { r[row][col] as f32 })
    })
}

/// Controller-relative. Based on "lying on top of the wrist" (pitch −90: face to the controller's +y, the panel's top
/// to its −z), so that each of yaw, pitch and roll has its own axis around the default.
pub fn wrist_transform(pose: &WristPose) -> Mat34 {
    let r = panel_rotation(pose.yaw, pose.pitch + 90.0, pose.roll);
    // Rx(−90°) on the left: row 1 becomes row 2 of r, row 2 becomes row 1 negated.
    let turned = [r[0], r[2], [-r[1][0], -r[1][1], -r[1][2]]];
    from_rotation(turned, [pose.x, pose.y, pose.z])
}

/// Relative to the device the panel is attached to (head or controller).
pub fn attachment_transform(config: &Config) -> Mat34 {
    if config.attachment != Attachment::Head {
        return wrist_transform(config.selected_wrist());
    }
    let r = panel_rotation(config.yaw_deg, config.pitch_deg, config.roll_deg);
    from_rotation(r, [config.pos_x, config.pos_y, config.pos_z])
}

/// `parent · local`.
pub fn compose(parent: &Mat34, local: &Mat34) -> Mat34 {
    std::array::from_fn(|row| {
        std::array::from_fn(|col| {
            let product: f32 = (0..3).map(|k| parent[row][k] * local[k][col]).sum();
            product + if col == 3 { parent[row][3] } else { 0.0 }
        })
    })
}

/// 1 while the face of the panel points within `fade_end_deg - 30°` of the head, 0 from `fade_end_deg` on, smooth
/// between. 0 if the two are in the same place or the numbers are broken.
pub fn wrist_facing_alpha(panel: &Mat34, head: &Mat34, fade_end_deg: f64) -> f64 {
    let to_head: [f64; 3] = std::array::from_fn(|i| f64::from(head[i][3] - panel[i][3]));
    let squared: f64 = to_head.iter().map(|v| v * v).sum();
    if !squared.is_finite() || squared < 1e-8 {
        return 0.0;
    }
    let length = squared.sqrt();
    let facing: f64 = (0..3).map(|i| f64::from(panel[i][2]) * to_head[i] / length).sum();
    if !facing.is_finite() {
        return 0.0;
    }
    let angle = facing.clamp(-1.0, 1.0).acos().to_degrees();
    let end = fade_end_deg.clamp(35.0, 90.0);
    let t = ((end - angle) / FADE_BAND_DEG).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Approaches the target with an 80 ms time constant, whatever the calling interval.
pub fn smooth_wrist_alpha(current: f64, target: f64, elapsed: f64) -> f64 {
    target + (current - target) * (-elapsed.max(0.0) / FADE_TIME_CONSTANT).exp()
}

pub fn wrist_poll_interval(alpha: f64, target: f64) -> f64 {
    let changing = (alpha - target).abs() > 0.01;
    let in_band = target > 0.001 && target < 0.999;
    if changing || in_band {
        WRIST_POLL_FADE_SEC
    } else {
        WRIST_POLL_STEADY_SEC
    }
}

/// How much of the panel to show, over time.
#[derive(Default)]
pub struct WristFade {
    alpha: f64,
    last: Option<f64>,
    device: Option<u32>,
    active: bool,
}

impl WristFade {
    /// One step. `active` false (hidden or not tracked) is 0 at once; a new device, or coming back, fades in from 0.
    pub fn update(&mut self, wrist: bool, active: bool, device: u32, target: f64, now: f64) -> f64 {
        let start = !self.active || self.device != Some(device) || self.last.is_none();
        let elapsed = match self.last {
            Some(last) if !start => (now - last).clamp(0.0, WRIST_FADE_MAX_STEP_SEC),
            _ => 0.0,
        };
        (self.last, self.device, self.active) = (Some(now), Some(device), active);
        if !active || start {
            self.alpha = 0.0;
        }
        if active {
            self.alpha = if wrist { smooth_wrist_alpha(self.alpha, target, elapsed) } else { 1.0 };
        }
        self.alpha
    }

    pub fn alpha(&self) -> f64 {
        self.alpha
    }
}

/// The opacity and visibility OpenVR last took, so only changes are sent and refused ones are retried.
#[derive(Default)]
pub struct Presentation {
    alpha: Option<f64>,
    shown: bool,
}

impl Presentation {
    /// `alpha` 0 hides. Returns true if something was refused and has to be retried. A panel is not shown while its
    /// old opacity could not be replaced.
    pub fn apply(
        &mut self,
        alpha: f64,
        set_alpha: impl FnOnce(f64) -> bool,
        set_visible: impl FnOnce(bool) -> bool,
    ) -> bool {
        let mut retry = false;
        let changed = self.alpha.is_none_or(|old| (alpha - old).abs() > 0.001 || (alpha == 0.0 && old != 0.0));
        if changed {
            if set_alpha(alpha) {
                self.alpha = Some(alpha);
            } else {
                retry = true;
            }
        }
        let show = alpha > 0.001;
        if show != self.shown && (!show || !retry) {
            if set_visible(show) {
                self.shown = show;
            } else {
                retry = true;
            }
        }
        retry
    }

    pub fn shown(&self) -> bool {
        self.shown
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_wrist_lies_on_top_facing_up() {
        let m = wrist_transform(&WristPose::default());
        // Third column: the face. Second column: the panel's top.
        assert!((m[1][2] - 1.0).abs() < 1e-6, "{m:?}");
        assert!((m[2][1] + 1.0).abs() < 1e-6, "{m:?}");
        assert_eq!([m[0][3], m[1][3], m[2][3]], [0.0, 0.05, 0.08]);
    }

    #[test]
    fn faces_fade_by_angle() {
        let panel: Mat34 = [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0]];
        let at = |x: f32, z: f32| [[1.0, 0.0, 0.0, x], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, z]];
        assert_eq!(wrist_facing_alpha(&panel, &at(0.0, 0.5), 75.0), 1.0);
        assert_eq!(wrist_facing_alpha(&panel, &at(0.5, 0.0), 75.0), 0.0);
        let half = wrist_facing_alpha(&panel, &at(0.866, 0.5), 75.0);
        assert!((half - 0.5).abs() < 0.01, "{half}");
        assert_eq!(wrist_facing_alpha(&panel, &at(0.0, 0.0), 75.0), 0.0);
    }

    #[test]
    fn fade_starts_from_nothing_and_refusals_are_retried() {
        let mut fade = WristFade::default();
        assert_eq!(fade.update(true, true, 1, 1.0, 0.0), 0.0);
        let step = fade.update(true, true, 1, 1.0, 0.033);
        assert!(step > 0.2 && step < 0.5, "{step}");
        assert_eq!(fade.update(true, false, 1, 1.0, 0.066), 0.0);
        assert_eq!(fade.update(false, true, 0, 1.0, 1.0), 1.0);

        let mut shown = Presentation::default();
        assert!(shown.apply(1.0, |_| false, |_| true));
        assert!(!shown.shown());
        assert!(!shown.apply(1.0, |_| true, |_| true));
        assert!(shown.shown());
        assert!(!shown.apply(0.0, |_| true, |_| true));
        assert!(!shown.shown());
    }
}
