//! The SteamVR dashboard tab: settings, the layout editor, profiles, logs and the lobby. It draws into a cairo
//! surface and answers presses; no OpenVR here, so all of it is tested off the Frame. Ported from `headset/` of
//! frame-perf-overlay (MIT, © sasaken1102r and contributors); the Lobby page is ours.

// Drawing calls take coordinates, sizes and colours.
#![allow(clippy::too_many_arguments)]

pub mod action;
pub mod apply;
pub mod editor;
mod footer;
mod header;
pub mod model;
mod pages;
mod panel;
pub mod strings;
pub mod thumbnail;
mod ui;

pub use action::{Action, Page, UpdateButton};
pub use apply::apply;
pub use editor::CommitOutcome;
pub use panel::{Dashboard, HEIGHT, WIDTH};
