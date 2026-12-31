//! Recording the wrist pose that shows the panel.

use crate::app::App;

/// Time to get the hand up and look at it.
const COUNTDOWN_S: f64 = 4.0;
/// How long the result stays on the panel.
const RESULT_S: f64 = 2.0;

pub enum Recording {
    Counting(f64),
    Done { until: f64, saved: bool },
}

impl App {
    pub fn record_pose(&mut self, now: f64) {
        self.recording = Some(Recording::Counting(now + COUNTDOWN_S));
        self.next_panel = now;
    }

    /// Takes the pose when the countdown ends and says on the panel how it went.
    pub fn step_recording(&mut self, now: f64) {
        match self.recording {
            Some(Recording::Counting(due)) if now >= due => {
                let poses = self.screen.as_mut().and_then(|s| s.wrist_and_head(&self.config, now));
                let taken = poses.and_then(|(panel, head)| self.config.wrist_show.take_pose(&panel, &head));
                if let Some(at) = taken {
                    log::info!(
                        "panel: pose recorded, looked at {:.0}° down and held {:.2} m away",
                        at.look_deg,
                        at.distance_m
                    );
                    self.save_config();
                }
                self.recording = Some(Recording::Done { until: now + RESULT_S, saved: taken.is_some() });
                self.next_panel = now;
                self.tab_dirty = true;
            }
            Some(Recording::Done { until, .. }) if now >= until => {
                self.recording = None;
                self.next_panel = now;
            }
            _ => {}
        }
    }

    /// The card over the panel while recording, in place of the session's.
    pub fn recording_card(&self, now: f64) -> Option<Vec<String>> {
        let lines: [String; 2] = match self.recording.as_ref()? {
            Recording::Counting(due) => {
                [format!("Hold your pose: {:.0}", (due - now).max(0.0).ceil()), "Look at your wrist".into()]
            }
            Recording::Done { saved: true, .. } => ["Pose recorded".into(), "The panel shows like this".into()],
            Recording::Done { saved: false, .. } => ["Not recorded".into(), "No controller on that wrist".into()],
        };
        Some(lines.into())
    }
}
