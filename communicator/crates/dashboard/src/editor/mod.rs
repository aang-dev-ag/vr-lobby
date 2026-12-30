//! The Layout page's editor. Ported from `layout_editor.cpp` of frame-perf-overlay (MIT, © sasaken1102r and
//! contributors).
//!
//! "Current panel": the columns side by side. A column's header picks it as the one the Add card puts widgets in, and
//! `Col ×` removes it. A row has its widget's name, Compact, ↑, ↓ and ×; it can also be dragged to another place, onto
//! `+ Add column`, or onto the right card to remove it. A tap on the name opens the widget's settings in place of the
//! Add card. "Add": a chip appends its widget to the target column, or is dragged to a place; hovering one shows the
//! widget with the panel's current readings. An empty column lives only here until a widget goes into it. Every change
//! is handed out as a whole layout with the version it was made on.

mod boxes;
mod draw;
mod events;
mod preview;
mod side;
#[cfg(test)]
mod tests;

use comm_core::layout::Layout;
use comm_core::layout_edit::{widget_at, WidgetRef};
use comm_core::metric::WidgetType as W;
use comm_core::text::{text, Lang};
use comm_render::{GridRenderer, Pen, WidgetContext};

use crate::strings::{fill, UiText};
use crate::ui::{rect, Rect};

/// How far a press must move before it drags.
const DRAG_START_PX: f64 = 14.0;
/// The Current panel card's inner padding, and the title row above the columns.
const CARD_PAD_X: f64 = 16.0;
const TITLE_H: f64 = 62.0;
const ADD_COLUMN_W: f64 = 200.0;
/// Every button: an easy laser target.
const BUTTON: f64 = 44.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CommitOutcome {
    Applied,
    /// The layout changed while the edit was being made.
    Stale,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Control {
    /// A column's header: where a tapped chip goes.
    Target,
    RemoveColumn,
    AddColumn,
    Compact,
    Up,
    Down,
    Remove,
}

#[derive(Clone, Copy, Debug)]
pub struct ControlBox {
    pub control: Control,
    /// The shown column (`Target`, `RemoveColumn`).
    pub column: usize,
    /// The row's widget (`Compact`, `Up`, `Down`, `Remove`).
    pub widget: Option<WidgetRef>,
    pub rect: Rect,
    /// Faded and dead when false.
    pub enabled: bool,
}

impl ControlBox {
    fn same(&self, other: &ControlBox) -> bool {
        (self.control, self.column, self.widget) == (other.control, other.column, other.widget)
    }
}

/// A selected widget's settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Setting {
    /// Back to the Add card.
    Close,
    Compact(bool),
    ItemsFewer,
    ItemsMore,
    Sum(bool),
    Hide(bool),
}

#[derive(Clone, Copy, Debug)]
enum Press {
    Card(WidgetRef),
    Chip(W),
    Setting(Setting),
    Control(ControlBox),
    /// Empty space among the columns.
    Lanes,
}

/// An edit waiting for the caller's answer.
struct Pending {
    base: u32,
    layout: Layout,
    taken: bool,
    /// The empty columns and the target once it is applied.
    extra: usize,
    target: usize,
}

pub struct LayoutEditor {
    layout_card: Rect,
    palette_card: Rect,
    bounds: Rect,
    /// The columns' visible area, and `+ Add column`.
    viewport: Rect,
    add_column: Rect,
    layout: Layout,
    /// Empty columns made here, shown after the layout's.
    extra_columns: usize,
    target: usize,
    lanes: Vec<Rect>,
    cards: Vec<(WidgetRef, Rect)>,
    controls: Vec<ControlBox>,
    chips: Vec<(W, Rect)>,
    /// A chip group and its heading's baseline.
    group_labels: Vec<(usize, f64)>,
    settings: Vec<(Setting, Rect)>,
    /// Whether the rows have room for Compact, and for ↑ ↓.
    row_pill: bool,
    row_arrows: bool,
    content_h: f64,
    scroll_y: f64,
    press: Option<Press>,
    press_version: u32,
    press_at: (f64, f64),
    pointer: (f64, f64),
    dragging: bool,
    /// The shown column and slot a drag would drop into.
    drop: Option<(usize, usize)>,
    over_palette: bool,
    hover_chip: Option<usize>,
    selected: Option<WidgetRef>,
    selected_kind: Option<W>,
    pending: Option<Pending>,
    status: Option<CommitOutcome>,
}

fn find_kind(layout: &Layout, kind: W) -> Option<WidgetRef> {
    layout
        .columns
        .iter()
        .enumerate()
        .find_map(|(column, list)| list.iter().position(|w| w.kind == kind).map(|index| WidgetRef { column, index }))
}

impl LayoutEditor {
    pub fn new(layout_card: Rect, palette_card: Rect, bounds: Rect) -> Self {
        let l = layout_card;
        let mut editor = Self {
            layout_card,
            palette_card,
            bounds,
            viewport: rect(l.x + CARD_PAD_X, l.y + TITLE_H, l.w - 2.0 * CARD_PAD_X, l.h - TITLE_H - 14.0),
            add_column: rect(l.right() - CARD_PAD_X - ADD_COLUMN_W, l.y + 10.0, ADD_COLUMN_W, BUTTON),
            layout: Layout { version: 0, columns: Vec::new() },
            extra_columns: 0,
            target: 0,
            lanes: Vec::new(),
            cards: Vec::new(),
            controls: Vec::new(),
            chips: Vec::new(),
            group_labels: Vec::new(),
            settings: Vec::new(),
            row_pill: true,
            row_arrows: true,
            content_h: 0.0,
            scroll_y: 0.0,
            press: None,
            press_version: 0,
            press_at: (0.0, 0.0),
            pointer: (-1.0, -1.0),
            dragging: false,
            drop: None,
            over_palette: false,
            hover_chip: None,
            selected: None,
            selected_kind: None,
            pending: None,
            status: None,
        };
        editor.relayout();
        editor
    }

    /// Takes the live layout; does nothing when it is the one already shown.
    pub fn sync(&mut self, layout: &Layout) -> bool {
        if layout.version == self.layout.version && layout.same_widgets(&self.layout) {
            return false;
        }
        let moved = layout.version != self.layout.version;
        // An empty layout shows a column it does not have; with widgets again, it is not needed.
        if self.layout.columns.is_empty() && !layout.columns.is_empty() {
            self.extra_columns = 0;
        }
        self.layout = layout.clone();
        if moved {
            // The layout came from elsewhere: a drag made on the old one would use the wrong places.
            if matches!(self.press, Some(Press::Card(_) | Press::Chip(_) | Press::Lanes)) {
                self.cancel_press();
            }
            self.extra_columns = 0;
        }
        self.reselect();
        self.relayout();
        true
    }

    fn reselect(&mut self) {
        self.selected = self.selected_kind.and_then(|kind| find_kind(&self.layout, kind));
        if self.selected.is_none() {
            self.selected_kind = None;
        }
    }

    fn select(&mut self, at: Option<WidgetRef>) {
        let widget = at.and_then(|a| widget_at(&self.layout, a));
        self.selected_kind = widget.map(|w| w.kind);
        self.selected = widget.and(at);
        self.relayout();
    }

    fn cancel_press(&mut self) {
        self.press = None;
        self.dragging = false;
        self.drop = None;
        self.over_palette = false;
    }

    /// Something is held.
    pub fn busy(&self) -> bool {
        self.press.is_some()
    }

    pub fn shown_columns(&self) -> usize {
        self.layout.columns.len() + self.extra_columns
    }

    /// The edit to apply and the version it was made on, once.
    pub fn take_commit(&mut self) -> Option<(u32, Layout)> {
        let pending = self.pending.as_mut().filter(|p| !p.taken)?;
        pending.taken = true;
        Some((pending.base, pending.layout.clone()))
    }

    pub fn commit_result(&mut self, outcome: CommitOutcome) {
        self.status = Some(outcome);
        let Some(pending) = self.pending.take() else { return };
        if outcome != CommitOutcome::Applied {
            return;
        }
        self.layout = pending.layout;
        self.layout.version = pending.base + 1;
        (self.extra_columns, self.target) = (pending.extra, pending.target);
        self.reselect();
        self.relayout();
    }

    fn column_name(&self, t: &UiText, column: usize) -> String {
        fill(t.editor_column, &[&(column + 1).to_string()])
    }

    pub fn draw(&self, pen: &Pen, t: &'static UiText, preview: Option<(&WidgetContext, Option<&GridRenderer>)>) {
        match self.selected.and_then(|at| widget_at(&self.layout, at)) {
            Some(widget) => self.draw_settings(pen, t, widget),
            None => self.draw_palette(pen, t),
        }
        self.draw_columns(pen, t);
        self.draw_preview(pen, t, preview);
        // Last: the dragged row may go over the right card.
        self.draw_ghost(pen, t);
    }

    fn widget_title(&self, kind: W, lang: Lang) -> &'static str {
        comm_render::widgets::title(kind, text(lang))
    }

    fn chip_label(&self, kind: W, t: &'static UiText) -> &'static str {
        if kind == W::Network {
            t.palette_network
        } else {
            self.widget_title(kind, t.lang)
        }
    }
}
