//! Immediate-mode controls: each is drawn and, when it can be pressed, remembered as a hit box in one go, so what is
//! seen and what is hit cannot differ.

use comm_render::theme::{self, Color};
use comm_render::{draw::center_baseline, wrap_lines, Pen};

use crate::action::Action;
use crate::strings::UiText;

/// Card corner radius and inner padding.
pub const CARD_R: f64 = 20.0;
pub const CARD_PAD: f64 = 20.0;
pub const BUTTON_H: f64 = 68.0;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

pub const fn rect(x: f64, y: f64, w: f64, h: f64) -> Rect {
    Rect { x, y, w, h }
}

impl Rect {
    pub fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x <= self.x + self.w && y >= self.y && y <= self.y + self.h
    }

    pub fn centre_x(&self) -> f64 {
        self.x + self.w / 2.0
    }

    pub fn right(&self) -> f64 {
        self.x + self.w
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Hit {
    pub action: Action,
    pub rect: Rect,
}

/// The arrow beside a rotate button's label.
#[derive(Clone, Copy, PartialEq)]
pub enum Spin {
    CounterClockwise,
    Clockwise,
}

#[derive(Clone, Copy, Default)]
pub struct Style {
    pub selected: bool,
    /// A tick before the label when selected.
    pub tick: bool,
    pub spin: Option<Spin>,
    /// Drawn faded, and not pressable.
    pub disabled: bool,
    /// Waiting for a second tap: red.
    pub armed: bool,
}

impl Style {
    pub fn selected(selected: bool) -> Self {
        Self { selected, tick: true, ..Self::default() }
    }

    pub fn primary() -> Self {
        Self { selected: true, ..Self::default() }
    }
}

pub struct Canvas<'a> {
    pub pen: Pen<'a>,
    pub text: &'static UiText,
    pub hover: Option<Action>,
    pub pressed: Option<Action>,
    pub hits: &'a mut Vec<Hit>,
}

impl Canvas<'_> {
    pub fn hit(&mut self, action: Action, rect: Rect) {
        self.hits.push(Hit { action, rect });
    }

    pub fn is_pressed(&self, action: Action) -> bool {
        self.pressed == Some(action)
    }

    /// Hovered or pressed.
    pub fn is_hot(&self, action: Action) -> bool {
        self.hover == Some(action) || self.is_pressed(action)
    }

    pub fn card(&self, r: Rect, border: Option<Color>) {
        let (colour, width) = border.map_or((theme::CARD, 0.0), |c| (c, 2.0));
        self.pen.card(r.x, r.y, r.w, r.h, CARD_R, theme::CARD, colour, width);
    }

    /// Text centred on `cx` and on the band `top..top+h`, shrunk to `max`.
    pub fn centred(&self, cx: f64, (top, h): (f64, f64), text: &str, (size, max): (f64, f64), c: Color, bold: bool) {
        let size = self.pen.fit_size(text, size, size * 0.6, max, bold);
        self.pen.centered(cx, center_baseline(top, h, size), text, size, c, bold);
    }

    /// Left-aligned and centred on the band, shrunk to `max`. Returns the width.
    pub fn line(&self, x: f64, (top, h): (f64, f64), text: &str, (size, max): (f64, f64), c: Color, bold: bool) -> f64 {
        let size = self.pen.fit_size(text, size, size * 0.6, max, bold);
        self.pen.text_in(x, center_baseline(top, h, size), text, size, c, bold)
    }

    /// Lines of at most `max` wide, the first baseline at `y`. Returns the next baseline.
    pub fn paragraph(&self, (x, y): (f64, f64), text: &str, size: f64, max: f64, c: Color, bold: bool) -> f64 {
        let mut y = y;
        for line in self.wrap(text, size, max, bold) {
            self.pen.text_in(x, y, &line, size, c, bold);
            y += size * 1.35;
        }
        y
    }

    pub fn wrap(&self, text: &str, size: f64, max: f64, bold: bool) -> Vec<String> {
        wrap_lines(text, max, |s| self.pen.measure_in(s, size, bold))
    }

    pub fn button(&mut self, action: Action, r: Rect, label: &str, size: f64, style: Style) {
        let pen = &self.pen;
        if style.disabled {
            pen.fill_rounded(r.x, r.y, r.w, r.h, 18.0, theme::CONTROL);
            self.centred(r.centre_x(), (r.y, r.h), label, (size, r.w - 20.0), theme::TEXT_DISABLED, true);
            return;
        }
        let (pressed, hot) = (self.is_pressed(action), self.is_hot(action));
        if style.armed {
            pen.fill_rounded(r.x, r.y, r.w, r.h, 18.0, theme::DANGER);
        } else if style.selected {
            let fill = if pressed { theme::ACCENT_PRESSED } else { theme::ACCENT };
            pen.fill_rounded(r.x, r.y, r.w, r.h, 18.0, fill);
        } else {
            let fill = if hot { theme::CONTROL_HOVER } else { theme::CONTROL };
            pen.fill_rounded(r.x, r.y, r.w, r.h, 18.0, fill);
            let border = if pressed { theme::ACCENT } else { theme::BORDER };
            pen.stroke_rounded(r.x, r.y, r.w, r.h, 18.0, border, 2.0);
        }
        let ink = if style.selected || style.armed { theme::ON_ACCENT } else { theme::TEXT };
        let tick_w = if style.selected && style.tick { size * 0.9 } else { 0.0 };
        let spin_w = if style.spin.is_some() { size * 1.15 } else { 0.0 };
        let size = pen.fit_size(label, size, size * 0.65, r.w - 20.0 - tick_w - spin_w, true);
        let label_w = pen.measure_bold(label, size);
        let x = r.x + (r.w - label_w - tick_w - spin_w) / 2.0;
        if tick_w > 0.0 {
            pen.check(x + tick_w * 0.4, r.y + r.h / 2.0, size * 0.72, ink);
        }
        let label_x = x + tick_w + if style.spin == Some(Spin::CounterClockwise) { spin_w } else { 0.0 };
        if let Some(spin) = style.spin {
            let cx = match spin {
                Spin::CounterClockwise => x + tick_w + size * 0.45,
                Spin::Clockwise => label_x + label_w + size * 0.7,
            };
            self.rotate_arrow(cx, r.y + r.h / 2.0, size * 0.4, spin, ink);
        }
        pen.bold(label_x, center_baseline(r.y, r.h, size), label, size, ink);
        self.hit(action, r);
    }

    fn rotate_arrow(&self, cx: f64, cy: f64, r: f64, spin: Spin, c: Color) {
        let pen = &self.pen;
        let ccw = spin == Spin::CounterClockwise;
        // Screen y points down, so a growing angle goes clockwise.
        let (start, end) = if ccw { (240f64, -60f64) } else { (300.0, 600.0) };
        let (start, end) = (start.to_radians(), end.to_radians());
        pen.save();
        pen.color(c);
        pen.cr.set_line_width(r * 0.3);
        pen.cr.set_line_cap(cairo::LineCap::Round);
        pen.cr.new_path();
        if ccw {
            pen.cr.arc_negative(cx, cy, r, start, end);
        } else {
            pen.cr.arc(cx, cy, r, start, end);
        }
        pen.stroke();
        // The head, along the tangent at the end.
        let (px, py) = (cx + r * end.cos(), cy + r * end.sin());
        let sign = if ccw { 1.0 } else { -1.0 };
        let (dx, dy) = (sign * end.sin(), -sign * end.cos());
        let head = r * 0.9;
        pen.cr.move_to(px + dx * head, py + dy * head);
        pen.cr.line_to(px - dx * head * 0.35 - dy * head * 0.75, py - dy * head * 0.35 + dx * head * 0.75);
        pen.cr.line_to(px - dx * head * 0.35 + dy * head * 0.75, py - dy * head * 0.35 - dx * head * 0.75);
        pen.cr.close_path();
        pen.fill();
        pen.restore();
    }

    /// A segmented pill; the parts split the width evenly. An unusable one is faded and takes no presses.
    pub fn segmented(&mut self, r: Rect, parts: &[(Action, &str)], selected: Option<usize>, usable: bool, size: f64) {
        let drawn: Vec<_> =
            parts.iter().map(|&(a, label)| (label, self.is_pressed(a), self.hover == Some(a))).collect();
        self.pen.segmented_pill((r.x, r.y, r.w, r.h), &drawn, selected, usable, size);
        if usable {
            let part = r.w / parts.len() as f64;
            for (i, &(action, _)) in parts.iter().enumerate() {
                self.hit(action, rect(r.x + part * i as f64, r.y, part, r.h));
            }
        }
    }

    /// `[−] value [＋]` in a band of width `w`.
    pub fn stepper(&mut self, r: Rect, value: &str, [down, up]: [Action; 2]) {
        const STEP_W: f64 = 84.0;
        let value_w = r.w - 2.0 * STEP_W;
        self.centred(r.x + STEP_W + value_w / 2.0, (r.y, r.h), value, (28.0, value_w - 12.0), theme::TEXT, true);
        self.button(down, rect(r.x, r.y, STEP_W, r.h), "−", 30.0, Style::default());
        self.button(up, rect(r.right() - STEP_W, r.y, STEP_W, r.h), "＋", 30.0, Style::default());
    }
}
