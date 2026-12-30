//! The Layout page's top row, the built-in layouts as tiles with "Custom" after them, and where the editor below it
//! goes.

use comm_core::layout::{matching_preset, Layout, PRESETS};
use comm_render::theme::{self, blend, hex, Color};

use crate::action::Action;
use crate::editor::LayoutEditor;
use crate::panel::{CARD_H, CARD_Y, GAP, HEIGHT, PAD, WIDTH};
use crate::strings::preset_name;
use crate::ui::{rect, Canvas, Rect, CARD_PAD};

const EDITOR_W: f64 = 1000.0;
const LOOK_H: f64 = 84.0;
const EDIT_Y: f64 = CARD_Y + LOOK_H + 12.0;
const EDIT_H: f64 = CARD_Y + CARD_H - EDIT_Y;
/// "Look" and its hint, left of the tiles.
const LABEL_W: f64 = 236.0;
const TILE_GAP: f64 = 10.0;

pub fn editor() -> LayoutEditor {
    let palette_x = PAD + EDITOR_W + GAP;
    LayoutEditor::new(
        rect(PAD, EDIT_Y, EDITOR_W, EDIT_H),
        rect(palette_x, EDIT_Y, f64::from(WIDTH) - PAD - palette_x, EDIT_H),
        rect(0.0, 0.0, f64::from(WIDTH), f64::from(HEIGHT)),
    )
}

/// A little picture of a layout; dashes for one of your own.
fn thumbnail(c: &Canvas, r: Rect, key: Option<&str>) {
    let pen = &c.pen;
    pen.fill_rounded(r.x, r.y, r.w, r.h, 7.0, theme::BG);
    let (x, y, w, h) = (r.x + 4.0, r.y + 4.0, r.w - 8.0, r.h - 8.0);
    let Some(key) = key else {
        pen.cr.set_dash(&[4.0, 3.0], 0.0);
        pen.stroke_rounded(x + 1.0, y + 1.0, w - 2.0, h - 2.0, 4.0, theme::BORDER, 2.0);
        pen.cr.set_dash(&[], 0.0);
        return;
    };
    let (block, text_area, redux) = (hex(0x3b4150), hex(0x2a2f3a), hex(0x5a3d66));
    let columns: &[&[(f64, Color)]] = match key {
        "classic" => &[&[(1.0, block), (1.0, block), (1.0, block), (1.2, text_area)]],
        "redux" => &[&[(2.0, redux), (0.6, block), (0.8, block), (0.8, block)]],
        // Two columns of three: cards, and any later one.
        _ => &[&[(1.0, block), (1.0, block), (1.0, block)], &[(1.0, block), (1.0, block), (1.0, block)]],
    };
    let gap = 3.0;
    let column_w = (w - (columns.len() - 1) as f64 * gap) / columns.len() as f64;
    for (i, blocks) in columns.iter().enumerate() {
        let total: f64 = blocks.iter().map(|b| b.0).sum();
        let unit = (h - (blocks.len() - 1) as f64 * gap) / total;
        let mut top = y;
        for &(weight, colour) in *blocks {
            pen.fill_rounded(x + i as f64 * (column_w + gap), top, column_w, weight * unit, 2.5, colour);
            top += weight * unit + gap;
        }
    }
}

struct Tile<'a> {
    key: Option<&'a str>,
    name: &'a str,
    description: &'a str,
    in_use: bool,
    /// `None` for "Custom", which is not a button.
    action: Option<Action>,
}

fn tile(c: &mut Canvas, r: Rect, tile: &Tile, armed: Option<Action>) {
    let armed = tile.action.is_some() && tile.action == armed;
    let pressed = tile.action.is_some_and(|a| c.is_pressed(a));
    let hot = tile.action.is_some_and(|a| c.is_hot(a));
    let fill = if tile.in_use {
        blend(theme::ACCENT, theme::CARD, 0.16)
    } else if hot {
        theme::CONTROL_HOVER
    } else {
        theme::CONTROL
    };
    c.pen.fill_rounded(r.x, r.y, r.w, r.h, 14.0, fill);
    if armed || tile.in_use || pressed {
        let ink = if armed { theme::DANGER } else { theme::ACCENT };
        c.pen.stroke_rounded(r.x, r.y, r.w, r.h, 14.0, ink, 2.0);
    }
    thumbnail(c, rect(r.x + 10.0, r.y + 8.0, 40.0, r.h - 16.0), tile.key);
    let x = r.x + 62.0;
    let right = r.right() - 12.0;
    let mut name_right = right;
    if tile.in_use {
        let w = c.pen.right_bold(right, r.y + 27.0, c.text.look_in_use, 13.0, theme::ACCENT_TEXT);
        c.pen.check(right - w - 9.0, r.y + 22.0, 11.0, theme::ACCENT_TEXT);
        name_right = right - w - 22.0;
    }
    let size = c.pen.fit_size(tile.name, 18.0, 13.0, name_right - x, true);
    c.pen.bold(x, r.y + 28.0, tile.name, size, theme::TEXT);
    let line = if armed { c.text.look_tap_again } else { tile.description };
    let size = c.pen.fit_size(line, 13.0, 10.0, right - x, armed);
    let ink = if armed { theme::DANGER } else { theme::TEXT_MUTED };
    c.pen.text_in(x, r.y + 50.0, line, size, ink, armed);
    if let Some(action) = tile.action {
        c.hit(action, r);
    }
}

pub fn draw_look(c: &mut Canvas, layout: &Layout, armed: Option<Action>) {
    let t = c.text;
    let width = f64::from(WIDTH) - 2.0 * PAD;
    c.card(rect(PAD, CARD_Y, width, LOOK_H), None);
    let x = PAD + CARD_PAD;
    c.pen.bold(x, CARD_Y + 34.0, t.look_title, 22.0, theme::TEXT);
    c.paragraph((x, CARD_Y + 54.0), t.look_hint, 11.0, LABEL_W - 16.0, theme::TEXT_MUTED, false);

    let live = matching_preset(layout).map(|p| p.key);
    let tiles_x = x + LABEL_W;
    let count = PRESETS.len() + 1;
    let tile_w = (PAD + width - 10.0 - tiles_x - (count - 1) as f64 * TILE_GAP) / count as f64;
    let place = |i: usize| rect(tiles_x + i as f64 * (tile_w + TILE_GAP), CARD_Y + 10.0, tile_w, LOOK_H - 20.0);
    for (i, preset) in PRESETS.iter().enumerate() {
        let description = match preset.key {
            "classic" => t.look_classic_desc,
            "cards" => t.look_cards_desc,
            "redux" => t.look_redux_desc,
            _ => "",
        };
        let shown = Tile {
            key: Some(preset.key),
            name: preset_name(t, preset.key),
            description,
            in_use: live == Some(preset.key),
            action: Some(Action::Look(i as u8)),
        };
        tile(c, place(i), &shown, armed);
    }
    let custom =
        Tile { key: None, name: t.look_custom, description: t.look_custom_desc, in_use: live.is_none(), action: None };
    tile(c, place(PRESETS.len()), &custom, armed);
}
