//! Reading the Frame, ported from `headset/` of frame-perf-overlay (MIT, © sasaken1102r and contributors). Everything
//! takes the folder it reads from, so it is tested against fixture trees off the Frame.

pub mod hide;
pub mod logs;
pub mod math;
pub mod process;
pub mod sensors;
mod sysfs;
pub mod wifi;

pub use sensors::Sensors;
