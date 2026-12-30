use comm_core::layout::{card_layout, Layout, Widget};
use comm_core::metric::WidgetType as W;

use super::*;

fn editor(layout: &Layout) -> LayoutEditor {
    let mut editor = crate::pages::layout::editor();
    editor.sync(layout);
    editor
}

fn centre(r: Rect) -> (f64, f64) {
    (r.centre_x(), r.y + r.h / 2.0)
}

fn chip(editor: &LayoutEditor, kind: W) -> (f64, f64) {
    centre(editor.chips.iter().find(|(k, _)| *k == kind).map(|&(_, r)| r).unwrap())
}

fn row(editor: &LayoutEditor, column: usize, index: usize) -> (f64, f64) {
    let r = editor.cards[..].iter().find(|(a, _)| (a.column, a.index) == (column, index)).unwrap().1;
    (r.x + 30.0, r.y + r.h / 2.0)
}

fn drag(editor: &mut LayoutEditor, from: (f64, f64), to: (f64, f64)) {
    editor.pointer_down(from.0, from.1);
    editor.pointer_move(to.0, to.1);
    editor.pointer_up(to.0, to.1);
}

fn kinds(layout: &Layout) -> Vec<Vec<W>> {
    layout.columns.iter().map(|c| c.iter().map(|w| w.kind).collect()).collect()
}

fn two_columns() -> Layout {
    Layout { version: 3, columns: vec![vec![Widget::new(W::Frame), Widget::new(W::Cpu)], vec![Widget::new(W::Temp)]] }
}

#[test]
fn a_tapped_chip_goes_to_the_bottom_of_the_target_column() {
    let mut editor = editor(&two_columns());
    let at = chip(&editor, W::Lobby);
    editor.pointer_down(at.0, at.1);
    editor.pointer_up(at.0, at.1);
    let (base, layout) = editor.take_commit().unwrap();
    assert_eq!(base, 3);
    assert_eq!(kinds(&layout), [vec![W::Frame, W::Cpu, W::Lobby], vec![W::Temp]]);
    assert!(editor.take_commit().is_none());
    editor.commit_result(CommitOutcome::Applied);
    assert_eq!(editor.cards.len(), 4);
}

#[test]
fn a_dragged_row_moves_and_one_dropped_on_the_right_card_goes() {
    let mut editor = editor(&two_columns());
    let below_temp = {
        let (x, y) = row(&editor, 1, 0);
        (x, y + 60.0)
    };
    let from = row(&editor, 0, 1);
    drag(&mut editor, from, below_temp);
    let (_, layout) = editor.take_commit().unwrap();
    assert_eq!(kinds(&layout), [vec![W::Frame], vec![W::Temp, W::Cpu]]);
    editor.commit_result(CommitOutcome::Applied);
    let palette = centre(editor.palette_card);
    let from = row(&editor, 0, 0);
    drag(&mut editor, from, palette);
    let (_, layout) = editor.take_commit().unwrap();
    assert_eq!(kinds(&layout), [vec![W::Temp, W::Cpu]]);
}

#[test]
fn an_empty_column_exists_only_here_until_filled() {
    let mut editor = editor(&two_columns());
    let add = centre(editor.add_column);
    editor.pointer_down(add.0, add.1);
    editor.pointer_up(add.0, add.1);
    assert_eq!((editor.shown_columns(), editor.target), (3, 2));
    assert!(editor.take_commit().is_none());
    let at = chip(&editor, W::Power);
    editor.pointer_down(at.0, at.1);
    editor.pointer_up(at.0, at.1);
    let (_, layout) = editor.take_commit().unwrap();
    assert_eq!(layout.columns.len(), 3);
    editor.commit_result(CommitOutcome::Applied);
    assert_eq!(editor.shown_columns(), 3);
}

#[test]
fn a_tap_on_a_name_opens_its_settings_and_a_layout_from_elsewhere_drops_the_drag() {
    let mut editor = editor(&card_layout());
    let at = row(&editor, 0, 0);
    editor.pointer_down(at.0, at.1);
    editor.pointer_up(at.0, at.1);
    assert!(editor.chips.is_empty());
    let off = editor.settings.iter().find(|(s, _)| *s == Setting::Compact(false)).unwrap().1;
    let off = centre(off);
    editor.pointer_down(off.0, off.1);
    editor.pointer_up(off.0, off.1);
    let (_, layout) = editor.take_commit().unwrap();
    assert!(!layout.columns[0][0].compact);
    editor.commit_result(CommitOutcome::Stale);
    assert!(editor.cards.len() == 9);

    let at = row(&editor, 0, 1);
    editor.pointer_down(at.0, at.1);
    let mut other = two_columns();
    other.version = 9;
    editor.sync(&other);
    assert!(!editor.busy());
}
