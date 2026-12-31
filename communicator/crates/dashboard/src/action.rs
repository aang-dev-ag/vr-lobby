//! Everything on the dashboard tab that can be pressed. `apply` handles those that only change the config; the app
//! handles the rest (quit, autostart, updates, profiles, logs, the lobby's keyboard).

use comm_panel::config::Attachment;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Page {
    #[default]
    Lobby,
    Placement,
    Visibility,
    Layout,
    Profiles,
    Logs,
}

impl Page {
    pub const ALL: [Page; 6] =
        [Page::Lobby, Page::Placement, Page::Visibility, Page::Layout, Page::Profiles, Page::Logs];

    pub fn name(self) -> &'static str {
        match self {
            Page::Lobby => "lobby",
            Page::Placement => "placement",
            Page::Visibility => "visibility",
            Page::Layout => "layout",
            Page::Profiles => "profiles",
            Page::Logs => "logs",
        }
    }
}

/// The head panel's ready-made places.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Spot {
    LeftBottom,
    CenterBottom,
    RightBottom,
    LeftTop,
    RightTop,
}

impl Spot {
    /// Where it is at half a metre from the head.
    pub fn position(self) -> (f64, f64) {
        match self {
            Spot::LeftBottom => (-0.15, -0.12),
            Spot::CenterBottom => (0.0, -0.16),
            Spot::RightBottom => (0.15, -0.12),
            Spot::LeftTop => (-0.15, 0.12),
            Spot::RightTop => (0.15, 0.12),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Nudge {
    Left,
    Right,
    Up,
    Down,
    Near,
    Far,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Facing {
    YawLeft,
    YawRight,
    PitchUp,
    PitchDown,
    RollLeft,
    RollRight,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UpdateButton {
    CheckNow,
    Install,
    ConfirmYes,
    ConfirmNo,
    Retry,
    Dismiss,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Page(Page),
    Show(bool),
    Attach(Attachment),
    Spot(Spot),
    WristDefault,
    Move(Nudge),
    Turn(Facing),
    FaceMe,
    FaceForward,
    /// Degrees per press of the facing buttons: 1 or 5.
    AngleStep(u8),
    Fade(bool),
    FaceLimit(i8),
    LookLimit(i8),
    DistanceLimit(i8),
    Delay(i8),
    /// Record the wrist's pose as the one that shows the panel; the app does it.
    RecordPose,
    ForgetPose,
    MuteWhenAway(bool),
    Warnings(bool),
    Transparent(bool),
    Size(i8),
    Opacity(i8),
    Clock(u32),
    Reset,
    Curve(i8),
    BringInFront,
    Quit,
    Autostart(bool),
    Update(UpdateButton),
    ProfileRow(u8),
    ProfileNew,
    ProfileUse,
    ProfileSave,
    ProfileRename,
    ProfileDelete,
    /// A built-in layout's tile on the Layout page, by its place in `PRESETS`.
    Look(u8),
    SessionLogs(bool),
    Record(bool),
    SaveNow,
    CrashRecorder(bool),
    VoiceEnabled(bool),
    Mute(bool),
    TypeInvite,
    ForgetInvite,
    ChangeName,
}
