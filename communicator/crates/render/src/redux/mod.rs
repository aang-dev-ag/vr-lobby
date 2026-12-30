//! The Redux cards: Overview, Memory, Wi-Fi and Power & batteries. Ported (through frame-perf-overlay, with its
//! author's permission) from flamingonads' frame-perf-redux fork, without its PC helper's parts.

use comm_core::metric::WidgetType as W;
use comm_core::text::Text;

use crate::context::WidgetContext;
use crate::draw::Pen;
use crate::graph::{Level, CARD_W};
use crate::theme::{self, hex, Color};

mod icons;
mod memory;
mod overview;
mod tiles;

pub(crate) use memory::draw as draw_memory;
pub(crate) use overview::draw as draw_overview;
pub(crate) use tiles::{draw_power_battery, draw_wifi};

/// Lighter than the other cards, so the dark tiles stand out.
const CARD: Color = hex(0x22262d);
const TILE: Color = hex(0x1d2228);
/// Every green, yellow and red fill.
const GREEN: Color = hex(0x2d723b);
const YELLOW: Color = hex(0x7d6022);
const RED: Color = hex(0x923938);
/// The game's own resolution setting.
const TEAL: Color = hex(0x39c5bb);
/// Card edge to tile, between tiles, and where text in a tile starts.
const PAD: f64 = 8.0;
const GAP: f64 = 8.0;
const EDGE: f64 = PAD + 10.0;
const GRID_TILE_H: f64 = 62.0;

pub(crate) const MEMORY_H: i32 = 68;
pub(crate) const GRID_CARD_H: i32 = (PAD + GRID_TILE_H + PAD) as i32;

/// Without a game running the Overview drops its four session boxes.
pub(crate) fn overview_height(ctx: Option<&WidgetContext>) -> i32 {
    overview::height(ctx.is_some_and(WidgetContext::app_running))
}

pub(crate) fn draw_static(pen: &Pen, x: f64, y: f64, h: i32, kind: W, t: &Text) {
    pen.card(x, y, CARD_W, f64::from(h), 12.0, CARD, CARD, 0.0);
    if kind == W::Memory {
        pen.text(x + EDGE, y + 25.0, t.memory, 17.0, theme::TEXT_MUTED);
    }
}

fn tone(level: Level) -> Color {
    match level {
        Level::Crit => RED,
        Level::Warn => YELLOW,
        Level::Normal => GREEN,
    }
}

fn tile(pen: &Pen, x: f64, y: f64, w: f64, h: f64) {
    pen.fill_rounded(x, y, w, h, 8.0, TILE);
}

/// A filled pill with light text; `right` ends it at `x`. Returns its width.
fn pill(pen: &Pen, x: f64, top: f64, text: &str, fill: Color, right: bool) -> f64 {
    let size = 13.0;
    let w = pen.measure_bold(text, size) + 16.0;
    let left = if right { x - w } else { x };
    pen.fill_rounded(left, top, w, size + 8.0, (size + 8.0) / 2.0, fill);
    pen.bold(left + 8.0, top + size + 2.0, text, size, theme::TEXT);
    w
}
