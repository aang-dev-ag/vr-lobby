//! Moving, adding and removing widgets. Every edit keeps the layout's limits, drops empty columns and leaves the
//! version alone (the layout authority sets it).

use crate::layout::{widget_key, Layout, Widget, MAX_COLUMNS, MAX_WIDGETS_PER_COLUMN};
use crate::metric::WidgetType as W;

/// Where one widget is: column, then position from the top.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WidgetRef {
    pub column: usize,
    pub index: usize,
}

/// Whether a layout may hold the type more than once. None may: each shows one thing.
pub fn is_repeatable(_kind: W) -> bool {
    false
}

pub fn count(layout: &Layout, kind: W) -> usize {
    layout.widgets().filter(|w| w.kind == kind).count()
}

pub fn widget_at(layout: &Layout, at: WidgetRef) -> Option<&Widget> {
    layout.columns.get(at.column)?.get(at.index)
}

/// Whether the palette may add this type.
pub fn can_add(layout: &Layout, kind: W) -> bool {
    let room = layout.columns.len() < MAX_COLUMNS || layout.columns.iter().any(|c| c.len() < MAX_WIDGETS_PER_COLUMN);
    widget_key(kind).is_some() && (is_repeatable(kind) || count(layout, kind) == 0) && room
}

fn prune(layout: &mut Layout) {
    layout.columns.retain(|c| !c.is_empty());
}

/// Inserts at `index` (clamped) of `column`; `column == columns.len()` makes a new one on the right.
pub fn insert(layout: &mut Layout, widget: Widget, column: usize, index: usize) -> bool {
    if widget.kind == W::None || (!is_repeatable(widget.kind) && count(layout, widget.kind) > 0) {
        return false;
    }
    let columns = layout.columns.len();
    if column > columns || (column == columns && columns >= MAX_COLUMNS) {
        return false;
    }
    if column == columns {
        layout.columns.push(Vec::new());
    } else if layout.columns[column].len() >= MAX_WIDGETS_PER_COLUMN {
        return false;
    }
    let target = &mut layout.columns[column];
    target.insert(index.min(target.len()), widget);
    prune(layout);
    true
}

/// `index` counts positions as the column looks before the move (the drop marker's slot), so dropping a widget on its
/// own slot or just below itself changes nothing. Returns true when the layout changed.
pub fn move_widget(layout: &mut Layout, from: WidgetRef, column: usize, index: usize) -> bool {
    let Some(&widget) = widget_at(layout, from) else {
        return false;
    };
    let columns = layout.columns.len();
    if column > columns {
        return false;
    }
    if column == from.column {
        let list = &mut layout.columns[column];
        let mut at = index.min(list.len());
        if at == from.index || at == from.index + 1 {
            return false;
        }
        if at > from.index {
            at -= 1;
        }
        list.remove(from.index);
        list.insert(at, widget);
        return true;
    }
    if column == columns {
        // Alone in the last column: a new column would only move the same one.
        let alone = layout.columns[from.column].len() == 1 && from.column + 1 == columns;
        if alone || columns >= MAX_COLUMNS {
            return false;
        }
    } else if layout.columns[column].len() >= MAX_WIDGETS_PER_COLUMN {
        return false;
    }
    layout.columns[from.column].remove(from.index);
    if column == columns {
        layout.columns.push(Vec::new());
    }
    let target = &mut layout.columns[column];
    target.insert(index.min(target.len()), widget);
    prune(layout);
    true
}

pub fn remove(layout: &mut Layout, at: WidgetRef) -> bool {
    if widget_at(layout, at).is_none() {
        return false;
    }
    layout.columns[at.column].remove(at.index);
    prune(layout);
    true
}

/// The column a palette tap appends to: the lowest with room (leftmost on a tie), else a new one. `columns.len()` means
/// a new column; `None` means nothing has room.
pub fn shortest_column(layout: &Layout, height: impl Fn(&Widget) -> i64) -> Option<usize> {
    layout
        .columns
        .iter()
        .enumerate()
        .filter(|(_, c)| c.len() < MAX_WIDGETS_PER_COLUMN)
        .min_by_key(|(_, c)| c.iter().map(&height).sum::<i64>())
        .map(|(i, _)| i)
        .or_else(|| (layout.columns.len() < MAX_COLUMNS).then_some(layout.columns.len()))
}

/// The drop marker's slot in one column: the number of cards whose vertical centre is above the pointer.
pub fn drop_slot(centers: &[f64], y: f64) -> usize {
    centers.iter().filter(|&&c| y > c).count()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::card_layout;

    fn kinds(layout: &Layout) -> Vec<Vec<W>> {
        layout.columns.iter().map(|c| c.iter().map(|w| w.kind).collect()).collect()
    }

    #[test]
    fn dropping_a_widget_where_it_already_is_changes_nothing() {
        let mut layout = card_layout();
        let from = WidgetRef { column: 0, index: 1 };
        assert!(!move_widget(&mut layout, from, 0, 1));
        assert!(!move_widget(&mut layout, from, 0, 2));
        assert!(move_widget(&mut layout, from, 0, 4));
        assert_eq!(kinds(&layout)[0], [W::Frame, W::Temp, W::Cpu, W::Power]);
    }

    #[test]
    fn an_emptied_column_is_dropped() {
        let mut layout = Layout { version: 1, columns: vec![vec![Widget::new(W::Frame)], vec![Widget::new(W::Cpu)]] };
        assert!(move_widget(&mut layout, WidgetRef { column: 0, index: 0 }, 1, 0));
        assert_eq!(kinds(&layout), [vec![W::Frame, W::Cpu]]);
        assert!(!can_add(&layout, W::Cpu));
        assert!(remove(&mut layout, WidgetRef { column: 0, index: 0 }));
        assert!(insert(&mut layout, Widget::new(W::Lobby), 1, 9));
        assert_eq!(kinds(&layout), [vec![W::Cpu], vec![W::Lobby]]);
        assert_eq!(shortest_column(&layout, |_| 1), Some(0));
        assert_eq!(drop_slot(&[10.0, 30.0], 20.0), 1);
    }
}
