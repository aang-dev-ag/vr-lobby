//! Where everything in the editor is, worked out from the layout, the selection and the scroll.

use comm_core::layout::{has_compact_view, is_process_list, MAX_COLUMNS};
use comm_core::layout_edit::{widget_at, WidgetRef};
use comm_core::metric::WidgetType as W;

use super::{Control, ControlBox, LayoutEditor, Setting, BUTTON};
use crate::ui::{rect, Rect};

const COLUMN_GAP: f64 = 12.0;
const MAX_COLUMN_W: f64 = 480.0;
pub(super) const COLUMN_PAD: f64 = 8.0;
pub(super) const HEAD_H: f64 = 44.0;
pub(super) const ROW_H: f64 = 50.0;
pub(super) const ROW_GAP: f64 = 6.0;
pub(super) const EMPTY_H: f64 = 64.0;
const ARROW_W: f64 = 40.0;
const BUTTON_GAP: f64 = 4.0;
const PILL_W: f64 = 72.0;
const NAME_MIN_W: f64 = 64.0;
const REMOVE_COLUMN_W: f64 = 64.0;
/// A row with the name and ↑ ↓ ×, and one with Compact too.
const ROW_ARROWS_W: f64 = 12.0 + NAME_MIN_W + 6.0 + 3.0 * ARROW_W + 2.0 * BUTTON_GAP + 3.0;
const ROW_FULL_W: f64 = ROW_ARROWS_W + PILL_W + 6.0;

pub(super) const PALETTE_PAD: f64 = 20.0;
const CHIPS_PER_ROW: usize = 4;
const CHIP_H: f64 = 44.0;
const CHIP_GAP: f64 = 8.0;
const CHIP_ROW_GAP: f64 = 6.0;
const GROUP_TOP: f64 = 50.0;
const GROUP_LABEL_H: f64 = 20.0;
const GROUP_GAP: f64 = 10.0;
pub(super) const SETTING_H: f64 = 44.0;
pub(super) const SETTING_GAP: f64 = 10.0;
pub(super) const SETTING_CONTROL_W: f64 = 270.0;
pub(super) const CLOSE_W: f64 = 130.0;

/// Cards, Redux, the whole panel.
const CHIP_GROUPS: [&[W]; 3] = [
    &[
        W::Frame,
        W::Cpu,
        W::GpuRam,
        W::Power,
        W::Battery,
        W::Temp,
        W::CpuItems,
        W::RamItems,
        W::Network,
        W::General,
        W::Lobby,
    ],
    &[W::Overview, W::Memory, W::LinkAudio, W::PowerBattery],
    &[W::Classic],
];

fn chip_weight(kind: W) -> f64 {
    match kind {
        W::Memory => 0.9,
        W::LinkAudio => 0.8,
        W::PowerBattery => 1.3,
        _ => 1.0,
    }
}

fn column_height(rows: usize) -> f64 {
    let body = if rows == 0 { EMPTY_H } else { rows as f64 * ROW_H + (rows - 1) as f64 * ROW_GAP };
    COLUMN_PAD + HEAD_H + 6.0 + body + COLUMN_PAD
}

impl LayoutEditor {
    pub(super) fn relayout(&mut self) {
        let real = self.layout.columns.len();
        let least = usize::from(real == 0);
        self.extra_columns = self.extra_columns.clamp(least, MAX_COLUMNS.saturating_sub(real).max(least));
        let shown = real + self.extra_columns;
        self.target = self.target.min(shown - 1);
        let column_w = ((self.viewport.w - (shown - 1) as f64 * COLUMN_GAP) / shown as f64).min(MAX_COLUMN_W);
        let row_w = column_w - 2.0 * COLUMN_PAD;
        self.row_arrows = row_w >= ROW_ARROWS_W;
        self.row_pill = row_w >= ROW_FULL_W;
        // A layout that got shorter must not keep a scroll only the old height allowed.
        let rows_of = |c: usize| self.layout.columns.get(c).map_or(0, Vec::len);
        self.content_h = (0..shown).map(|c| column_height(rows_of(c))).fold(0.0, f64::max);
        self.clamp_scroll();
        self.lay_columns(shown, column_w, row_w);
        self.lay_side();
    }

    pub(super) fn clamp_scroll(&mut self) {
        self.scroll_y = self.scroll_y.clamp(0.0, (self.content_h - self.viewport.h).max(0.0));
    }

    fn lay_columns(&mut self, shown: usize, column_w: f64, row_w: f64) {
        self.lanes.clear();
        self.cards.clear();
        self.controls.clear();
        for column in 0..shown {
            let rows = self.layout.columns.get(column).map_or(0, Vec::len);
            let x = self.viewport.x + column as f64 * (column_w + COLUMN_GAP);
            let lane = rect(x, self.viewport.y - self.scroll_y, column_w, column_height(rows));
            self.lanes.push(lane);
            let head_y = lane.y + COLUMN_PAD;
            let remove_w = (row_w * 0.3).clamp(BUTTON, REMOVE_COLUMN_W);
            let remove_x = lane.right() - COLUMN_PAD - remove_w;
            let name_x = lane.x + COLUMN_PAD;
            self.push_control(
                Control::Target,
                column,
                None,
                rect(name_x, head_y, remove_x - 6.0 - name_x, BUTTON),
                true,
            );
            let remove = rect(remove_x, head_y, remove_w, BUTTON);
            self.push_control(Control::RemoveColumn, column, None, remove, shown > 1);
            let mut y = head_y + HEAD_H + 6.0;
            for index in 0..rows {
                let at = WidgetRef { column, index };
                let row = rect(lane.x + COLUMN_PAD, y, row_w, ROW_H);
                self.cards.push((at, row));
                self.lay_row(at, row, rows);
                y += ROW_H + ROW_GAP;
            }
        }
        let add = self.add_column;
        self.push_control(Control::AddColumn, 0, None, add, shown < MAX_COLUMNS);
    }

    fn push_control(&mut self, control: Control, column: usize, widget: Option<WidgetRef>, rect: Rect, enabled: bool) {
        self.controls.push(ControlBox { control, column, widget, rect, enabled });
    }

    /// A row's buttons, from the right.
    fn lay_row(&mut self, at: WidgetRef, row: Rect, rows: usize) {
        let y = row.y + (ROW_H - BUTTON) / 2.0;
        let mut x = row.right() - 3.0 - ARROW_W;
        let column = at.column;
        self.push_control(Control::Remove, column, Some(at), rect(x, y, ARROW_W, BUTTON), true);
        if self.row_arrows {
            x -= BUTTON_GAP + ARROW_W;
            let down = rect(x, y, ARROW_W, BUTTON);
            self.push_control(Control::Down, column, Some(at), down, at.index + 1 < rows);
            x -= BUTTON_GAP + ARROW_W;
            self.push_control(Control::Up, column, Some(at), rect(x, y, ARROW_W, BUTTON), at.index > 0);
        }
        let compact = widget_at(&self.layout, at).is_some_and(|w| has_compact_view(w.kind));
        if self.row_pill && compact {
            self.push_control(Control::Compact, column, Some(at), rect(x - 6.0 - PILL_W, y, PILL_W, BUTTON), true);
        }
    }

    /// The right card: the chips, or the selected widget's settings.
    fn lay_side(&mut self) {
        self.chips.clear();
        self.group_labels.clear();
        self.settings.clear();
        let x = self.palette_card.x + PALETTE_PAD;
        let w = self.palette_card.w - 2.0 * PALETTE_PAD;
        match self.selected.and_then(|at| widget_at(&self.layout, at)).map(|w| w.kind) {
            None => self.lay_chips(x, w),
            Some(kind) => {
                self.hover_chip = None;
                self.lay_settings(kind, x, w);
            }
        }
    }

    fn lay_chips(&mut self, x: f64, w: f64) {
        let chip_w = (w - (CHIPS_PER_ROW - 1) as f64 * CHIP_GAP) / CHIPS_PER_ROW as f64;
        let mut top = self.palette_card.y + GROUP_TOP;
        for (group, kinds) in CHIP_GROUPS.iter().enumerate() {
            self.group_labels.push((group, top + 14.0));
            let chips_y = top + GROUP_LABEL_H;
            let mut cx = x;
            for (i, &kind) in kinds.iter().enumerate() {
                if i % CHIPS_PER_ROW == 0 {
                    cx = x;
                }
                let weight = chip_weight(kind);
                let width = chip_w * weight + (weight - 1.0) * CHIP_GAP;
                let y = chips_y + (i / CHIPS_PER_ROW) as f64 * (CHIP_H + CHIP_ROW_GAP);
                self.chips.push((kind, rect(cx, y, width, CHIP_H)));
                cx += width + CHIP_GAP;
            }
            let rows = kinds.len().div_ceil(CHIPS_PER_ROW) as f64;
            top = chips_y + rows * CHIP_H + (rows - 1.0) * CHIP_ROW_GAP + GROUP_GAP;
        }
        if self.hover_chip.is_some_and(|i| i >= self.chips.len()) {
            self.hover_chip = None;
        }
    }

    fn lay_settings(&mut self, kind: W, x: f64, w: f64) {
        let close = rect(x + w - CLOSE_W, self.palette_card.y + 12.0, CLOSE_W, BUTTON);
        self.settings.push((Setting::Close, close));
        let control_x = x + w - SETTING_CONTROL_W;
        let half = SETTING_CONTROL_W / 2.0;
        let mut y = self.palette_card.y + 70.0;
        let settings = &mut self.settings;
        let pair = |y: &mut f64, a: Setting, b: Setting, settings: &mut Vec<(Setting, Rect)>| {
            settings.push((a, rect(control_x, *y, half, SETTING_H)));
            settings.push((b, rect(control_x + half, *y, half, SETTING_H)));
            *y += SETTING_H + SETTING_GAP;
        };
        if has_compact_view(kind) {
            pair(&mut y, Setting::Compact(true), Setting::Compact(false), settings);
        }
        if is_process_list(kind) {
            // − value +: the value sits between the two.
            let step = SETTING_H * 1.5;
            settings.push((Setting::ItemsFewer, rect(control_x, y, step, SETTING_H)));
            settings.push((Setting::ItemsMore, rect(control_x + SETTING_CONTROL_W - step, y, step, SETTING_H)));
            y += SETTING_H + SETTING_GAP;
            pair(&mut y, Setting::Sum(true), Setting::Sum(false), settings);
            pair(&mut y, Setting::Hide(true), Setting::Hide(false), settings);
        }
    }
}
