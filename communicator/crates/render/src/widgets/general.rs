//! The General card: controllers and the clock; with Compact off uptime, the app and what the panel costs.

use comm_core::layout::Widget;
use comm_core::metric::id;
use comm_core::text::log_note;

use super::more_rows;
use crate::context::WidgetContext;
use crate::draw::Pen;
use crate::graph::{approx, bolt, duration, level_low, num, IN_R, IN_X, LINE_H, TOP};
use crate::theme;

pub fn height(more: bool, ctx: Option<&WidgetContext>) -> i32 {
    let mut rows = if ctx.is_some_and(|c| c.clock_format == 0) { 1 } else { 2 };
    if more {
        rows += 3; // uptime, app, the panel's cost
                   // The last power-off and a kept crash log, each when known.
        rows += ctx.map_or(0, |c| i32::from(c.ok(id::LAST_POWER_OFF)) + i32::from(c.ok(id::CRASH_LOG_NOTE)));
    }
    TOP as i32 + 20 + rows * LINE_H as i32 + 12
}

/// "L 80%" and the charging bolt, shared with Classic. Returns the width.
pub(super) fn controller(
    pen: &Pen,
    mut x: f64,
    y: f64,
    label: &str,
    percent: u16,
    charging: u16,
    ctx: &WidgetContext,
) -> f64 {
    let start = x;
    x += pen.text(x, y, label, 15.0, theme::TEXT_MUTED);
    if !ctx.ok(percent) {
        return x - start + pen.text(x, y, "--", 15.0, theme::TEXT_MUTED);
    }
    let pct = ctx.f(percent);
    let th = &ctx.thresholds;
    let color = level_low(pct, th.controller_warn_pct, th.controller_crit_pct).color();
    x += pen.bold(x, y, &format!("{}%", num(pct, 0)), 16.0, color);
    if ctx.i(charging) != 0 {
        x += 2.0 + bolt(pen, x + 2.0, y, theme::WARN);
    }
    x - start
}

/// The date and time of the clock's "YYYY-MM-DD HH:MM:SS".
fn date_time(stamp: &str, format: u32) -> String {
    match (stamp.get(..10), crate::graph::time_of(stamp, format)) {
        (Some(date), Some(time)) => format!("{date}  {time}"),
        _ if stamp.is_empty() => "--".into(),
        _ => stamp.into(),
    }
}

pub fn draw(pen: &Pen, x: f64, y: f64, w: &Widget, ctx: &WidgetContext) {
    let t = ctx.texts();
    let (cx, right, top) = (x + IN_X + 8.0, x + IN_R, y + TOP);
    let value_x = cx + 110.0;
    let muted = theme::TEXT_MUTED;
    let text = theme::TEXT;
    let mut ry = top + 20.0 + LINE_H;
    pen.text(cx, ry, t.controllers, 15.0, muted);
    let lx = value_x + 16.0 + controller(pen, value_x, ry, t.left, id::CTRL_LEFT_PCT, id::CTRL_LEFT_CHARGING, ctx);
    controller(pen, lx, ry, t.right, id::CTRL_RIGHT_PCT, id::CTRL_RIGHT_CHARGING, ctx);
    let label = |ry: &mut f64, name: &str| {
        *ry += LINE_H;
        pen.text(cx, *ry, name, 15.0, muted);
    };
    if ctx.clock_format != 0 {
        label(&mut ry, t.time);
        pen.bold(value_x, ry, &date_time(ctx.s(id::CLOCK), ctx.clock_format), 16.0, text);
    }
    if !more_rows(w) {
        return;
    }
    label(&mut ry, t.uptime);
    let uptime = if ctx.ok(id::UPTIME_S) { duration(ctx.i(id::UPTIME_S) as f64) } else { ctx.na(id::UPTIME_S) };
    pen.text(value_x, ry, &uptime, 15.0, text);
    label(&mut ry, t.app);
    let app = match ctx.s(id::SCENE_APP_NAME) {
        "" if ctx.ok(id::SCENE_PID) => t.no_app.to_string(),
        "" => ctx.na(id::SCENE_APP_NAME),
        name => name.to_string(),
    };
    pen.text(value_x, ry, &pen.ellipsize(&app, 15.0, right - value_x, false), 15.0, text);
    label(&mut ry, t.hud_cost);
    // The panel's own power is an estimate (its CPU share of the CPU rails), so it has a "≈".
    let cost = format!("{}% CPU  ·  {} MiB  ·  ", num(ctx.f(id::SELF_CPU_PCT), 1), num(ctx.f(id::SELF_RSS_MIB), 0));
    let mut hx = value_x + pen.text(value_x, ry, &cost, 15.0, text);
    hx += approx(pen, hx, ry, 15.0, text);
    pen.text(hx, ry, &format!("{} W", num(ctx.f(id::SELF_POWER_W), 2)), 15.0, text);
    if ctx.ok(id::LAST_POWER_OFF) {
        label(&mut ry, t.power_off);
        let note = log_note(t, ctx.s(id::LAST_POWER_OFF));
        pen.text(value_x, ry, &pen.ellipsize(&note, 15.0, right - value_x, false), 15.0, text);
    }
    if ctx.ok(id::CRASH_LOG_NOTE) {
        label(&mut ry, t.crash_log);
        let note = log_note(t, ctx.s(id::CRASH_LOG_NOTE));
        pen.bold(value_x, ry, &pen.ellipsize(&note, 15.0, right - value_x, false), 15.0, theme::WARN);
    }
}
