//! Settings and placement of the panel, ported from `headset/` of frame-perf-overlay (MIT, © sasaken1102r and
//! contributors). Added here: the lobby connection's settings. No OpenVR calls, so all of it is tested off the Frame.

pub mod authority;
pub mod clock;
pub mod config;
pub mod detached;
pub mod language;
pub mod paths;
pub mod placement;
pub mod profiles;
pub mod rotation;

pub use config::{Attachment, Config, ConfigWatcher, DetachedPose, LobbySettings, WristPose};

/// A rigid transform, 3×4 row-major: the layout of OpenVR's `HmdMatrix34_t`.
pub type Mat34 = [[f32; 4]; 3];
