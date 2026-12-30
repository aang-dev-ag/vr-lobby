//! The CPU items and RAM items cards: the busiest and largest processes.

use comm_core::layout::Widget;
use comm_core::metric::{id, WidgetType as W};
use comm_core::reason::Reason;
use comm_core::text::ENGLISH;

use crate::context::WidgetContext;
use crate::draw::Pen;
use crate::graph::{num, IN_R, IN_X, ROW_H, TOP};
use crate::theme;

const LIST_TOP: f64 = 26.0;

pub fn height(w: &Widget) -> i32 {
    (TOP + LIST_TOP + ROW_H * f64::from(w.max_items)) as i32 + 10
}

pub fn draw(pen: &Pen, x: f64, y: f64, w: &Widget, ctx: &WidgetContext) {
    let t = &ENGLISH;
    let cpu = w.kind == W::CpuItems;
    let (cx, right, top) = (x + IN_X, x + IN_R, y + TOP);
    let muted = theme::TEXT_MUTED;
    pen.right(right, top + 17.0, if cpu { t.pct_of_core } else { t.rss }, 13.0, muted);
    let rows_id = if cpu { id::CPU_ITEMS_ROWS } else { id::RAM_ITEMS_ROWS };
    let Some(lists) = ctx.processes.filter(|_| ctx.ok(rows_id)) else {
        let first = ctx.reason(rows_id) == Reason::NotSampledYet;
        let note = if first { t.waiting.to_string() } else { ctx.na(rows_id) };
        pen.text(cx + 8.0, top + LIST_TOP + ROW_H, &note, 14.0, muted);
        return;
    };
    let rows = if cpu { &lists.by_cpu } else { &lists.by_ram };
    // A bad hide_rules.json takes the last row: the rules in use are the last that loaded.
    let hint = w.hide_system && lists.hide_rules_error;
    if hint {
        let ry = top + LIST_TOP + ROW_H * f64::from(w.max_items.max(1));
        let note = pen.ellipsize(t.hide_rules_error, 13.0, right - (cx + 8.0), false);
        pen.text(cx + 8.0, ry, &note, 13.0, muted);
    }
    let shown = w.max_items.saturating_sub(u32::from(hint)) as usize;
    for (k, item) in rows.iter().take(shown).enumerate() {
        let ry = top + LIST_TOP + ROW_H * (k + 1) as f64;
        let value =
            if cpu { format!("{}%", num(item.cpu_core_pct, 1)) } else { format!("{} MiB", num(item.rss_mib, 0)) };
        let value_w = pen.right(right, ry, &value, 14.0, theme::TEXT);
        let mut name = item.name.clone();
        if item.count > 1 {
            name.push_str(&format!(" ×{}", item.count));
        }
        let name = pen.ellipsize(&name, 14.0, right - value_w - 12.0 - (cx + 8.0), false);
        pen.text(cx + 8.0, ry, &name, 14.0, if k == 0 { theme::TEXT } else { muted });
    }
}
