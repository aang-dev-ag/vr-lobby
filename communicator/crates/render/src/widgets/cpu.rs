//! The CPU card (usage, cores, clusters) and the GPU & RAM card.

use comm_core::layout::Widget;
use comm_core::metric::id;
use comm_core::reason::Reason;
use comm_core::text::ENGLISH;

use super::more_rows;
use crate::context::{Histories, WidgetContext};
use crate::draw::Pen;
use crate::graph::{big_value, level, num, Area, IN_R, IN_X, LINE_H, TOP};
use crate::theme;

pub const COMPACT_H: i32 = TOP as i32 + 58;
const BAR_TOP: f64 = 58.0;
const BAR_H: f64 = 56.0;
const CLUSTER_TOP: f64 = BAR_TOP + BAR_H + 38.0;
const FULL_MIN_H: i32 = (BAR_TOP + BAR_H) as i32 + 30;

/// A cluster this SoC does not have reads as a missing sensor.
fn has_cluster(ctx: &WidgetContext, k: u16) -> bool {
    let id = id::CPU_CLUSTER0_MHZ + k;
    ctx.ok(id) || ctx.reason(id) != Reason::SensorMissing
}

/// With Compact off: the core bars, then one row per two clusters. No values yet: the Frame's three clusters.
pub fn full_height(ctx: Option<&WidgetContext>) -> i32 {
    let clusters = ctx.map_or(3, |ctx| {
        (0..id::CPU_CLUSTER_SLOTS).rev().find(|&k| has_cluster(ctx, k)).map_or(0, |k| i32::from(k) + 1)
    });
    if clusters == 0 {
        return FULL_MIN_H;
    }
    (CLUSTER_TOP + f64::from((clusters - 1) / 2) * LINE_H) as i32 + 14
}

/// One bar per core, then each cluster's current / maximum clock ("capped" under a cap).
fn draw_cores(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext) {
    let th = &ctx.thresholds;
    let t = &ENGLISH;
    let cx = x + IN_X;
    let bar_top = y + BAR_TOP;
    let gap = 10.0;
    let bar_w = (IN_R - IN_X - gap * f64::from(id::CPU_CORE_SLOTS - 1)) / f64::from(id::CPU_CORE_SLOTS);
    for c in 0..id::CPU_CORE_SLOTS {
        let core = id::CPU_CORE0_PCT + c;
        if !ctx.ok(core) && ctx.reason(core) == Reason::SensorMissing {
            continue;
        }
        let bx = cx + f64::from(c) * (bar_w + gap);
        pen.fill_rounded(bx, bar_top, bar_w, BAR_H, 4.0, theme::BG);
        let pct = ctx.f(core);
        if !pct.is_nan() {
            let fill = pct.clamp(0.0, 100.0) / 100.0 * BAR_H;
            let color = level(pct, th.cpu_warn_pct, th.cpu_crit_pct).color_or(theme::ACCENT);
            pen.fill_rounded(bx, bar_top + BAR_H - fill, bar_w, fill, (fill / 2.0).min(4.0), color);
        }
        pen.centered(bx + bar_w / 2.0, bar_top + BAR_H + 16.0, &num(pct, 0), 13.0, theme::TEXT_MUTED, false);
    }
    let half = (IN_R - IN_X) / 2.0;
    for k in (0..id::CPU_CLUSTER_SLOTS).filter(|&k| has_cluster(ctx, k)) {
        let rx = cx + f64::from(k % 2) * half;
        let ry = y + CLUSTER_TOP + f64::from(k / 2) * LINE_H;
        let current = ctx.f(id::CPU_CLUSTER0_MHZ + k);
        let max = ctx.f(id::CPU_CLUSTER0_MAX_MHZ + k);
        let hw_max = ctx.f(id::CPU_CLUSTER0_HW_MAX_MHZ + k);
        let mut lx = rx + pen.text(rx, ry, &format!("C{k} "), 14.0, theme::TEXT_MUTED);
        lx += pen.bold(lx, ry, &num(current / 1000.0, 2), 15.0, theme::TEXT);
        lx += pen.text(lx, ry, &format!("/{}GHz", num(max / 1000.0, 2)), 14.0, theme::TEXT_MUTED);
        if max < hw_max - 1.0 {
            let capped = format!("{}{}", t.capped, num(hw_max / 1000.0, 2));
            pen.bold(lx + 6.0, ry, &capped, 12.0, theme::WARN);
        }
    }
}

/// "(max core 43%)", shared with Classic. Returns where it ends.
pub(super) fn max_core(pen: &Pen, mut x: f64, y: f64, ctx: &WidgetContext) -> f64 {
    let th = &ctx.thresholds;
    let t = &ENGLISH;
    let max = ctx.f(id::CPU_MAX_CORE_PCT);
    x += pen.text(x, y, t.max_core_open, 15.0, theme::TEXT_MUTED);
    x += pen.text(x, y, &format!("{}%", num(max, 0)), 15.0, level(max, th.cpu_warn_pct, th.cpu_crit_pct).color());
    x + pen.text(x, y, t.max_core_close, 15.0, theme::TEXT_MUTED)
}

pub fn draw_cpu(pen: &Pen, x: f64, y: f64, w: &Widget, ctx: &WidgetContext) {
    if more_rows(w) {
        draw_cores(pen, x, y, ctx);
    }
    // "5%  (max core 43%)  3.05GHz": usage, the busiest core, the fastest cluster.
    let mut lx = x + IN_X + 8.0;
    let ly = y + TOP + 46.0;
    lx += if ctx.ok(id::CPU_USAGE_PCT) {
        pen.bold(lx, ly, &format!("{}%", num(ctx.f(id::CPU_USAGE_PCT), 0)), 17.0, theme::TEXT)
    } else {
        pen.text(lx, ly, &ctx.na(id::CPU_USAGE_PCT), 15.0, theme::TEXT_MUTED)
    };
    lx = max_core(pen, lx, ly, ctx);
    let ghz = format!("{}GHz", num(ctx.f(id::CPU_FASTEST_CLOCK_MHZ) / 1000.0, 2));
    pen.text(lx + 4.0, ly, &ghz, 16.0, theme::TEXT);
}

pub fn draw_gpu_ram(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext, h: &Histories) {
    let th = &ctx.thresholds;
    let t = &ENGLISH;
    let (cx, top) = (x + IN_X, y + TOP);
    let busy = ctx.f(id::GPU_BUSY_PCT);
    let muted = theme::TEXT_MUTED;
    pen.dot(cx + 4.0, top + 42.0, theme::GPU);
    if ctx.ok(id::GPU_BUSY_PCT) {
        let color = level(busy, th.gpu_warn_pct, th.gpu_crit_pct).color();
        let w = big_value(pen, cx + 14.0, top + 52.0, &num(busy, 0), "%", color);
        pen.text(cx + 14.0 + w + 6.0, top + 52.0, t.gpu_load, 13.0, muted);
    } else {
        big_value(pen, cx + 14.0, top + 52.0, "--", "%", muted);
        pen.text(cx + 74.0, top + 52.0, &ctx.na(id::GPU_BUSY_PCT), 12.0, muted);
    }
    let clocks =
        format!("{}{} / {} MHz", t.clock, num(ctx.f(id::GPU_CLOCK_MHZ), 0), num(ctx.f(id::GPU_MAX_CLOCK_MHZ), 0));
    pen.text(cx + 14.0, top + 72.0, &clocks, 15.0, muted);
    let mut lx = cx + 14.0 + pen.text(cx + 14.0, top + 90.0, t.ram, 15.0, muted);
    lx += pen.bold(lx, top + 90.0, &num(ctx.f(id::RAM_USED_GIB), 1), 15.0, theme::TEXT);
    pen.text(lx, top + 90.0, &format!(" / {} GiB", num(ctx.f(id::RAM_TOTAL_GIB), 1)), 15.0, muted);
    let area = Area::in_card(x, y, 0.0, 100.0, ctx);
    area.label(pen, "100%");
    area.fill(pen, &h.a, theme::GPU, theme::GPU_FILL_ALPHA);
    area.guide(pen, th.gpu_warn_pct, theme::WARN);
    area.series(pen, &h.a, theme::GPU);
}
