//! Draws the panel with cairo and FreeType. Ported from `core/render/` of frame-perf-overlay (MIT, © sasaken1102r and
//! contributors; the Redux cards are from flamingonads' fork of it). Added here: the lobby card.

// Drawing calls take coordinates, sizes and colours.
#![allow(clippy::too_many_arguments)]

pub mod context;
pub mod draw;
mod graph;
pub mod grid;
pub mod menu;
mod redux;
pub mod theme;
pub mod widgets;
mod wrap;

pub use context::{ProcessItem, ProcessLists, WidgetContext};
pub use draw::{Fonts, Pen};
pub use grid::GridRenderer;
pub use menu::{Menu, MenuButton, Press};
pub use wrap::wrap_lines;
/// Width of one grid column (px).
pub const COLUMN_WIDTH: i32 = 512;
