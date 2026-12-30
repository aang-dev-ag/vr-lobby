//! Presses, drags and the edits they make.

use comm_core::layout::{Layout, Widget, MAX_LIST_ITEMS};
use comm_core::layout_edit::{can_add, drop_slot, insert, move_widget, remove, widget_at, WidgetRef};
use comm_core::metric::WidgetType as W;

use super::{Control, ControlBox, LayoutEditor, Pending, Press, Setting, DRAG_START_PX};

/// Dragging this close to the columns' top or bottom scrolls them, this far per move.
const SCROLL_EDGE: f64 = 40.0;
const SCROLL_STEP: f64 = 18.0;
/// Pixels per unit of the laser's scroll.
const SCROLL_PX: f64 = 120.0;

impl LayoutEditor {
    fn card_at(&self, x: f64, y: f64) -> Option<WidgetRef> {
        let card = self.cards.iter().find(|(_, r)| r.contains(x, y))?;
        self.viewport.contains(x, y).then_some(card.0)
    }

    fn chip_at(&self, x: f64, y: f64) -> Option<usize> {
        self.chips.iter().position(|(_, r)| r.contains(x, y))
    }

    fn control_at(&self, x: f64, y: f64) -> Option<ControlBox> {
        // The columns' buttons scroll with them: only what is seen can be hit.
        let seen = self.viewport.contains(x, y);
        self.controls.iter().find(|c| (seen || c.control == Control::AddColumn) && c.rect.contains(x, y)).copied()
    }

    fn queue(&mut self, layout: Layout, extra: usize, target: usize) {
        self.pending = Some(Pending { base: self.press_version, layout, taken: false, extra, target });
    }

    /// The target once `edited` has lost `column`, if it did.
    fn target_after(&self, edited: &Layout, column: usize) -> usize {
        let pruned = edited.columns.len() < self.layout.columns.len();
        if pruned && column < self.target {
            self.target - 1
        } else {
            self.target
        }
    }

    fn apply_setting(&mut self, setting: Setting) {
        if setting == Setting::Close {
            self.select(None);
            return;
        }
        let Some(at) = self.selected else { return };
        let Some(&before) = widget_at(&self.layout, at) else { return };
        let mut widget = before;
        match setting {
            Setting::Compact(on) => widget.compact = on,
            Setting::ItemsFewer => widget.max_items = widget.max_items.saturating_sub(1).max(1),
            Setting::ItemsMore => widget.max_items = (widget.max_items + 1).min(MAX_LIST_ITEMS),
            Setting::Sum(on) => widget.sum_same_name = on,
            Setting::Hide(on) => widget.hide_system = on,
            Setting::Close => {}
        }
        if widget != before {
            let mut edited = self.layout.clone();
            edited.columns[at.column][at.index] = widget;
            self.queue(edited, self.extra_columns, self.target);
        }
    }

    fn apply_control(&mut self, control: ControlBox) {
        if !control.enabled {
            return;
        }
        let mut edited = self.layout.clone();
        match (control.control, control.widget) {
            (Control::Target, _) => {
                self.target = control.column;
                self.relayout();
            }
            (Control::AddColumn, _) => {
                self.extra_columns += 1;
                // The new column is where the next chip goes.
                self.target = self.shown_columns() - 1;
                self.relayout();
            }
            (Control::RemoveColumn, _) => {
                let target = self.target - usize::from(self.target > control.column);
                if control.column >= self.layout.columns.len() {
                    // An empty one made here: nothing to save.
                    self.extra_columns = self.extra_columns.saturating_sub(1);
                    self.target = target;
                    self.relayout();
                    return;
                }
                edited.columns.remove(control.column);
                self.queue(edited, self.extra_columns, target);
            }
            (Control::Compact, Some(at)) => {
                edited.columns[at.column][at.index].compact ^= true;
                self.queue(edited, self.extra_columns, self.target);
            }
            (Control::Up, Some(at)) if at.index > 0 => {
                if move_widget(&mut edited, at, at.column, at.index - 1) {
                    self.queue(edited, self.extra_columns, self.target);
                }
            }
            // The slot after the next row: slots count as the column is before the move.
            (Control::Down, Some(at)) => {
                if move_widget(&mut edited, at, at.column, at.index + 2) {
                    self.queue(edited, self.extra_columns, self.target);
                }
            }
            (Control::Remove, Some(at)) if remove(&mut edited, at) => {
                let target = self.target_after(&edited, at.column);
                self.queue(edited, self.extra_columns, target);
            }
            _ => {}
        }
    }

    fn update_drop(&mut self, x: f64, y: f64) {
        self.drop = None;
        self.over_palette = matches!(self.press, Some(Press::Card(_))) && self.palette_card.contains(x, y);
        if self.over_palette {
            return;
        }
        let Some(press) = self.press else { return };
        let real = self.layout.columns.len();
        let changes = |layout: &Layout, column: usize, slot: usize| {
            let mut trial = layout.clone();
            match press {
                Press::Card(at) => move_widget(&mut trial, at, column, slot),
                Press::Chip(kind) => insert(&mut trial, Widget::new(kind), column, slot),
                _ => false,
            }
        };
        if self.add_column.contains(x, y) {
            if changes(&self.layout, real, 0) {
                self.drop = Some((self.shown_columns(), 0));
            }
            return;
        }
        let v = self.viewport;
        if x >= v.x && x <= v.right() {
            let before = self.scroll_y;
            if y < v.y + SCROLL_EDGE {
                self.scroll_y -= SCROLL_STEP;
            }
            if y > v.y + v.h - SCROLL_EDGE {
                self.scroll_y += SCROLL_STEP;
            }
            self.clamp_scroll();
            if self.scroll_y != before {
                self.relayout();
            }
        }
        if y < v.y || y > v.y + v.h {
            return;
        }
        let Some(column) = self.lanes.iter().position(|l| x >= l.x && x <= l.right()) else { return };
        let centres: Vec<f64> =
            self.cards.iter().filter(|(at, _)| at.column == column).map(|(_, r)| r.y + r.h / 2.0).collect();
        let slot = if column < real { drop_slot(&centres, y) } else { 0 };
        // An empty column made here becomes the layout's next one.
        if changes(&self.layout, column.min(real), slot) {
            self.drop = Some((column, slot));
        }
    }

    pub fn pointer_move(&mut self, x: f64, y: f64) -> bool {
        self.pointer = (x, y);
        let Some(press) = self.press else {
            // The chip under the pointer gets its preview.
            let hover = self.chip_at(x, y);
            let changed = hover != self.hover_chip;
            self.hover_chip = hover;
            return changed;
        };
        if !matches!(press, Press::Card(_) | Press::Chip(_)) {
            return false;
        }
        if !self.dragging {
            if (x - self.press_at.0).hypot(y - self.press_at.1) < DRAG_START_PX {
                return false;
            }
            if matches!(press, Press::Chip(kind) if !can_add(&self.layout, kind)) {
                return false;
            }
            self.dragging = true;
        }
        self.update_drop(x, y);
        true
    }

    pub fn pointer_down(&mut self, x: f64, y: f64) -> bool {
        // An up that never came.
        self.cancel_press();
        (self.pointer, self.press_at) = ((x, y), (x, y));
        self.press_version = self.layout.version;
        self.status = None;
        self.hover_chip = None;
        if let Some(&(setting, _)) = self.settings.iter().find(|(_, r)| r.contains(x, y)) {
            self.press = Some(Press::Setting(setting));
            // Like the dashboard's other buttons: acts on the press.
            self.apply_setting(setting);
            return true;
        }
        if let Some(i) = self.chip_at(x, y) {
            self.press = Some(Press::Chip(self.chips[i].0));
            return true;
        }
        if let Some(control) = self.control_at(x, y) {
            self.press = Some(Press::Control(control));
            self.apply_control(control);
            return true;
        }
        if let Some(at) = self.card_at(x, y) {
            self.press = Some(Press::Card(at));
            return true;
        }
        if self.viewport.contains(x, y) {
            self.press = Some(Press::Lanes);
        }
        false
    }

    /// A tapped or dropped chip.
    fn add(&mut self, kind: W, dropped: Option<(usize, usize)>, dragged: bool) {
        if !can_add(&self.layout, kind) {
            return;
        }
        let real = self.layout.columns.len();
        let mut edited = self.layout.clone();
        let widget = Widget::new(kind);
        if dragged {
            let Some((column, slot)) = dropped else { return };
            if insert(&mut edited, widget, column.min(real), slot) {
                let filled = column >= real && column < self.shown_columns();
                self.queue(edited, self.extra_columns.saturating_sub(usize::from(filled)), self.target);
            }
            return;
        }
        // The bottom of the target column; an empty one made here becomes the layout's next.
        let target = self.target.min(self.shown_columns() - 1);
        if target < real {
            if insert(&mut edited, widget, target, usize::MAX) {
                self.queue(edited, self.extra_columns, target);
            }
        } else if insert(&mut edited, widget, real, 0) {
            self.queue(edited, self.extra_columns.saturating_sub(1), real);
        }
    }

    pub fn pointer_up(&mut self, x: f64, y: f64) -> bool {
        let Some(press) = self.press else { return false };
        self.pointer = (x, y);
        let dragged = self.dragging;
        if dragged {
            self.update_drop(x, y);
        }
        let (dropped, to_palette) = (self.drop, self.over_palette);
        self.cancel_press();
        match press {
            // A tap on the name: its settings, or back to Add on the same one.
            Press::Card(at) if !dragged => self.select((self.selected != Some(at)).then_some(at)),
            Press::Card(at) => self.drop_card(at, dropped, to_palette),
            Press::Chip(kind) => self.add(kind, dropped, dragged),
            Press::Lanes if self.selected.is_some() => self.select(None),
            _ => {}
        }
        true
    }

    fn drop_card(&mut self, at: WidgetRef, dropped: Option<(usize, usize)>, to_palette: bool) {
        let mut edited = self.layout.clone();
        if to_palette {
            if remove(&mut edited, at) {
                let target = self.target_after(&edited, at.column);
                self.queue(edited, self.extra_columns, target);
            }
            return;
        }
        let real = self.layout.columns.len();
        let Some((column, slot)) = dropped else { return };
        if move_widget(&mut edited, at, column.min(real), slot) {
            // A drop on an empty column made here fills it: one fewer empty one.
            let filled = column >= real && column < self.shown_columns();
            let extra = self.extra_columns.saturating_sub(usize::from(filled));
            let target = self.target_after(&edited, at.column);
            self.queue(edited, extra, target);
        }
    }

    pub fn pointer_leave(&mut self) -> bool {
        let changed = self.press.is_some() || self.hover_chip.is_some();
        self.hover_chip = None;
        self.cancel_press();
        changed
    }

    pub fn scroll(&mut self, dy: f64) -> bool {
        if !self.viewport.contains(self.pointer.0, self.pointer.1) && self.press.is_none() {
            return false;
        }
        let before = self.scroll_y;
        self.scroll_y -= dy * SCROLL_PX;
        self.clamp_scroll();
        if self.scroll_y == before {
            return false;
        }
        self.relayout();
        if self.dragging {
            self.update_drop(self.pointer.0, self.pointer.1);
        }
        true
    }
}
