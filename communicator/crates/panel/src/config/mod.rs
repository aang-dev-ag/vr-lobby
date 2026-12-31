//! `~/.config/frame-communicator/config.json`. Everything frame-perf-overlay's file has, in the same keys, plus
//! `lobby`. Without a file the defaults here apply.

mod load;
mod save;
mod watch;

use comm_core::layout::{default_layout, Layout};
use comm_core::thresholds::Thresholds;

use crate::show::WristShow;

pub use load::{parse, Parsed};
pub use save::to_json;
pub use watch::ConfigWatcher;

pub const DEFAULT_FONT: &str = "/usr/share/fonts/Adwaita/AdwaitaSans-Regular.ttf";
pub const DEFAULT_BOLD_FONT: &str = DEFAULT_FONT;

/// What the panel is fixed to.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Attachment {
    Head,
    #[default]
    LeftWrist,
    RightWrist,
    /// Pinned in the room (standing space). "Room" on the dashboard.
    Detached,
}

impl Attachment {
    pub fn name(self) -> &'static str {
        match self {
            Attachment::Head => "head",
            Attachment::LeftWrist => "left_wrist",
            Attachment::RightWrist => "right_wrist",
            Attachment::Detached => "detached",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        [Self::Head, Self::LeftWrist, Self::RightWrist, Self::Detached].into_iter().find(|a| a.name() == name)
    }
}

/// Where a room panel sits: a 3×4 standing-space transform, row-major.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DetachedPose {
    /// False until the panel has been placed in the room once.
    pub valid: bool,
    pub m: [[f64; 4]; 3],
}

impl Default for DetachedPose {
    fn default() -> Self {
        Self { valid: false, m: [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0]] }
    }
}

/// Position and orientation on a wrist, in the controller's coordinates. Pitch −90 lies on top of the wrist.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WristPose {
    pub x: f64,
    pub y: f64,
    pub z: f64,
    pub pitch: f64,
    pub yaw: f64,
    pub roll: f64,
}

impl Default for WristPose {
    fn default() -> Self {
        Self { x: 0.0, y: 0.05, z: 0.08, pitch: -90.0, yaw: 0.0, roll: 0.0 }
    }
}

/// Dictating through a minimal bridge of this app's own (its token is in `dictation.token`).
#[derive(Clone, Debug, PartialEq)]
pub struct DictationSettings {
    /// `ws://<host>:<port>/minimal/v1`; empty for no dictation.
    pub url: String,
    /// The bridge's speech-to-text endpoint.
    pub endpoint: String,
}

impl Default for DictationSettings {
    fn default() -> Self {
        Self { url: String::new(), endpoint: "fluidvoice-stt".into() }
    }
}

/// The agent asked from the wrist: it runs on the computer the dictation bridge is on.
#[derive(Clone, Debug, PartialEq)]
pub struct CoachSettings {
    /// The bridge's executable that speaks the Agent Client Protocol; empty for no button.
    pub program: String,
    /// What the button calls it.
    pub name: String,
    /// The bridge's voice endpoint that reads the answer out; empty to only show it.
    pub tts: String,
    pub voice: String,
}

impl Default for CoachSettings {
    fn default() -> Self {
        Self { program: String::new(), name: "Coach".into(), tts: String::new(), voice: "af_heart".into() }
    }
}

/// The voice connection to VR lobby.
#[derive(Clone, Debug, PartialEq)]
pub struct LobbySettings {
    /// Off closes the connection; the panel stays. Set by the Join and Leave buttons.
    pub enabled: bool,
    /// Join as soon as the app starts. Off, it starts out of the lobby and waits for Join.
    pub auto_join: bool,
    /// The name the friend sees.
    pub name: String,
    /// The friend's invite link or address. Empty opens a lobby of our own.
    pub invite: String,
    /// The microphone is off.
    pub muted: bool,
}

impl Default for LobbySettings {
    fn default() -> Self {
        Self { enabled: true, auto_join: false, name: "Steam Frame".into(), invite: String::new(), muted: false }
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    /// False hides the panel (and stops reading and drawing for it).
    pub visible: bool,
    /// False stops looking for new versions on its own; the button still does.
    pub update_check: bool,
    pub attachment: Attachment,
    /// Metres from the head: +x right, +y up, −z forward.
    pub pos_x: f64,
    pub pos_y: f64,
    pub pos_z: f64,
    pub yaw_deg: f64,
    pub pitch_deg: f64,
    pub roll_deg: f64,
    pub left_wrist: WristPose,
    pub right_wrist: WristPose,
    /// A wrist panel shows only when looked at, by [`Config::wrist_show`]; off keeps it up.
    pub wrist_fade: bool,
    pub wrist_show: WristShow,
    /// The microphone is off while the headset is off the head.
    pub mute_when_away: bool,
    /// Values past their limits are drawn yellow and red.
    pub warning_colors: bool,
    /// No ground behind the panel's cards.
    pub transparent: bool,
    /// 0 (no clock), 12 or 24.
    pub clock_format: u32,
    /// Width of one column, metres.
    pub width_m: f64,
    pub alpha: f64,
    pub update_interval_ms: u32,
    pub graph_seconds: u32,
    pub font: String,
    pub font_bold: String,
    pub thresholds: Thresholds,
    pub layout: Layout,
    /// The file had a usable layout.
    pub layout_in_file: bool,
    /// The file had a layout that could not be used: the next save keeps the file as `.bad`.
    pub layout_rejected: bool,
    /// The profile last used or saved, empty for none.
    pub active_profile: String,
    pub detached_pose: DetachedPose,
    /// The arc a room panel wraps, 0 (flat) to 90 in steps of 10.
    pub detached_curve_deg: u32,
    /// Session Record: a log per game.
    pub session_logs: bool,
    /// Crash Record: the 1 Hz ring on disk.
    pub crash_recorder: bool,
    pub lobby: LobbySettings,
    pub dictation: DictationSettings,
    pub coach: CoachSettings,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            visible: true,
            update_check: true,
            attachment: Attachment::LeftWrist,
            pos_x: -0.15,
            pos_y: -0.12,
            pos_z: -0.50,
            yaw_deg: 0.0,
            pitch_deg: 0.0,
            roll_deg: 0.0,
            left_wrist: WristPose::default(),
            right_wrist: WristPose::default(),
            wrist_fade: true,
            wrist_show: WristShow::default(),
            mute_when_away: true,
            warning_colors: true,
            transparent: false,
            clock_format: 24,
            width_m: 0.20,
            alpha: 0.9,
            update_interval_ms: 500,
            graph_seconds: 30,
            font: DEFAULT_FONT.into(),
            font_bold: DEFAULT_BOLD_FONT.into(),
            thresholds: Thresholds::default(),
            layout: default_layout(),
            layout_in_file: false,
            layout_rejected: false,
            active_profile: String::new(),
            detached_pose: DetachedPose::default(),
            detached_curve_deg: 0,
            session_logs: false,
            crash_recorder: false,
            lobby: LobbySettings::default(),
            dictation: DictationSettings::default(),
            coach: CoachSettings::default(),
        }
    }
}

impl Config {
    /// The pose of the wrist the panel is on; the left one when it is not on a wrist.
    pub fn selected_wrist(&self) -> &WristPose {
        match self.attachment {
            Attachment::RightWrist => &self.right_wrist,
            _ => &self.left_wrist,
        }
    }

    pub fn selected_wrist_mut(&mut self) -> &mut WristPose {
        match self.attachment {
            Attachment::RightWrist => &mut self.right_wrist,
            _ => &mut self.left_wrist,
        }
    }

    /// Puts where and how the panel is shown back to the defaults. Thresholds, fonts, the layout, the room
    /// pose and the lobby stay.
    pub fn reset_display_settings(&mut self) {
        let d = Self::default();
        (self.visible, self.attachment) = (d.visible, d.attachment);
        (self.pos_x, self.pos_y, self.pos_z) = (d.pos_x, d.pos_y, d.pos_z);
        (self.yaw_deg, self.pitch_deg, self.roll_deg) = (d.yaw_deg, d.pitch_deg, d.roll_deg);
        (self.left_wrist, self.right_wrist) = (d.left_wrist, d.right_wrist);
        (self.wrist_fade, self.wrist_show) = (d.wrist_fade, d.wrist_show);
        (self.warning_colors, self.transparent) = (d.warning_colors, d.transparent);
        (self.clock_format, self.width_m, self.alpha) = (d.clock_format, d.width_m, d.alpha);
        self.detached_curve_deg = d.detached_curve_deg;
    }
}

/// The thresholds' keys, their range and their field.
type ThresholdField = (&'static str, f64, f64, fn(&mut Thresholds) -> &mut f64);

const THRESHOLD_FIELDS: [ThresholdField; 20] = [
    ("fps_warn_ratio", 0.0, 1.0, |t| &mut t.fps_warn_ratio),
    ("fps_crit_ratio", 0.0, 1.0, |t| &mut t.fps_crit_ratio),
    ("frame_warn_ratio", 0.1, 10.0, |t| &mut t.frame_warn_ratio),
    ("frame_crit_ratio", 0.1, 10.0, |t| &mut t.frame_crit_ratio),
    ("reproj_warn_pct", 0.0, 100.0, |t| &mut t.reproj_warn_pct),
    ("reproj_crit_pct", 0.0, 100.0, |t| &mut t.reproj_crit_pct),
    ("temp_warn_c", 0.0, 150.0, |t| &mut t.temp_warn_c),
    ("temp_crit_c", 0.0, 150.0, |t| &mut t.temp_crit_c),
    ("battery_warn_pct", 0.0, 100.0, |t| &mut t.battery_warn_pct),
    ("battery_crit_pct", 0.0, 100.0, |t| &mut t.battery_crit_pct),
    ("power_warn_w", 0.0, 100.0, |t| &mut t.power_warn_w),
    ("power_crit_w", 0.0, 100.0, |t| &mut t.power_crit_w),
    ("cpu_warn_pct", 0.0, 100.0, |t| &mut t.cpu_warn_pct),
    ("cpu_crit_pct", 0.0, 100.0, |t| &mut t.cpu_crit_pct),
    ("gpu_warn_pct", 0.0, 100.0, |t| &mut t.gpu_warn_pct),
    ("gpu_crit_pct", 0.0, 100.0, |t| &mut t.gpu_crit_pct),
    ("wifi_warn_dbm", -120.0, 0.0, |t| &mut t.wifi_warn_dbm),
    ("wifi_crit_dbm", -120.0, 0.0, |t| &mut t.wifi_crit_dbm),
    ("controller_warn_pct", 0.0, 100.0, |t| &mut t.controller_warn_pct),
    ("controller_crit_pct", 0.0, 100.0, |t| &mut t.controller_crit_pct),
];

#[cfg(test)]
mod tests;
