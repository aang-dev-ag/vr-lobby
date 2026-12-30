//! The Power card: the main rail's watts and, with Compact off, the rails under it.

use comm_core::layout::Widget;
use comm_core::metric::id;
use comm_core::reason::Reason;
use comm_core::text::ENGLISH;

use super::{more_rows, GRAPH_CARD_H};
use crate::context::{Histories, WidgetContext};
use crate::draw::Pen;
use crate::graph::{big_value, level, num, Area, IN_R, IN_X, ROW_H, TOP};
use crate::theme::{self, Color};

const TREE_ROWS: i32 = 13;
pub const FULL_H: i32 = GRAPH_CARD_H + ROW_H as i32 * (TREE_ROWS + 1) + 10;

/// (group, name, watts id); a row without a group is indented under the one before.
const RAILS: [(Option<&str>, &str, u16); 10] = [
    (None, "apc0", id::POWER_APC0_W),
    (None, "apc1", id::POWER_APC1_W),
    (None, "apc2", id::POWER_APC2_W),
    (Some("GPU"), "gfx", id::POWER_GFX_W),
    (Some("NPU"), "nsp1", id::POWER_NSP1_W),
    (Some("NPU"), "nsp2", id::POWER_NSP2_W),
    (Some(""), "s1c", id::POWER_S1C_W),
    (Some(""), "s3c", id::POWER_S3C_W),
    (Some(""), "s6c", id::POWER_S6C_W),
    (Some(""), "bob", id::POWER_BOB_W),
];

struct Tree<'a, 'p> {
    pen: &'a Pen<'p>,
    x: f64,
    y: f64,
    vph: f64,
}

impl Tree<'_, '_> {
    fn row(&mut self, label: &str, indent: bool, watts: f64, volts: &str, c: Color) {
        let pen = self.pen;
        self.y += ROW_H;
        let (at, color) = if indent { (22.0, theme::TEXT_MUTED) } else { (8.0, theme::TEXT) };
        pen.text(self.x + IN_X + at, self.y, label, 14.0, color);
        // A bar for its share of the main rail.
        if !watts.is_nan() && self.vph > 0.0 {
            pen.color_a(theme::ACCENT, theme::ACCENT_TINT_ALPHA * 1.5);
            let width = (watts / self.vph).clamp(0.0, 1.0) * 120.0;
            pen.rounded_rect(self.x + 200.0, self.y - 10.0, width, 8.0, 3.0);
            pen.fill();
        }
        pen.right(self.x + 400.0, self.y, &num(watts, 2), 14.0, c);
        pen.right(self.x + IN_R, self.y, volts, 14.0, theme::TEXT_MUTED);
    }
}

fn draw_tree(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext) {
    let t = &ENGLISH;
    let vph = ctx.f(id::POWER_VPH_W);
    let mut tree = Tree { pen, x, y: y + TOP + 100.0, vph };
    pen.right(x + 400.0, tree.y + 2.0, "W", 12.0, theme::TEXT_MUTED);
    pen.right(x + IN_R, tree.y + 2.0, "V", 12.0, theme::TEXT_MUTED);
    tree.row("vph", false, vph, &num(ctx.f(id::POWER_VPH_V), 2), theme::TEXT);
    // The CPU's sum: NaN if any of its rails is not there.
    let cpu = ctx.f(id::POWER_APC0_W) + ctx.f(id::POWER_APC1_W) + ctx.f(id::POWER_APC2_W);
    tree.row("CPU apc0-2", false, cpu, "", theme::TEXT);
    for (group, name, watts) in RAILS {
        let volts_id = watts + id::POWER_RAIL_VOLTS_OFFSET;
        // gfx's voltage sense reads a few mV under load: not a reading, so a dash.
        let volts = if !ctx.ok(volts_id) && ctx.reason(volts_id) == Reason::InvalidReading {
            "—".into()
        } else {
            num(ctx.f(volts_id), 2)
        };
        let label = match group {
            Some(group) if !group.is_empty() => format!("{group} {name}"),
            _ => name.to_string(),
        };
        tree.row(&label, group.is_none(), ctx.f(watts), &volts, theme::TEXT);
    }
    // The chips sample at slightly different times: never show a negative.
    let unmeasured = ctx.f(id::POWER_UNMEASURED_W);
    let shown = if unmeasured.is_nan() { unmeasured } else { unmeasured.max(0.0) };
    tree.row(t.unmeasured, false, shown, "", theme::TEXT_MUTED);
}

/// The watt graph with its warn and crit guides, shared with Classic.
pub(super) fn graph(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext, history: &comm_core::series::History) {
    let th = &ctx.thresholds;
    let data = history.max_value();
    let max = if data.is_nan() { 5.0 } else { (data * 1.2).ceil().max(2.0) };
    let area = Area::in_card(x, y, 0.0, max, ctx);
    area.label(pen, &format!("{}W", num(max, 0)));
    area.guide(pen, th.power_warn_w, theme::WARN);
    area.guide(pen, th.power_crit_w, theme::DANGER);
    area.series(pen, history, theme::ACCENT);
}

pub fn draw(pen: &Pen, x: f64, y: f64, w: &Widget, ctx: &WidgetContext, h: &Histories) {
    if more_rows(w) {
        draw_tree(pen, x, y, ctx);
    }
    let th = &ctx.thresholds;
    let t = &ENGLISH;
    let (cx, top) = (x + IN_X, y + TOP);
    let vph = ctx.f(id::POWER_VPH_W);
    pen.dot(cx + 4.0, top + 42.0, theme::ACCENT);
    if ctx.ok(id::POWER_VPH_W) {
        let color = level(vph, th.power_warn_w, th.power_crit_w).color();
        big_value(pen, cx + 14.0, top + 52.0, &num(vph, 2), "W", color);
    } else {
        big_value(pen, cx + 14.0, top + 52.0, "--", "W", theme::TEXT_MUTED);
        pen.text(cx + 14.0, top + 90.0, &ctx.na(id::POWER_VPH_W), 14.0, theme::TEXT_MUTED);
    }
    let rails = format!("{}{} W", t.rails, num(ctx.f(id::POWER_RAILS_W), 2));
    pen.text(cx + 14.0, top + 72.0, &rails, 15.0, theme::TEXT_MUTED);
    graph(pen, x, y, ctx, &h.a);
}
