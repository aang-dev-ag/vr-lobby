//! Line drawings, about 16-22 px, and the battery with its charge inside.

use std::f64::consts::PI;

use cairo::{LineCap, LineJoin};

use super::tone;
use crate::draw::Pen;
use crate::graph::{bolt, num, Level};
use crate::theme::{self, Color};

pub fn headset(pen: &Pen, x: f64, cy: f64, c: Color) {
    let cr = pen.cr;
    pen.save();
    cr.new_path();
    pen.color(c);
    cr.set_line_width(1.6);
    cr.set_line_join(LineJoin::Round);
    let (t, b) = (cy - 6.0, cy + 6.0);
    cr.move_to(x + 3.0, t);
    cr.line_to(x + 19.0, t);
    cr.curve_to(x + 21.0, t, x + 21.0, t, x + 21.0, t + 2.0);
    cr.line_to(x + 21.0, b - 3.0);
    cr.curve_to(x + 21.0, b, x + 21.0, b, x + 18.0, b);
    cr.line_to(x + 15.0, b);
    cr.line_to(x + 13.0, b - 3.0);
    cr.line_to(x + 9.0, b - 3.0);
    cr.line_to(x + 7.0, b);
    cr.line_to(x + 4.0, b);
    cr.curve_to(x + 1.0, b, x + 1.0, b, x + 1.0, b - 3.0);
    cr.line_to(x + 1.0, t + 2.0);
    cr.curve_to(x + 1.0, t, x + 1.0, t, x + 3.0, t);
    cr.close_path();
    pen.stroke();
    pen.restore();
}

/// Four blades round a hub, 11 × 11.
pub fn fan(pen: &Pen, x: f64, cy: f64, c: Color) {
    let cr = pen.cr;
    pen.save();
    pen.color(c);
    let cx = x + 5.5;
    for k in 0..4 {
        pen.save();
        cr.translate(cx, cy);
        cr.rotate(f64::from(k) * PI / 2.0);
        cr.new_path();
        cr.move_to(0.0, -1.2);
        cr.curve_to(-1.0, -4.0, 0.5, -5.5, 2.0, -4.8);
        cr.curve_to(3.0, -4.2, 2.0, -2.2, 0.6, -1.2);
        cr.close_path();
        pen.fill();
        pen.restore();
    }
    cr.new_path();
    cr.arc(cx, cy, 1.3, 0.0, 2.0 * PI);
    pen.fill();
    pen.restore();
}

/// Two controllers leaning apart, 22 × 18.
pub fn controllers(pen: &Pen, x: f64, cy: f64, c: Color) {
    let cr = pen.cr;
    pen.save();
    pen.color(c);
    cr.set_line_width(1.6);
    for (px, angle) in [(x + 8.0, -0.28), (x + 14.0, 0.28)] {
        pen.save();
        cr.translate(px, cy + 8.0);
        cr.rotate(angle);
        cr.new_path();
        cr.arc(0.0, -12.0, 4.2, 0.0, 2.0 * PI);
        pen.stroke();
        cr.move_to(-2.0, -8.0);
        cr.line_to(-1.5, 0.0);
        cr.line_to(1.5, 0.0);
        cr.line_to(2.0, -8.0);
        pen.stroke();
        pen.restore();
    }
    pen.restore();
}

pub fn plug(pen: &Pen, x: f64, cy: f64, c: Color, crossed: bool) {
    let cr = pen.cr;
    pen.save();
    pen.color(c);
    let t = cy - 8.0;
    cr.rectangle(x + 4.0, t, 2.0, 5.0);
    cr.rectangle(x + 10.0, t, 2.0, 5.0);
    pen.fill();
    cr.move_to(x + 2.0, t + 5.0);
    cr.line_to(x + 14.0, t + 5.0);
    cr.line_to(x + 14.0, t + 8.0);
    cr.arc(x + 8.0, t + 8.0, 6.0, 0.0, PI);
    cr.close_path();
    pen.fill();
    cr.rectangle(x + 7.0, t + 13.0, 2.0, 4.0);
    pen.fill();
    if crossed {
        cr.set_line_width(1.6);
        cr.move_to(x + 1.0, cy + 9.0);
        cr.line_to(x + 16.0, cy - 8.0);
        pen.stroke();
    }
    pen.restore();
}

/// A mast and four bars; no bars is not connected (crossed).
pub fn antenna(pen: &Pen, x: f64, baseline: f64, bars: u32, c: Color) {
    let cr = pen.cr;
    pen.save();
    cr.set_line_width(1.8);
    cr.set_line_cap(LineCap::Round);
    cr.set_line_join(LineJoin::Round);
    pen.color(if bars > 0 { c } else { theme::TEXT_MUTED });
    cr.move_to(x + 5.0, baseline);
    cr.line_to(x + 5.0, baseline - 16.0);
    cr.move_to(x + 1.0, baseline - 20.0);
    cr.line_to(x + 5.0, baseline - 15.0);
    cr.line_to(x + 9.0, baseline - 20.0);
    pen.stroke();
    for k in 0..4u32 {
        let h = 5.0 + f64::from(k) * 4.0;
        let color = if k < bars { c } else { theme::CONTROL_HOVER };
        pen.fill_rounded(x + 14.0 + f64::from(k) * 6.0, baseline - h, 4.0, h, 1.0, color);
    }
    if bars == 0 {
        pen.color(theme::TEXT_MUTED);
        cr.move_to(x + 2.0, baseline);
        cr.line_to(x + 36.0, baseline - 20.0);
        pen.stroke();
    }
    pen.restore();
}

/// A battery with its charge inside, in its tone; NaN is not connected ("--").
pub fn battery(pen: &Pen, x: f64, cy: f64, pct: f64, level: Level, charging: bool, w: f64) {
    let (h, top) = (22.0, cy - 11.0);
    pen.save();
    pen.color(theme::BORDER);
    pen.cr.set_line_width(1.6);
    pen.rounded_rect(x + 0.8, top + 0.8, w - 1.6, h - 1.6, 5.0);
    pen.stroke();
    pen.rounded_rect(x + w + 0.5, cy - 4.0, 3.0, 8.0, 1.0);
    pen.fill();
    if !pct.is_nan() {
        let width = ((w - 6.0) * pct.clamp(0.0, 100.0) / 100.0).max(2.0);
        pen.fill_rounded(x + 3.0, top + 3.0, width, h - 6.0, 3.0, tone(level));
    }
    let text = if pct.is_nan() { "--".to_string() } else { format!("{}%", num(pct, 0)) };
    let size = 14.0;
    let text_w = pen.measure_bold(&text, size) + if charging { 11.0 } else { 0.0 };
    let mut tx = x + (w - text_w) / 2.0;
    let color = if pct.is_nan() { theme::TEXT_MUTED } else { theme::TEXT };
    tx += pen.bold(tx, cy + 5.0, &text, size, color);
    if charging {
        bolt(pen, tx + 1.0, cy + 6.0, theme::WARN);
    }
    pen.restore();
}
