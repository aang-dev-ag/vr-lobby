//! The Frame card: fps against the refresh rate, frame times, reprojection.

use comm_core::layout::Widget;
use comm_core::metric::id;
use comm_core::reason::Reason;
use comm_core::text::throttle_badge;

use super::{more_rows, GRAPH_CARD_H};
use crate::context::{Histories, WidgetContext};
use crate::draw::Pen;
use crate::graph::{big_value, level, level_low, num, Area, Level, IN_R, IN_X, TOP};
use crate::theme;

/// The two frame-time graphs side by side (Compact off).
const GAP: f64 = 12.0;
const TIMES_W: f64 = (IN_R - IN_X - GAP) / 2.0;
const LABEL_Y: f64 = GRAPH_CARD_H as f64 + 14.0;
const BED_Y: f64 = GRAPH_CARD_H as f64 + 22.0;
const TIMES_H: f64 = 60.0;
pub const FULL_H: i32 = (BED_Y + TIMES_H) as i32 + 10;

fn times_x(x: f64, k: usize) -> f64 {
    x + IN_X + k as f64 * (TIMES_W + GAP)
}

pub fn static_times_beds(pen: &Pen, x: f64, y: f64) {
    for k in 0..2 {
        pen.fill_rounded(times_x(x, k), y + BED_Y, TIMES_W, TIMES_H, 6.0, theme::BG);
    }
}

/// The colour level of a frame time against the display's budget.
fn ms_level(ctx: &WidgetContext, ms: f64) -> Level {
    let th = &ctx.thresholds;
    let hz = ctx.f(id::FRAME_DISPLAY_HZ);
    let target = if hz > 0.0 { 1000.0 / hz } else { f64::NAN };
    level(ms, target * th.frame_warn_ratio, target * th.frame_crit_ratio)
}

/// The number column of a Frame row, shared with Classic: fps big, then GPU / CPU ms and reprojection.
pub(super) fn fps_column(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext, dropped_label: &str) {
    let th = &ctx.thresholds;
    let t = ctx.texts();
    let (cx, top) = (x + IN_X, y + TOP);
    let hz = ctx.f(id::FRAME_DISPLAY_HZ);
    let fps = ctx.f(id::FRAME_APP_FPS);
    let fps_level =
        if hz > 0.0 { level_low(fps, hz * th.fps_warn_ratio, hz * th.fps_crit_ratio) } else { Level::Normal };
    pen.dot(cx + 4.0, top + 42.0, theme::ACCENT);
    let big = big_value(pen, cx + 14.0, top + 52.0, &num(fps, 0), "fps", fps_level.color());
    if hz > 0.0 {
        pen.text(cx + 14.0 + big + 6.0, top + 52.0, &format!("/ {}Hz", num(hz, 0)), 14.0, theme::TEXT_MUTED);
    }
    let gpu = ctx.f(id::FRAME_GPU_MS);
    let cpu = ctx.f(id::FRAME_CPU_MS);
    let mut lx = cx + 14.0;
    let muted = theme::TEXT_MUTED;
    lx += pen.text(lx, top + 72.0, &format!("GPU {}", num(gpu, 1)), 15.0, ms_level(ctx, gpu).color_or(muted));
    lx += pen.text(lx, top + 72.0, &format!("  CPU {}", num(cpu, 1)), 15.0, ms_level(ctx, cpu).color_or(muted));
    pen.text(lx, top + 72.0, " ms", 13.0, muted);
    let reproj = ctx.f(id::FRAME_REPROJECTED_PCT);
    let dropped = ctx.i(id::FRAME_DROPPED);
    let worse = level(reproj, th.reproj_warn_pct, th.reproj_crit_pct).max(if dropped > 0 {
        Level::Warn
    } else {
        Level::Normal
    });
    let line = format!("{}{}%  {dropped_label}{dropped}", t.reproj, num(reproj, 0));
    pen.text(cx + 14.0, top + 90.0, &line, 15.0, worse.color_or(muted));
}

/// The top of the fps graph: 25% above the refresh rate or the data.
pub(super) fn fps_scale(hz: f64, data_max: f64) -> (f64, f64) {
    let scale = if hz > 0.0 { hz } else { 90.0 };
    (scale, (scale.max(data_max) * 1.25 / 10.0).ceil() * 10.0)
}

pub(super) fn throttle(pen: &Pen, area: &Area, scale_hz: f64, ctx: &WidgetContext) {
    let throttled = ctx.i(id::FRAME_THROTTLED);
    if ctx.ok(id::FRAME_APP_FPS) && throttled > 0 {
        area.badge(pen, &throttle_badge(ctx.texts(), scale_hz, throttled), theme::WARN);
    }
}

pub fn draw(pen: &Pen, x: f64, y: f64, w: &Widget, ctx: &WidgetContext, h: &Histories) {
    let t = ctx.texts();
    let (cx, top) = (x + IN_X, y + TOP);
    let hz = ctx.f(id::FRAME_DISPLAY_HZ);
    if ctx.ok(id::FRAME_APP_FPS) {
        fps_column(pen, x, y, ctx, t.dropped);
    } else {
        big_value(pen, cx, top + 52.0, "--", "fps", theme::TEXT_MUTED);
        let note = match ctx.reason(id::FRAME_APP_FPS) {
            Reason::NoSteamVr => t.no_steam_vr.to_string(),
            Reason::NoFrames => t.waiting.to_string(),
            _ => ctx.na(id::FRAME_APP_FPS),
        };
        pen.text(cx, top + 72.0, &note, 15.0, theme::TEXT_MUTED);
    }
    let (scale_hz, max) = fps_scale(hz, h.a.max_value());
    let area = Area::in_card(x, y, 0.0, max, ctx);
    area.label(pen, &format!("{}fps", num(max, 0)));
    area.guide(pen, scale_hz, theme::TEXT_MUTED);
    area.series(pen, &h.a, theme::ACCENT);
    throttle(pen, &area, scale_hz, ctx);
    if !more_rows(w) {
        return;
    }

    // The worst frame per read, CPU and GPU on one scale. Dotted line: the budget.
    let target = if hz > 0.0 { 1000.0 / hz } else { f64::NAN };
    let budget = if target.is_nan() { 1000.0 / scale_hz } else { target };
    let data = h.c.max_value().max(h.d.max_value());
    let data = if data.is_nan() { 0.0 } else { data * 1.15 };
    let max = ((budget * 1.5).max(data) / 5.0).ceil() * 5.0;
    let columns = [
        ("CPU ", id::FRAME_CPU_MS, id::FRAME_CPU_MAX_MS, &h.c, theme::ACCENT),
        ("GPU ", id::FRAME_GPU_MS, id::FRAME_GPU_MAX_MS, &h.d, theme::GPU),
    ];
    for (k, (name, avg_id, worst_id, history, color)) in columns.into_iter().enumerate() {
        let area = Area::new((times_x(x, k), y + BED_Y, TIMES_W, TIMES_H), 0.0, max, ctx);
        let (avg, worst) = (ctx.f(avg_id), ctx.f(worst_id));
        let mut lx = area.x + 2.0;
        let ly = y + LABEL_Y;
        lx += pen.text(lx, ly, name, 14.0, theme::TEXT_MUTED);
        lx += pen.bold(lx, ly, &num(avg, 1), 14.0, ms_level(ctx, avg).color());
        lx += pen.text(lx, ly, t.ms_max_sep, 13.0, theme::TEXT_MUTED);
        pen.bold(lx, ly, &num(worst, 1), 14.0, ms_level(ctx, worst).color());
        area.label(pen, &format!("{} ms", num(max, 0)));
        area.guide(pen, target, theme::TEXT_MUTED);
        area.series(pen, history, color);
    }
}
