//! Graphs, icons and the small formats the cards share.

use std::f64::consts::PI;

use cairo::{LineCap, LineJoin};
use comm_core::series::History;
use comm_core::thresholds::Thresholds;

use crate::context::WidgetContext;
use crate::draw::Pen;
use crate::theme::{self, Color};

/// Card geometry, relative to its top-left. The card sits 8 px inside its 512 px column.
pub const CARD_W: f64 = (crate::COLUMN_WIDTH - 16) as f64;
/// Content left and right.
pub const IN_X: f64 = 6.0;
pub const IN_R: f64 = CARD_W - 6.0;
/// Where the first row starts below the card's top.
pub const TOP: f64 = 6.0;
pub const GRAPH_X: f64 = 202.0;
pub const GRAPH_W: f64 = 288.0;
pub const GRAPH_H: f64 = 84.0;
pub const ROW_H: f64 = 20.0;
pub const LINE_H: f64 = 22.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Normal,
    Warn,
    Crit,
}

pub fn level(value: f64, warn: f64, crit: f64) -> Level {
    if value >= crit {
        Level::Crit
    } else if value >= warn {
        Level::Warn
    } else {
        Level::Normal
    }
}

/// For values where lower is worse.
pub fn level_low(value: f64, warn: f64, crit: f64) -> Level {
    if value <= crit {
        Level::Crit
    } else if value <= warn {
        Level::Warn
    } else {
        Level::Normal
    }
}

impl Level {
    pub fn color_or(self, normal: Color) -> Color {
        match self {
            Level::Warn => theme::WARN,
            Level::Crit => theme::DANGER,
            Level::Normal => normal,
        }
    }

    pub fn color(self) -> Color {
        self.color_or(theme::TEXT)
    }
}

/// The value with the given decimals, "--" for NaN.
pub fn num(value: f64, decimals: usize) -> String {
    if value.is_nan() {
        "--".into()
    } else {
        format!("{value:.decimals$}")
    }
}

/// Rounded, with thousands separators.
pub fn grouped(value: f64) -> String {
    if value.is_nan() {
        return "--".into();
    }
    let value = value.round() as i64;
    let digits = value.unsigned_abs().to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    if value < 0 {
        format!("-{out}")
    } else {
        out
    }
}

/// A throughput as value and unit: whole kbps below 1 Mbps, then Mbps with one decimal, whole from 100.
pub fn rate(mbps: f64) -> (String, &'static str) {
    if mbps.is_nan() {
        return ("--".into(), " Mbps");
    }
    // + 1e-6: 0.9995 is stored as 0.99949999…
    let kbps = (mbps.max(0.0) * 1000.0 + 1e-6).round() as i64;
    if kbps < 1000 {
        (kbps.to_string(), " kbps")
    } else {
        (num(mbps, usize::from(mbps < 100.0)), " Mbps")
    }
}

/// "1h 05m", "2d 3h", "4m 07s".
pub fn duration(seconds: f64) -> String {
    if seconds.is_nan() || seconds < 0.0 {
        return "--".into();
    }
    let s = seconds as i64;
    if s >= 86_400 {
        format!("{}d {}h", s / 86_400, s % 86_400 / 3600)
    } else if s >= 3600 {
        format!("{}h {:02}m", s / 3600, s % 3600 / 60)
    } else {
        format!("{}m {:02}s", s / 60, s % 60)
    }
}

/// Hour and minute of a "YYYY-MM-DD HH:MM:SS" stamp.
fn hour_minute(stamp: &str) -> Option<(u32, &str)> {
    Some((stamp.get(11..13)?.parse().ok()?, stamp.get(14..16)?))
}

/// "14:05" or "2:05 PM".
pub fn time_of(stamp: &str, format: u32) -> Option<String> {
    let (hour, minute) = hour_minute(stamp)?;
    Some(if format == 12 {
        let shown = if hour % 12 == 0 { 12 } else { hour % 12 };
        format!("{shown}:{minute} {}", if hour < 12 { "AM" } else { "PM" })
    } else {
        format!("{hour:02}:{minute}")
    })
}

/// "8.40 V × 1.20 A = 10.1 W"
pub fn volts_amps_watts(v: f64, a: f64, w: f64) -> String {
    format!("{} V × {} A = {} W", num(v, 2), num(a, 2), num(w, 1))
}

/// Where a graph sits and what its axes span.
#[derive(Clone, Copy)]
pub struct Area {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub min: f64,
    pub max: f64,
    pub now: f64,
    pub seconds: f64,
}

impl Area {
    pub fn new((x, y, w, h): (f64, f64, f64, f64), min: f64, max: f64, ctx: &WidgetContext) -> Self {
        Self { x, y, w, h, min, max, now: ctx.now, seconds: f64::from(ctx.graph_seconds.max(1)) }
    }

    /// The graph at the right of a card's row.
    pub fn in_card(x: f64, y: f64, min: f64, max: f64, ctx: &WidgetContext) -> Self {
        Self::new((x + GRAPH_X, y + TOP + 4.0, GRAPH_W, GRAPH_H), min, max, ctx)
    }

    pub fn x_of(&self, t: f64) -> f64 {
        self.x + self.w - (self.now - t) / self.seconds * self.w
    }

    pub fn y_of(&self, v: f64) -> f64 {
        let ratio = (v.clamp(self.min, self.max.max(self.min)) - self.min) / (self.max - self.min);
        self.y + self.h - ratio * self.h
    }

    pub fn label(&self, pen: &Pen, text: &str) {
        pen.text(self.x + 6.0, self.y + 14.0, text, 12.0, theme::TEXT_MUTED);
    }

    pub fn clip(&self, pen: &Pen) {
        pen.rounded_rect(self.x, self.y, self.w, self.h, 6.0);
        pen.cr.clip();
    }

    pub fn guide(&self, pen: &Pen, v: f64, c: Color) {
        if v.is_nan() || v <= self.min || v >= self.max {
            return;
        }
        let y = self.y_of(v).round() + 0.5;
        pen.save();
        pen.cr.set_dash(&[4.0, 4.0], 0.0);
        pen.cr.set_line_width(1.0);
        pen.color(c);
        pen.cr.move_to(self.x + 4.0, y);
        pen.cr.line_to(self.x + self.w - 4.0, y);
        pen.stroke();
        pen.restore();
    }

    pub fn series(&self, pen: &Pen, history: &History, c: Color) {
        pen.save();
        self.clip(pen);
        pen.cr.set_line_width(2.0);
        pen.cr.set_line_join(LineJoin::Round);
        pen.color(c);
        let mut drawing = false;
        for p in history.points() {
            if p.v.is_nan() {
                drawing = false;
            } else if drawing {
                pen.cr.line_to(self.x_of(p.t), self.y_of(p.v));
            } else {
                pen.cr.move_to(self.x_of(p.t), self.y_of(p.v));
                drawing = true;
            }
        }
        pen.stroke();
        pen.restore();
    }

    pub fn fill(&self, pen: &Pen, history: &History, c: Color, alpha: f64) {
        pen.save();
        self.clip(pen);
        pen.color_a(c, alpha);
        let base = self.y + self.h;
        // The x of the last point of the shape being built.
        let mut last = None;
        for p in history.points() {
            let x = self.x_of(p.t);
            if p.v.is_nan() {
                if let Some(end) = last.take() {
                    pen.cr.line_to(end, base);
                    pen.cr.close_path();
                }
                continue;
            }
            if last.is_none() {
                pen.cr.move_to(x, base);
            }
            pen.cr.line_to(x, self.y_of(p.v));
            last = Some(x);
        }
        if let Some(end) = last {
            pen.cr.line_to(end, base);
            pen.cr.close_path();
        }
        pen.fill();
        pen.restore();
    }

    /// A badge in the graph's top-right corner.
    pub fn badge(&self, pen: &Pen, text: &str, c: Color) {
        let (right, top, size) = (self.x + self.w - 4.0, self.y + 4.0, 14.0);
        let width = pen.measure_bold(text, size) + 16.0;
        pen.color_a(c, 0.95);
        pen.rounded_rect(right - width, top, width, 22.0, 6.0);
        pen.fill();
        pen.bold(right - width + 8.0, top + 16.0, text, size, theme::ON_ACCENT);
    }
}

/// Small up or down arrow. Returns its width.
pub fn arrow(pen: &Pen, x: f64, baseline: f64, up: bool, c: Color) -> f64 {
    let top = baseline - 11.0;
    let cx = x + 4.5;
    pen.color(c);
    pen.save();
    pen.cr.set_line_width(1.6);
    pen.cr.move_to(cx, if up { top + 3.0 } else { top });
    pen.cr.line_to(cx, if up { baseline } else { baseline - 3.0 });
    pen.stroke();
    let (tip, back) = if up { (top, top + 4.5) } else { (baseline, baseline - 4.5) };
    pen.cr.move_to(cx, tip);
    pen.cr.line_to(cx - 4.0, back);
    pen.cr.line_to(cx + 4.0, back);
    pen.cr.close_path();
    pen.fill();
    pen.restore();
    11.0
}

/// Charging bolt. Returns its width.
pub fn bolt(pen: &Pen, x: f64, baseline: f64, c: Color) -> f64 {
    let h = 13.0;
    let top = baseline - h + 1.0;
    pen.color(c);
    pen.cr.move_to(x + 6.0, top);
    for (dx, dy) in [(1.0, 0.58), (4.5, 0.58), (3.0, 1.0), (8.5, 0.38), (5.0, 0.38)] {
        pen.cr.line_to(x + dx, top + h * dy);
    }
    pen.cr.close_path();
    pen.fill();
    10.0
}

pub fn wifi_bars(dbm: f64, th: &Thresholds) -> u32 {
    match dbm {
        d if d.is_nan() => 0,
        d if d > -60.0 => 4,
        d if d > th.wifi_warn_dbm => 3,
        d if d > th.wifi_crit_dbm => 2,
        _ => 1,
    }
}

/// The fan-shaped Wi-Fi icon. Returns its width.
pub fn wifi_icon(pen: &Pen, x: f64, baseline: f64, bars: u32, c: Color, crossed: bool) -> f64 {
    let width = 26.0;
    let (cx, cy) = (x + width / 2.0, baseline);
    let lit = |on: bool| if on { pen.color(c) } else { pen.color_a(theme::TEXT_MUTED, 0.35) };
    pen.save();
    pen.cr.set_line_cap(LineCap::Round);
    pen.cr.set_line_width(2.4);
    lit(bars >= 1);
    pen.cr.new_sub_path();
    pen.cr.arc(cx, cy - 1.5, 2.2, 0.0, 2.0 * PI);
    pen.fill();
    for (k, radius) in (0..).zip([6.0, 10.5, 15.0]) {
        lit(bars >= k + 2);
        pen.cr.new_sub_path();
        pen.cr.arc(cx, cy - 1.5, radius, -PI * 0.75, -PI * 0.25);
        pen.stroke();
    }
    if crossed {
        pen.color(theme::TEXT_MUTED);
        pen.cr.set_line_width(2.0);
        pen.cr.move_to(cx - 9.0, cy - 15.0);
        pen.cr.line_to(cx + 9.0, cy + 1.0);
        pen.stroke();
    }
    pen.restore();
    width
}

/// "8.2" large and its unit small. Returns the width.
pub fn big_value(pen: &Pen, x: f64, y: f64, value: &str, unit: &str, c: Color) -> f64 {
    let w = pen.bold(x, y, value, 30.0, c);
    w + 3.0 + pen.text(x + w + 3.0, y, unit, 16.0, c)
}

/// A muted label at the left, the value right-aligned.
pub fn label_value(pen: &Pen, x: f64, right: f64, y: f64, label: &str, value: &str, c: Color, size: f64) {
    pen.text(x, y, label, size, theme::TEXT_MUTED);
    pen.right(right, y, value, size, c);
}

/// "≈" drawn as two tildes: not every font has it. Returns the width.
pub fn approx(pen: &Pen, x: f64, baseline: f64, size: f64, c: Color) -> f64 {
    let w = size * 0.55;
    let amp = size * 0.07;
    pen.save();
    pen.color(c);
    pen.cr.set_line_width((size * 0.08).max(1.2));
    pen.cr.set_line_cap(LineCap::Round);
    for dy in [size * 0.40, size * 0.22] {
        let y = baseline - dy;
        pen.cr.move_to(x + 1.0, y + amp);
        pen.cr.curve_to(x + w * 0.35, y - 2.0 * amp, x + w * 0.65, y + 2.0 * amp, x + w - 1.0, y - amp);
        pen.stroke();
    }
    pen.restore();
    w + 2.0
}

/// A signal strength with a real minus sign.
pub fn dbm_text(dbm: f64) -> String {
    if dbm.is_nan() {
        "--".into()
    } else if dbm < 0.0 {
        format!("−{:.0}", -dbm)
    } else {
        format!("{dbm:.0}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_formats_read_as_the_panel_always_did() {
        assert_eq!(rate(0.024), ("24".into(), " kbps"));
        assert_eq!(rate(0.9995), ("1.0".into(), " Mbps"));
        assert_eq!(rate(123.4), ("123".into(), " Mbps"));
        assert_eq!(grouped(-1234567.0), "-1,234,567");
        assert_eq!(duration(3900.0), "1h 05m");
        assert_eq!(time_of("2026-01-02 00:07:00", 12).unwrap(), "12:07 AM");
        assert_eq!(dbm_text(-52.4), "−52");
    }
}
