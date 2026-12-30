//! Classic: the 0.3.x fixed panel as one widget, with its own words.

use comm_core::metric::id;
use comm_core::reason::Reason;
use comm_core::text::Text;

use super::{battery, frame, general, static_card, static_graph_bed, static_title, temp, GRAPH_CARD_H};
use crate::context::{Histories, WidgetContext};
use crate::draw::Pen;
use crate::graph::{
    big_value, dbm_text, grouped, level, level_low, num, time_of, wifi_bars, wifi_icon, Area, CARD_W, IN_R, IN_X, TOP,
};
use crate::theme;

/// Three graph-row cards, then one card of text rows.
const ROW_STEP: f64 = 110.0;
const TEXT_Y: f64 = 3.0 * ROW_STEP;
const LINE_H: f64 = 26.0;
const LEFT_W: f64 = 188.0;
const TEXT_ROWS: i32 = 3;
const NO_CLOCK_H: i32 = (TEXT_Y + TEXT_ROWS as f64 * LINE_H) as i32 + 10;
/// The red frame round the whole card while anything is thermally limited.
const FRAME_OUT: f64 = 6.0;
pub const BLEED: i32 = 8;

pub fn height(ctx: Option<&WidgetContext>) -> i32 {
    if ctx.is_some_and(|c| c.clock_format == 0) {
        NO_CLOCK_H
    } else {
        NO_CLOCK_H + LINE_H as i32
    }
}

pub fn draw_static(pen: &Pen, x: f64, y: f64, h: i32, t: &Text) {
    for (k, heading) in [t.frame, t.power, t.temp].into_iter().enumerate() {
        let ry = y + k as f64 * ROW_STEP;
        static_card(pen, x, ry, GRAPH_CARD_H);
        static_graph_bed(pen, x, ry);
        static_title(pen, x, ry, heading);
    }
    static_card(pen, x, y + TEXT_Y, h - TEXT_Y as i32);
}

/// fps leads, GPU / CPU ms below; GPU load in the heading and filled behind the graph.
fn frame_row(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext, h: &Histories) {
    let th = &ctx.thresholds;
    let t = ctx.texts();
    let (cx, top) = (x + IN_X, y + TOP);
    let gpu = ctx.f(id::GPU_BUSY_PCT);
    let right = cx + LEFT_W - 4.0;
    let color = level(gpu, th.gpu_warn_pct, th.gpu_crit_pct).color();
    let width = pen.right_bold(right, top + 17.0, &format!("{}%", num(gpu, 0)), 17.0, color);
    pen.right(right - width - 4.0, top + 17.0, "GPU", 14.0, theme::GPU);
    let hz = ctx.f(id::FRAME_DISPLAY_HZ);
    if ctx.ok(id::FRAME_APP_FPS) {
        frame::fps_column(pen, x, y, ctx, t.c_dropped);
    } else {
        big_value(pen, cx, top + 52.0, "--", "fps", theme::TEXT_MUTED);
        let no_vr = ctx.reason(id::FRAME_APP_FPS) == Reason::NoSteamVr;
        pen.text(cx, top + 72.0, if no_vr { t.no_steam_vr } else { t.waiting }, 15.0, theme::TEXT_MUTED);
    }
    let (scale_hz, max) = frame::fps_scale(hz, h.a.max_value());
    let area = Area::in_card(x, y, 0.0, max, ctx);
    area.label(pen, &format!("{}fps", num(max, 0)));
    Area { min: 0.0, max: 100.0, ..area }.fill(pen, &h.b, theme::GPU, theme::GPU_FILL_ALPHA);
    area.guide(pen, scale_hz, theme::TEXT_MUTED);
    area.series(pen, &h.a, theme::ACCENT);
    frame::throttle(pen, &area, scale_hz, ctx);
}

fn power_row(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext, h: &Histories) {
    let th = &ctx.thresholds;
    let t = ctx.texts();
    let (cx, top) = (x + IN_X, y + TOP);
    let vph = ctx.f(id::POWER_VPH_W);
    pen.dot(cx + 4.0, top + 42.0, theme::ACCENT);
    let color = level(vph, th.power_warn_w, th.power_crit_w).color();
    big_value(pen, cx + 14.0, top + 52.0, &num(vph, 2), "W", color);
    let rails = format!("{}{}W", t.rails, num(ctx.f(id::POWER_RAILS_W), 1));
    pen.text(cx + 14.0, top + 72.0, &rails, 15.0, theme::TEXT_MUTED);
    let fan = format!("{}{}rpm", t.fan, grouped(ctx.f(id::FAN_RPM)));
    pen.text(cx + 14.0, top + 90.0, &fan, 15.0, theme::TEXT_MUTED);
    super::power::graph(pen, x, y, ctx, &h.c);
}

fn temp_row(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext, h: &Histories) {
    let t = ctx.texts();
    let (cx, top) = (x + IN_X, y + TOP);
    let muted = theme::TEXT_MUTED;
    let gpu_w = temp::heads(pen, x, y, ctx);
    let battery = format!("{}{}{}", t.c_batt_temp, num(ctx.f(id::TEMP_BATTERY_C), 0), t.celsius);
    pen.text(cx + 14.0 + gpu_w + 10.0, top + 72.0, &battery, 15.0, muted);
    let spots = format!(
        "{}{}  {}{}  {}{}{}",
        t.c_display,
        num(ctx.f(id::TEMP_DISPLAY_C), 0),
        t.c_exhaust,
        num(ctx.f(id::TEMP_EXHAUST_C), 0),
        t.c_heatsink,
        num(ctx.f(id::TEMP_HEATSINK_C), 0),
        t.celsius
    );
    pen.text(cx + 14.0, top + 90.0, &spots, 14.0, muted);
    temp::graph(pen, x, y, ctx, &h.d, &h.e);
}

/// CPU / GPU clocks, the link, battery + controllers + memory, and the clock unless it is off.
fn text_rows(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext) {
    let t = ctx.texts();
    let (left, right, top) = (x + IN_X, x + IN_R, y + TOP);
    let row = |k: i32| top + f64::from(k) * LINE_H + 19.0;
    let muted = theme::TEXT_MUTED;
    let text = theme::TEXT;

    let mut lx = left + pen.text(left, row(0), "CPU ", 16.0, muted);
    lx += pen.bold(lx, row(0), &format!("{}%", num(ctx.f(id::CPU_USAGE_PCT), 0)), 17.0, text);
    lx = super::cpu::max_core(pen, lx, row(0), ctx);
    let ghz = format!("{}GHz", num(ctx.f(id::CPU_FASTEST_CLOCK_MHZ) / 1000.0, 2));
    lx += pen.text(lx + 4.0, row(0), &ghz, 16.0, text) + 18.0;
    lx += pen.text(lx, row(0), "GPU ", 16.0, muted);
    pen.text(lx, row(0), &format!("{}MHz", num(ctx.f(id::GPU_CLOCK_MHZ), 0)), 16.0, text);

    link_row(pen, left, right, row(1), ctx);

    let th = &ctx.thresholds;
    lx = left + pen.text(left, row(2), t.c_battery, 16.0, muted);
    let pct = ctx.f(id::BATTERY_PCT);
    let color = level_low(pct, th.battery_warn_pct, th.battery_crit_pct).color();
    lx += pen.bold(lx, row(2), &format!("{}%", num(pct, 0)), 17.0, color) + 6.0;
    lx += pen.text(lx, row(2), battery::status_text(ctx), 15.0, muted) + 16.0;
    if !ctx.ok(id::CTRL_LEFT_PCT) && !ctx.ok(id::CTRL_RIGHT_PCT) {
        pen.text(lx, row(2), t.c_no_controllers, 15.0, muted);
    } else {
        lx += 10.0 + general::controller(pen, lx, row(2), t.left, id::CTRL_LEFT_PCT, id::CTRL_LEFT_CHARGING, ctx);
        general::controller(pen, lx, row(2), t.right, id::CTRL_RIGHT_PCT, id::CTRL_RIGHT_CHARGING, ctx);
    }
    let memory = format!("{}/{}GB", num(ctx.f(id::RAM_USED_GIB), 1), num(ctx.f(id::RAM_TOTAL_GIB), 0));
    let memory_w = pen.right(right, row(2), &memory, 15.0, text);
    pen.right(right - memory_w - 4.0, row(2), t.c_memory, 15.0, muted);

    if ctx.clock_format != 0 {
        let y4 = row(TEXT_ROWS);
        pen.text(left, y4, t.c_clock, 16.0, muted);
        let time = time_of(ctx.s(id::CLOCK), ctx.clock_format).unwrap_or_else(|| "--:--".into());
        pen.right_bold(right, y4, &time, 21.0, text);
    }
}

/// "Link" while the dongle has a peer, otherwise home Wi-Fi.
fn link_row(pen: &Pen, left: f64, right: f64, y: f64, ctx: &WidgetContext) {
    let th = &ctx.thresholds;
    let t = ctx.texts();
    let muted = theme::TEXT_MUTED;
    let online = ctx.i(id::NET_INTERFACE_UP) != 0 && ctx.i(id::NET_CONNECTED) != 0;
    let direct = online && ctx.i(id::NET_HOME_WIFI) == 0;
    let mut x = left + pen.text(left, y, if direct { t.c_direct } else { t.link_home }, 16.0, muted) + 4.0;
    if !online {
        x += wifi_icon(pen, x, y, 0, muted, true);
        pen.text(x + 6.0, y, t.not_connected, 16.0, muted);
        return;
    }
    let dbm = ctx.f(id::NET_SIGNAL_DBM);
    let level = level_low(dbm, th.wifi_warn_dbm, th.wifi_crit_dbm);
    x += wifi_icon(pen, x, y, wifi_bars(dbm, th), level.color(), false) + 8.0;
    let down = ctx.f(id::NET_RX_MBPS);
    x += pen.text(x, y, "↓", 15.0, muted);
    x += pen.bold(x, y, &num(down, usize::from(down < 100.0)), 17.0, theme::TEXT);
    let up = format!(" ↑{} Mbps", num(ctx.f(id::NET_TX_MBPS), 1));
    x += pen.text(x, y, &up, 14.0, muted) + 12.0;
    let rate = format!("{}{}/{}", t.c_rate, num(ctx.f(id::NET_TX_LINK_MBPS), 0), num(ctx.f(id::NET_RX_LINK_MBPS), 0));
    pen.text(x, y, &rate, 14.0, muted);
    pen.right(right, y, &format!("{}dBm", dbm_text(dbm)), 13.0, level.color_or(muted));
}

pub fn draw(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext, h: &Histories) {
    if ctx.i(id::THROTTLE_CPU) != 0 || ctx.i(id::THROTTLE_GPU) != 0 {
        pen.save();
        pen.color(theme::DANGER);
        pen.cr.set_line_width(4.0);
        let tall = f64::from(height(Some(ctx))) + 2.0 * FRAME_OUT;
        pen.rounded_rect(x - FRAME_OUT, y - FRAME_OUT, CARD_W + 2.0 * FRAME_OUT, tall, 15.0);
        pen.stroke();
        pen.restore();
    }
    frame_row(pen, x, y, ctx, h);
    power_row(pen, x, y + ROW_STEP, ctx, h);
    temp_row(pen, x, y + 2.0 * ROW_STEP, ctx, h);
    text_rows(pen, x, y + TEXT_Y, ctx);
}
