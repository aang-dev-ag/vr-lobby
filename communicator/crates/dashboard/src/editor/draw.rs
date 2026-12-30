//! Drawing the Current panel card and what is being dragged.

use comm_core::layout::MAX_COLUMNS;
use comm_core::layout_edit::{widget_at, WidgetRef};
use comm_render::draw::center_baseline;
use comm_render::theme::{self, blend, Color};
use comm_render::Pen;

use super::boxes::{COLUMN_PAD, EMPTY_H, HEAD_H, ROW_GAP};
use super::{CommitOutcome, Control, ControlBox, LayoutEditor, Press};
use crate::strings::UiText;
use crate::ui::{rect, Rect};

pub(super) fn faded(pen: &Pen, fade: bool, draw: impl FnOnce()) {
    if !fade {
        draw();
        return;
    }
    pen.cr.push_group();
    draw();
    if pen.cr.pop_group_to_source().is_ok() {
        let _ = pen.cr.paint_with_alpha(0.32);
    }
}

pub(super) fn centred(pen: &Pen, r: Rect, text: &str, (size, min): (f64, f64), pad: f64, c: Color, bold: bool) {
    let size = pen.fit_size(text, size, min, r.w - pad, bold);
    pen.centered(r.centre_x(), center_baseline(r.y, r.h, size), text, size, c, bold);
}

pub(super) fn filled(pen: &Pen, r: Rect, radius: f64, c: Color) {
    pen.fill_rounded(r.x, r.y, r.w, r.h, radius, c);
}

pub(super) fn outlined(pen: &Pen, r: Rect, radius: f64, c: Color, width: f64) {
    pen.stroke_rounded(r.x, r.y, r.w, r.h, radius, c, width);
}

fn dashed(pen: &Pen, r: Rect, radius: f64, c: Color) {
    pen.cr.set_dash(&[8.0, 6.0], 0.0);
    outlined(pen, r, radius, c, 2.0);
    pen.cr.set_dash(&[], 0.0);
}

/// Two sentences on two lines: Japanese has no spaces to wrap at.
fn sentences(text: &str) -> (&str, Option<&str>) {
    let cut = text.find('。').map(|i| i + '。'.len_utf8()).or_else(|| text.find(". ").map(|i| i + 1));
    match cut {
        Some(at) if at < text.len() => (&text[..at], Some(text[at..].trim_start())),
        _ => (text, None),
    }
}

impl LayoutEditor {
    fn pressed_on(&self, control: &ControlBox) -> bool {
        matches!(&self.press, Some(Press::Control(p)) if p.same(control))
    }

    fn draw_title(&self, pen: &Pen, t: &UiText) {
        let card = self.layout_card;
        pen.card(card.x, card.y, card.w, card.h, 20.0, theme::CARD, theme::CARD, 0.0);
        let x = card.x + 20.0;
        let title_w = pen.bold(x, card.y + 40.0, t.editor_title, 22.0, theme::TEXT);
        // How the last edit went, else the hint.
        let (line, ink, bold) = match self.status {
            Some(CommitOutcome::Applied) => (t.layout_saved, theme::SUCCESS, true),
            Some(CommitOutcome::Stale) => (t.layout_stale, theme::WARN, true),
            Some(CommitOutcome::Failed) => (t.layout_save_failed, theme::DANGER, true),
            None => (t.editor_hint, theme::TEXT_MUTED, false),
        };
        let at = x + title_w + 14.0;
        let size = pen.fit_size(line, 15.0, 11.0, self.add_column.x - 14.0 - at, bold);
        pen.text_in(at, card.y + 39.0, line, size, ink, bold);
    }

    /// Dashed; while a widget is dragged it is where to drop it for a new column.
    fn draw_add_column(&self, pen: &Pen, t: &UiText) {
        let r = self.add_column;
        let shown = self.shown_columns();
        let can = shown < MAX_COLUMNS;
        let dropping = self.dragging && can;
        let over = self.dragging && self.drop.is_some_and(|(column, _)| column == shown);
        let pressed = matches!(self.press, Some(Press::Control(c)) if c.control == Control::AddColumn);
        faded(pen, !can, || {
            if over || pressed {
                filled(pen, r, 12.0, if over { theme::ACCENT } else { theme::CONTROL_HOVER });
            } else {
                dashed(pen, r, 12.0, if dropping { theme::ACCENT } else { theme::BORDER });
            }
            let label = if dropping { t.editor_drop_new_column } else { t.editor_add_column };
            let ink = if over {
                theme::ON_ACCENT
            } else if dropping {
                theme::ACCENT_TEXT
            } else {
                theme::TEXT
            };
            centred(pen, r, label, (17.0, 11.0), 20.0, ink, over);
        });
    }

    /// "Column N ← adding here" and `Col ×`.
    fn draw_header(&self, pen: &Pen, t: &UiText, column: usize) {
        for c in self.controls.iter().filter(|c| c.column == column && c.widget.is_none()) {
            let r = c.rect;
            if c.control == Control::Target {
                if self.pressed_on(c) {
                    filled(pen, r, 10.0, theme::CONTROL_HOVER);
                }
                let target = column == self.target;
                // "Column 3", or "3" in a narrow one.
                let mut name = self.column_name(t, column);
                let mut size = pen.fit_size(&name, 17.0, 12.0, r.w - 14.0, true);
                if pen.measure_bold(&name, size) > r.w - 14.0 {
                    (name, size) = ((column + 1).to_string(), 17.0);
                }
                let ink = if target { theme::ACCENT } else { theme::TEXT };
                let name_w = pen.bold(r.x + 8.0, center_baseline(r.y, r.h, size), &name, size, ink);
                if target {
                    let room = r.w - 8.0 - name_w - 18.0;
                    let size = pen.fit_size(t.editor_add_target, 15.0, 11.0, room, true);
                    if pen.measure_bold(t.editor_add_target, size) <= room {
                        let y = center_baseline(r.y, r.h, size);
                        pen.bold(r.x + 20.0 + name_w, y, t.editor_add_target, size, theme::ACCENT_TEXT);
                    }
                }
            } else if c.control == Control::RemoveColumn {
                faded(pen, !c.enabled, || {
                    filled(pen, r, 12.0, if self.pressed_on(c) { theme::CONTROL_HOVER } else { theme::BG });
                    outlined(pen, r, 12.0, theme::BORDER, 1.5);
                    centred(pen, r, t.editor_remove_column, (15.0, 10.0), 6.0, theme::TEXT, false);
                });
            }
        }
    }

    fn draw_lanes(&self, pen: &Pen, t: &UiText) {
        for (column, &lane) in self.lanes.iter().enumerate() {
            let drop_here = self.dragging && self.drop.is_some_and(|(c, _)| c == column);
            filled(pen, lane, 14.0, theme::BG);
            if column == self.target || drop_here {
                outlined(pen, lane, 14.0, theme::ACCENT, 2.0);
            }
            self.draw_header(pen, t, column);
            if self.layout.columns.get(column).is_some_and(|c| !c.is_empty()) {
                continue;
            }
            let y = lane.y + COLUMN_PAD + HEAD_H + 6.0;
            let hint = rect(lane.x + COLUMN_PAD, y, lane.w - 2.0 * COLUMN_PAD, EMPTY_H);
            dashed(pen, hint, 12.0, if drop_here { theme::ACCENT } else { theme::CONTROL_HOVER });
            let (first, second) = sentences(t.editor_empty_column);
            let max = hint.w - 16.0;
            let mut size = pen.fit_size(first, 15.0, 10.0, max, false);
            if let Some(second) = second {
                size = size.min(pen.fit_size(second, 15.0, 10.0, max, false));
                let middle = hint.y + hint.h / 2.0;
                pen.centered(hint.centre_x(), middle - 4.0, first, size, theme::TEXT_MUTED, false);
                pen.centered(hint.centre_x(), middle + size + 2.0, second, size, theme::TEXT_MUTED, false);
            } else {
                let y = center_baseline(hint.y, hint.h, size);
                pen.centered(hint.centre_x(), y, first, size, theme::TEXT_MUTED, false);
            }
        }
    }

    /// A row's buttons. Returns where its name has to end.
    fn draw_row_buttons(&self, pen: &Pen, t: &UiText, at: WidgetRef, row: Rect) -> f64 {
        let mut name_right = row.right() - 6.0;
        for b in self.controls.iter().filter(|c| c.widget == Some(at)) {
            let r = b.rect;
            name_right = name_right.min(r.x - 6.0);
            let pressed = self.pressed_on(b);
            if b.control == Control::Compact {
                let on = widget_at(&self.layout, at).is_some_and(|w| w.compact);
                let fill = match (on, pressed) {
                    (true, false) => theme::ACCENT,
                    (true, true) => theme::ACCENT_PRESSED,
                    (false, true) => theme::CONTROL_HOVER,
                    (false, false) => theme::CONTROL,
                };
                filled(pen, r, r.h / 2.0, fill);
                if !on {
                    outlined(pen, r, r.h / 2.0, theme::BORDER, 1.5);
                }
                let ink = if on { theme::ON_ACCENT } else { theme::TEXT_MUTED };
                centred(pen, r, t.editor_compact, (14.0, 10.0), 12.0, ink, true);
                continue;
            }
            faded(pen, !b.enabled, || {
                let danger = b.control == Control::Remove;
                let fill = if danger {
                    blend(theme::DANGER, theme::BG, if pressed { 0.32 } else { 0.16 })
                } else if pressed {
                    theme::BORDER
                } else {
                    theme::CONTROL_HOVER
                };
                filled(pen, r, 12.0, fill);
                let (glyph, size, ink) = match b.control {
                    Control::Up => ("↑", 19.0, theme::TEXT),
                    Control::Down => ("↓", 19.0, theme::TEXT),
                    _ => ("×", 24.0, theme::DANGER),
                };
                centred(pen, r, glyph, (size, size), 0.0, ink, !danger);
            });
        }
        name_right
    }

    fn draw_rows(&self, pen: &Pen, t: &UiText) {
        for &(at, row) in &self.cards {
            let Some(widget) = widget_at(&self.layout, at) else { continue };
            let held = matches!(self.press, Some(Press::Card(c)) if c == at);
            let lifted = held && self.dragging;
            faded(pen, lifted, || {
                filled(pen, row, 12.0, if held && !lifted { theme::CONTROL_HOVER } else { theme::CONTROL });
                if self.selected == Some(at) {
                    outlined(pen, row, 12.0, theme::ACCENT, 2.5);
                }
                let name_w = self.draw_row_buttons(pen, t, at, row) - (row.x + 14.0);
                let title = self.widget_title(widget.kind, t.lang);
                let size = pen.fit_size(title, 18.0, 13.0, name_w, false);
                let shown = pen.ellipsize(title, size, name_w, false);
                pen.text(row.x + 14.0, center_baseline(row.y, row.h, size), &shown, size, theme::TEXT);
            });
        }
    }

    /// Where a drop would go. An empty column shows it by its outline.
    fn draw_drop_marker(&self, pen: &Pen) {
        let Some((column, slot)) = self.drop.filter(|&(c, _)| self.dragging && c < self.layout.columns.len()) else {
            return;
        };
        let Some(&lane) = self.lanes.get(column) else { return };
        let rows: Vec<Rect> = self.cards.iter().filter(|(at, _)| at.column == column).map(|&(_, r)| r).collect();
        let y = match (rows.get(slot), rows.last()) {
            (Some(r), _) => r.y - ROW_GAP / 2.0,
            (None, Some(last)) => last.y + last.h + ROW_GAP / 2.0,
            (None, None) => lane.y + COLUMN_PAD + HEAD_H + 3.0,
        };
        pen.fill_rounded(lane.x + 6.0, y - 3.0, lane.w - 12.0, 6.0, 3.0, theme::ACCENT);
        pen.disc(lane.x + 8.0, y, 7.0, theme::ACCENT);
        pen.disc(lane.right() - 8.0, y, 7.0, theme::ACCENT);
    }

    pub(super) fn draw_columns(&self, pen: &Pen, t: &UiText) {
        self.draw_title(pen, t);
        self.draw_add_column(pen, t);
        let v = self.viewport;
        pen.save();
        pen.cr.rectangle(v.x, v.y, v.w, v.h);
        pen.cr.clip();
        self.draw_lanes(pen, t);
        self.draw_rows(pen, t);
        self.draw_drop_marker(pen);
        if self.content_h > v.h {
            let thumb = (v.h * v.h / self.content_h).max(40.0);
            let y = v.y + (v.h - thumb) * self.scroll_y / (self.content_h - v.h);
            pen.color_a(theme::BORDER, 0.8);
            pen.rounded_rect(v.right() - 6.0, y, 5.0, thumb, 2.5);
            pen.fill();
        }
        pen.restore();
    }

    pub(super) fn draw_ghost(&self, pen: &Pen, t: &'static UiText) {
        if !self.dragging {
            return;
        }
        let (title, width) = match self.press {
            Some(Press::Card(at)) => {
                let Some(widget) = widget_at(&self.layout, at) else { return };
                let width = self.cards.iter().find(|(a, _)| *a == at).map_or(260.0, |(_, r)| r.w);
                (self.widget_title(widget.kind, t.lang), width)
            }
            Some(Press::Chip(kind)) => (self.chip_label(kind, t), 260.0),
            _ => return,
        };
        let r = rect(self.pointer.0 - width / 2.0, self.pointer.1 - 20.0, width, super::boxes::ROW_H);
        pen.color_a(theme::CONTROL_HOVER, 0.92);
        pen.rounded_rect(r.x, r.y, r.w, r.h, 12.0);
        pen.fill();
        outlined(pen, r, 12.0, if self.over_palette { theme::DANGER } else { theme::ACCENT }, 3.0);
        let size = pen.fit_size(title, 18.0, 13.0, r.w - 28.0, true);
        pen.bold(r.x + 14.0, center_baseline(r.y, r.h, size), title, size, theme::TEXT);
    }
}
