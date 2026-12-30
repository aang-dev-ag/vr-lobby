//! The right card: the Add chips, or the selected widget's settings.

use comm_core::layout::{has_compact_view, is_process_list, Widget};
use comm_core::layout_edit::{can_add, count};
use comm_render::draw::center_baseline;
use comm_render::theme;
use comm_render::Pen;

use super::boxes::{CLOSE_W, PALETTE_PAD, SETTING_CONTROL_W, SETTING_GAP, SETTING_H};
use super::draw::{centred, filled, outlined};
use super::{LayoutEditor, Press, Setting};
use crate::strings::{fill, UiText};
use crate::ui::rect;

impl LayoutEditor {
    /// The card, its border red while a row is held over it to be removed.
    fn side_card(&self, pen: &Pen) {
        let card = self.palette_card;
        let (border, width) = if self.over_palette { (theme::DANGER, 3.0) } else { (theme::CARD, 0.0) };
        pen.card(card.x, card.y, card.w, card.h, 20.0, theme::CARD, border, width);
    }

    pub(super) fn draw_palette(&self, pen: &Pen, t: &'static UiText) {
        self.side_card(pen);
        let card = self.palette_card;
        let x = card.x + PALETTE_PAD;
        if self.over_palette {
            pen.bold(x, card.y + 40.0, t.editor_drop_to_remove, 22.0, theme::DANGER);
        } else {
            let title_w = pen.bold(x, card.y + 40.0, t.palette_title, 22.0, theme::TEXT);
            let hint = fill(t.palette_hint, &[&self.column_name(t, self.target)]);
            let at = x + title_w + 14.0;
            let size = pen.fit_size(&hint, 15.0, 11.0, card.right() - PALETTE_PAD - at, false);
            pen.text(at, card.y + 39.0, &hint, size, theme::TEXT_MUTED);
        }
        let groups = [t.palette_group_cards, t.palette_group_redux, t.palette_group_whole];
        for &(group, baseline) in &self.group_labels {
            pen.bold(x, baseline, groups[group], 14.0, theme::TEXT_MUTED);
        }
        for (i, &(kind, r)) in self.chips.iter().enumerate() {
            let present = !can_add(&self.layout, kind) && count(&self.layout, kind) > 0;
            let hot = self.hover_chip == Some(i) || matches!(self.press, Some(Press::Chip(k)) if k == kind);
            filled(pen, r, r.h / 2.0, if hot { theme::CONTROL_HOVER } else { theme::CONTROL });
            if !present {
                outlined(pen, r, r.h / 2.0, if hot { theme::ACCENT } else { theme::BORDER }, 1.5);
            }
            // "＋ Frame" to add it; "✓ Frame", muted, when it is on the panel already.
            let label = self.chip_label(kind, t);
            let shown = if present { label.to_string() } else { format!("＋ {label}") };
            let tick_w = if present { 18.0 } else { 0.0 };
            let size = pen.fit_size(&shown, 16.0, 11.0, r.w - 16.0 - tick_w, false);
            let at = r.x + (r.w - pen.measure(&shown, size) - tick_w) / 2.0;
            if present {
                pen.check(at + 6.0, r.y + r.h / 2.0, 12.0, theme::TEXT_MUTED);
            }
            let ink = if present { theme::TEXT_MUTED } else { theme::TEXT };
            pen.text(at + tick_w, center_baseline(r.y, r.h, size), &shown, size, ink);
        }
    }

    fn holding(&self, setting: Setting) -> bool {
        matches!(self.press, Some(Press::Setting(s)) if s == setting)
    }

    fn setting_button(&self, pen: &Pen, setting: Setting, label: &str, size: f64) {
        for &(_, r) in self.settings.iter().filter(|(s, _)| *s == setting) {
            filled(pen, r, 12.0, if self.holding(setting) { theme::CONTROL_HOVER } else { theme::CONTROL });
            outlined(pen, r, 12.0, theme::BORDER, 1.5);
            centred(pen, r, label, (size, 12.0), 16.0, theme::TEXT, true);
        }
    }

    /// On / Off as the dashboard's segmented pill, its halves being the two buttons.
    fn setting_pill(&self, pen: &Pen, t: &UiText, [on, off]: [Setting; 2], value: bool) {
        let at = |wanted: Setting| self.settings.iter().find(|(s, _)| *s == wanted).map(|&(_, r)| r);
        let (Some(a), Some(b)) = (at(on), at(off)) else { return };
        let parts = [(t.on, self.holding(on), false), (t.off, self.holding(off), false)];
        pen.segmented_pill((a.x, a.y, b.right() - a.x, a.h), &parts, Some(usize::from(!value)), true, 20.0);
    }

    pub(super) fn draw_settings(&self, pen: &Pen, t: &'static UiText, widget: &Widget) {
        self.side_card(pen);
        let card = self.palette_card;
        let x = card.x + PALETTE_PAD;
        let w = card.w - 2.0 * PALETTE_PAD;
        if self.over_palette {
            pen.bold(x, card.y + 40.0, t.editor_drop_to_remove, 22.0, theme::DANGER);
        } else {
            let title = self.widget_title(widget.kind, t.lang);
            let size = pen.fit_size(title, 22.0, 14.0, w - CLOSE_W - 16.0, true);
            pen.bold(x, card.y + 40.0, title, size, theme::TEXT);
        }
        self.setting_button(pen, Setting::Close, t.settings_close, 18.0);
        let mut y = card.y + 70.0;
        let label = |y: f64, text: &str| {
            let size = pen.fit_size(text, 18.0, 12.0, w - SETTING_CONTROL_W - 12.0, false);
            pen.text(x, center_baseline(y, SETTING_H, size), text, size, theme::TEXT_MUTED);
        };
        let row = |y: &mut f64, text: &str| {
            label(*y, text);
            *y += SETTING_H + SETTING_GAP;
        };
        let compact = has_compact_view(widget.kind);
        let list = is_process_list(widget.kind);
        if compact {
            row(&mut y, t.row_compact);
            self.setting_pill(pen, t, [Setting::Compact(true), Setting::Compact(false)], widget.compact);
        }
        if list {
            let value = rect(x + w - SETTING_CONTROL_W, y, SETTING_CONTROL_W, SETTING_H);
            row(&mut y, t.row_items);
            self.setting_button(pen, Setting::ItemsFewer, "−", 24.0);
            self.setting_button(pen, Setting::ItemsMore, "+", 24.0);
            centred(pen, value, &widget.max_items.to_string(), (20.0, 20.0), 0.0, theme::TEXT, true);
            row(&mut y, t.row_sum_same_name);
            self.setting_pill(pen, t, [Setting::Sum(true), Setting::Sum(false)], widget.sum_same_name);
            row(&mut y, t.row_hide_system);
            self.setting_pill(pen, t, [Setting::Hide(true), Setting::Hide(false)], widget.hide_system);
        }
        if !compact && !list {
            label(y, t.no_settings);
        }
    }
}
