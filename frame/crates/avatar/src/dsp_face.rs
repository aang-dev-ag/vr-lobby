//! Minimal Steam Frame v1 `FaceDriver`: 48 kHz mono RMS + simple low/high band
//! split (~1.2 kHz crossover) + OpenXR eye gaze (with micro-saccade fallback) +
//! natural asymmetric procedural blinks (~50 ms close, ~135 ms open).

use vr_lobby_proto::arkit;

use crate::types::{FaceDriver, FaceFrame};

const SAMPLE_RATE_HZ: f32 = 48_000.0;
const LOWPASS_CUTOFF_HZ: f32 = 1_200.0;

pub struct MinimalDspFaceDriver {
    lp_alpha: f32,
    lp_state: f32,
    pending_rms: f32,
    pending_low: f32,
    pending_high: f32,
    pending_frames: u32,
    smoothed_rms: f32,
    smoothed_jaw: f32,
    speaking_hold_ms: f32,
    // Eye gaze (OpenXR XR_EXT_eye_gaze_interaction when tracked)
    tracked_gaze: Option<[f32; 2]>,
    next_saccade_ms: f32,
    target_gaze: [f32; 2],
    current_gaze: [f32; 2],
    // Procedural blink
    next_blink_ms: f32,
    blink_phase_ms: f32,
    pending_double_blink: bool,
    rng_state: u32,
}

impl Default for MinimalDspFaceDriver {
    fn default() -> Self {
        Self::new()
    }
}

impl MinimalDspFaceDriver {
    pub fn new() -> Self {
        let rc = 1.0 / (2.0 * std::f32::consts::PI * LOWPASS_CUTOFF_HZ);
        let dt = 1.0 / SAMPLE_RATE_HZ;
        let lp_alpha = dt / (rc + dt);
        Self {
            lp_alpha,
            lp_state: 0.0,
            pending_rms: 0.0,
            pending_low: 0.0,
            pending_high: 0.0,
            pending_frames: 0,
            smoothed_rms: 0.0,
            smoothed_jaw: 0.0,
            speaking_hold_ms: 0.0,
            tracked_gaze: None,
            next_saccade_ms: 700.0,
            target_gaze: [0.0, 0.0],
            current_gaze: [0.0, 0.0],
            next_blink_ms: 2600.0,
            blink_phase_ms: -1.0,
            pending_double_blink: false,
            rng_state: 0x1234_5678,
        }
    }

    fn next_rand01(&mut self) -> f32 {
        // Simple deterministic xorshift32 PRNG (no extra crate dependency).
        let mut x = self.rng_state;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.rng_state = x;
        (x as f32) / (u32::MAX as f32)
    }
}

impl FaceDriver for MinimalDspFaceDriver {
    fn id(&self) -> &'static str {
        "minimal-dsp-v1"
    }

    fn push_pcm(&mut self, samples_48k: &[f32]) {
        if samples_48k.is_empty() {
            return;
        }
        let mut sum_sq = 0.0f32;
        let mut low_sq = 0.0f32;
        let mut high_sq = 0.0f32;
        for &s in samples_48k {
            self.lp_state += self.lp_alpha * (s - self.lp_state);
            let low = self.lp_state;
            let high = s - low;
            sum_sq += s * s;
            low_sq += low * low;
            high_sq += high * high;
        }
        let inv_n = 1.0 / samples_48k.len() as f32;
        let rms = (sum_sq * inv_n).sqrt() * 4.2;
        let low = (low_sq * inv_n).sqrt() * 4.5;
        let high = (high_sq * inv_n).sqrt() * 5.0;
        self.pending_rms = self.pending_rms.max(rms.clamp(0.0, 1.0));
        self.pending_low = self.pending_low.max(low.clamp(0.0, 1.0));
        self.pending_high = self.pending_high.max(high.clamp(0.0, 1.0));
        self.pending_frames += 1;
    }

    fn set_eye_gaze(&mut self, yaw_deg: f32, pitch_deg: f32, tracked: bool) {
        if tracked {
            self.tracked_gaze = Some([yaw_deg.clamp(-60.0, 60.0), pitch_deg.clamp(-60.0, 60.0)]);
        } else {
            self.tracked_gaze = None;
        }
    }

    fn update(&mut self, dt_ms: f32, now_ms: u32) -> FaceFrame {
        let dt = dt_ms.clamp(0.0, 100.0);
        let instant_rms = if self.pending_frames > 0 {
            self.pending_rms
        } else {
            0.0
        };
        let low_band = if self.pending_frames > 0 {
            self.pending_low
        } else {
            0.0
        };
        let high_band = if self.pending_frames > 0 {
            self.pending_high
        } else {
            0.0
        };
        self.pending_rms = 0.0;
        self.pending_low = 0.0;
        self.pending_high = 0.0;
        self.pending_frames = 0;

        let rms_alpha = 1.0 - (-dt / 45.0).exp();
        self.smoothed_rms += (instant_rms - self.smoothed_rms) * rms_alpha;
        if self.smoothed_rms > 0.08 {
            self.speaking_hold_ms = 220.0;
        } else {
            self.speaking_hold_ms = (self.speaking_hold_ms - dt).max(0.0);
        }
        let speaking = self.speaking_hold_ms > 0.0;

        let mut frame = FaceFrame::neutral(now_ms);
        let target_jaw = if speaking {
            (self.smoothed_rms * 0.85 + low_band * 0.45).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let jaw_alpha = 1.0 - (-dt / 38.0).exp();
        self.smoothed_jaw += (target_jaw - self.smoothed_jaw) * jaw_alpha;

        let jaw_byte = (self.smoothed_jaw * 255.0).round().clamp(0.0, 255.0) as u8;
        let smile_byte = if speaking {
            ((high_band * 1.4).clamp(0.0, 0.7) * 255.0).round() as u8
        } else {
            0
        };
        let funnel_byte = if speaking {
            ((low_band - high_band * 0.6).clamp(0.0, 0.65) * 255.0).round() as u8
        } else {
            0
        };
        let brow_byte = if speaking {
            ((self.smoothed_rms * 0.55).clamp(0.0, 0.65) * 255.0).round() as u8
        } else {
            0
        };

        frame.arkit52[arkit::JAW_OPEN] = jaw_byte;
        frame.arkit52[arkit::MOUTH_SMILE_LEFT] = smile_byte;
        frame.arkit52[arkit::MOUTH_SMILE_RIGHT] = smile_byte;
        frame.arkit52[arkit::MOUTH_FUNNEL] = funnel_byte;
        frame.arkit52[arkit::MOUTH_LOWER_DOWN_LEFT] = (jaw_byte as f32 * 0.35).round() as u8;
        frame.arkit52[arkit::MOUTH_LOWER_DOWN_RIGHT] = (jaw_byte as f32 * 0.35).round() as u8;
        frame.arkit52[arkit::BROW_INNER_UP] = brow_byte;

        // Asymmetric procedural blink (50 ms close, 20 ms hold, 135 ms open).
        if self.blink_phase_ms < 0.0 {
            self.next_blink_ms -= dt;
            if self.next_blink_ms <= 0.0 {
                self.blink_phase_ms = 0.0;
                if self.pending_double_blink {
                    self.pending_double_blink = false;
                    self.next_blink_ms = 2400.0 + self.next_rand01() * 2600.0;
                } else if self.next_rand01() < 0.14 {
                    self.pending_double_blink = true;
                    self.next_blink_ms = 180.0;
                } else {
                    self.next_blink_ms = 2200.0 + self.next_rand01() * 3200.0;
                }
            }
        }
        let mut openness = 1.0f32;
        if self.blink_phase_ms >= 0.0 {
            self.blink_phase_ms += dt;
            let p = self.blink_phase_ms;
            if p < 50.0 {
                openness = 1.0 - p / 50.0;
            } else if p < 70.0 {
                openness = 0.0;
            } else if p < 205.0 {
                openness = (p - 70.0) / 135.0;
            } else {
                self.blink_phase_ms = -1.0;
                openness = 1.0;
            }
        }
        let blink_byte = ((1.0 - openness) * 255.0).round().clamp(0.0, 255.0) as u8;
        frame.arkit52[arkit::EYE_BLINK_LEFT] = blink_byte;
        frame.arkit52[arkit::EYE_BLINK_RIGHT] = blink_byte;
        frame.left_blink = openness < 0.15;
        frame.right_blink = openness < 0.15;
        frame.openness = openness;

        // Eye gaze: OpenXR gaze ray when tracked, otherwise subtle micro-saccades.
        if let Some(g) = self.tracked_gaze {
            self.current_gaze = g;
            frame.eye_gaze_deg = g;
            frame.has_eye_gaze = true;
        } else {
            self.next_saccade_ms -= dt;
            if self.next_saccade_ms <= 0.0 {
                self.target_gaze = [
                    (self.next_rand01() - 0.5) * 14.0,
                    (self.next_rand01() - 0.5) * 7.0,
                ];
                self.next_saccade_ms = 600.0 + self.next_rand01() * 1400.0;
            }
            let gaze_alpha = 1.0 - (-dt / 60.0).exp();
            self.current_gaze[0] += (self.target_gaze[0] - self.current_gaze[0]) * gaze_alpha;
            self.current_gaze[1] += (self.target_gaze[1] - self.current_gaze[1]) * gaze_alpha;
            frame.eye_gaze_deg = self.current_gaze;
            frame.has_eye_gaze = false;
        }

        frame.rms = self.smoothed_rms;
        frame.speaking = speaking;
        frame
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dsp_face_driver_opens_jaw_on_speech_and_blinks() {
        let mut drv = MinimalDspFaceDriver::new();
        let silence = vec![0.0f32; 960];
        drv.push_pcm(&silence);
        let f_quiet = drv.update(20.0, 20);
        assert!(!f_quiet.speaking);
        assert_eq!(f_quiet.arkit52[arkit::JAW_OPEN], 0);

        let speech: Vec<f32> = (0..960)
            .map(|i| 0.35 * (2.0 * std::f32::consts::PI * 300.0 * i as f32 / 48_000.0).sin())
            .collect();
        let mut saw_speaking = false;
        let mut saw_blink = false;
        let mut t = 20u32;
        for _ in 0..200 {
            drv.push_pcm(&speech);
            t += 20;
            let f = drv.update(20.0, t);
            if f.speaking && f.arkit52[arkit::JAW_OPEN] > 40 {
                saw_speaking = true;
            }
            if f.openness < 0.2 {
                saw_blink = true;
            }
        }
        assert!(saw_speaking, "jaw should open during voiced speech");
        assert!(saw_blink, "procedural blink should trigger within 4 seconds");
    }
}
