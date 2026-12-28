//! Shared-screen quality governor — exact port of `web/src/screen/shareQuality.ts`.
//!
//! Watches the viewer's own rendered frame rate while receiving a friend's screen share
//! and steps the requested limits down if decoding/drawing slows the headset down clearly
//! below baseline. Never steps back up automatically so quality cannot see-saw.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScreenLimits {
    pub max_pixels: u32,
    pub max_fps: u32,
}

/// Best first. From the seats a screen covers roughly 500–600 px of a Steam Frame eye buffer,
/// so 1080p already holds more detail than can be shown there.
pub const SHARE_TIERS: [ScreenLimits; 4] = [
    ScreenLimits {
        max_pixels: 1920 * 1080,
        max_fps: 30,
    },
    ScreenLimits {
        max_pixels: 1280 * 720,
        max_fps: 30,
    },
    ScreenLimits {
        max_pixels: 1280 * 720,
        max_fps: 15,
    },
    ScreenLimits {
        max_pixels: 960 * 540,
        max_fps: 15,
    },
];

/// Used until the viewer says otherwise.
#[allow(dead_code)]
pub const DEFAULT_SCREEN_LIMITS: ScreenLimits = SHARE_TIERS[0];

const WINDOW_MS: f64 = 3000.0;
/// Losing more than this share of the usual frame rate counts as the video being too much.
const SLOW_RATIO: f64 = 0.85;
const SLOW_WINDOWS: u32 = 2;
/// A gap this long is a paused or hidden session, not a slow one.
const PAUSE_MS: f64 = 1000.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShareEncoding {
    pub scale_resolution_down_by: f64,
    pub max_framerate: u32,
    pub max_bitrate: u32,
}

/// Sender settings that keep a `width` × `height` capture within the viewer's limits.
#[allow(dead_code)]
pub fn encoding_for(width: u32, height: u32, limits: ScreenLimits) -> ShareEncoding {
    let raw_scale = (((width as f64) * (height as f64)) / (limits.max_pixels as f64)).sqrt();
    let scale = if raw_scale.is_finite() {
        raw_scale.max(1.0)
    } else {
        1.0
    };
    let share = ((limits.max_pixels as f64) / (SHARE_TIERS[0].max_pixels as f64)).sqrt();
    ShareEncoding {
        scale_resolution_down_by: scale,
        max_framerate: limits.max_fps,
        // Text needs its bits, so bitrate falls with width rather than pixel count.
        max_bitrate: (6_000_000.0 * share).round() as u32,
    }
}

pub struct ShareGovernor {
    tier: usize,
    usual_fps: f64,
    window_start: Option<f64>,
    last_frame: f64,
    frames: u32,
    slow_windows: u32,
    receiving: bool,
    in_vr: bool,
}

impl Default for ShareGovernor {
    fn default() -> Self {
        Self::new(0)
    }
}

impl ShareGovernor {
    pub fn new(tier: usize) -> Self {
        Self {
            tier: tier.min(SHARE_TIERS.len() - 1),
            usual_fps: 0.0,
            window_start: None,
            last_frame: 0.0,
            frames: 0,
            slow_windows: 0,
            receiving: false,
            in_vr: false,
        }
    }

    pub fn limits(&self) -> ScreenLimits {
        SHARE_TIERS[self.tier]
    }

    #[allow(dead_code)]
    pub fn tier(&self) -> usize {
        self.tier
    }

    /// Call once per rendered frame; returns `true` when `limits()` just became stricter.
    pub fn frame(&mut self, now_ms: f64, receiving: bool, in_vr: bool) -> bool {
        if in_vr != self.in_vr {
            self.in_vr = in_vr;
            self.usual_fps = 0.0;
            self.restart();
        }
        if receiving != self.receiving {
            self.receiving = receiving;
            self.restart();
        }
        let Some(ws) = self.window_start else {
            self.window_start = Some(now_ms);
            self.last_frame = now_ms;
            self.frames = 0;
            return false;
        };
        if now_ms - self.last_frame > PAUSE_MS {
            self.window_start = Some(now_ms);
            self.last_frame = now_ms;
            self.frames = 0;
            return false;
        }
        self.last_frame = now_ms;
        self.frames += 1;
        let elapsed = now_ms - ws;
        if elapsed < WINDOW_MS {
            return false;
        }
        let fps = (self.frames as f64 * 1000.0) / elapsed;
        self.window_start = Some(now_ms);
        self.frames = 0;

        if !receiving {
            self.usual_fps = fps;
            return false;
        }
        // Joined with the share already running: headsets run at 72 Hz or more.
        let usual = if self.usual_fps > 0.0 {
            self.usual_fps
        } else if in_vr {
            72.0
        } else {
            0.0
        };
        self.slow_windows = if fps < usual * SLOW_RATIO {
            self.slow_windows + 1
        } else {
            0
        };
        if self.slow_windows < SLOW_WINDOWS || self.tier >= SHARE_TIERS.len() - 1 {
            return false;
        }
        self.slow_windows = 0;
        self.tier += 1;
        true
    }

    fn restart(&mut self) {
        self.window_start = None;
        self.slow_windows = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pump_fps(gov: &mut ShareGovernor, start_ms: f64, duration_ms: f64, fps: f64, receiving: bool, in_vr: bool) -> (f64, u32) {
        let step = 1000.0 / fps;
        let mut t = start_ms;
        let mut drops = 0u32;
        while t <= start_ms + duration_ms {
            if gov.frame(t, receiving, in_vr) {
                drops += 1;
            }
            t += step;
        }
        (t, drops)
    }

    #[test]
    fn steps_down_after_two_slow_windows_and_never_steps_back_up() {
        let mut gov = ShareGovernor::new(0);
        assert_eq!(gov.limits(), DEFAULT_SCREEN_LIMITS);

        // Establish 72 fps baseline with no share.
        let (t, drops) = pump_fps(&mut gov, 0.0, 3500.0, 72.0, false, true);
        assert_eq!(drops, 0);
        assert_eq!(gov.tier(), 0);

        // One slow window (50 fps < 72 * 0.85 = 61.2) does not step down yet.
        let (t, drops) = pump_fps(&mut gov, t, 3100.0, 50.0, true, true);
        assert_eq!(drops, 0);
        assert_eq!(gov.tier(), 0);

        // Second consecutive slow window steps down to 720p@30.
        let (t, drops) = pump_fps(&mut gov, t, 3100.0, 50.0, true, true);
        assert_eq!(drops, 1);
        assert_eq!(gov.limits(), SHARE_TIERS[1]);

        // Recovering to 72 fps never steps back up.
        let (_, drops) = pump_fps(&mut gov, t, 9000.0, 72.0, true, true);
        assert_eq!(drops, 0);
        assert_eq!(gov.limits(), SHARE_TIERS[1]);
    }

    #[test]
    fn uses_72hz_default_when_vr_starts_receiving_immediately() {
        let mut gov = ShareGovernor::new(0);
        let (_, drops) = pump_fps(&mut gov, 0.0, 6500.0, 55.0, true, true);
        assert_eq!(drops, 1);
        assert_eq!(gov.tier(), 1);
    }

    #[test]
    fn ignores_pause_gaps_and_clamps_at_lowest_tier() {
        let mut gov = ShareGovernor::new(SHARE_TIERS.len() - 1);
        let (_, drops) = pump_fps(&mut gov, 0.0, 7000.0, 20.0, true, true);
        assert_eq!(drops, 0);
        assert_eq!(gov.limits(), SHARE_TIERS[3]);

        // Pause gap > 1000 ms resets window without counting slow.
        let mut gov2 = ShareGovernor::new(0);
        assert!(!gov2.frame(0.0, true, true));
        assert!(!gov2.frame(2000.0, true, true));
        assert!(!gov2.frame(4000.0, true, true));
        assert_eq!(gov2.tier(), 0);
    }

    #[test]
    fn encoding_for_scales_and_caps_bitrate() {
        let enc = encoding_for(3840, 2160, SHARE_TIERS[1]);
        assert!((enc.scale_resolution_down_by - 3.0).abs() < 1e-6);
        assert_eq!(enc.max_framerate, 30);
        assert_eq!(enc.max_bitrate, 4_000_000);
    }
}
