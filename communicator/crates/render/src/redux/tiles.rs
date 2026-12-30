//! The Wi-Fi and Power & batteries cards: three tiles each, on one grid so their edges line up.

use comm_core::metric::{battery_status, id};
use comm_core::printf::{printf, Arg};
use comm_core::series::History;
use comm_core::text::ENGLISH;

use super::{icons, tile, GAP, GRID_TILE_H, PAD, YELLOW};
use crate::context::{Histories, WidgetContext};
use crate::draw::Pen;
use crate::graph::{arrow, level, level_low, num, rate, wifi_bars, Level, CARD_W};
use crate::theme;
use crate::widgets::band_text;

const W1: f64 = 118.0;
const W2: f64 = 168.0;
const W3: f64 = CARD_W - 2.0 * PAD - W1 - W2 - 2.0 * GAP;

/// The three tiles' left edges.
fn tiles(pen: &Pen, x: f64, y: f64) -> (f64, f64, f64) {
    let a = x + PAD;
    let b = a + W1 + GAP;
    let c = b + W2 + GAP;
    for (left, width) in [(a, W1), (b, W2), (c, W3)] {
        tile(pen, left, y + PAD, width, GRID_TILE_H);
    }
    (a, b, c)
}

/// Rates, the link and the link's rate.
pub(crate) fn draw_wifi(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext) {
    let th = &ctx.thresholds;
    let t = &ENGLISH;
    let muted = theme::TEXT_MUTED;
    let (l1, l2) = (y + PAD + 25.0, y + PAD + 51.0);
    let (tx, mx, ax) = tiles(pen, x, y);
    let connected = ctx.i(id::NET_CONNECTED) != 0;
    let home = ctx.i(id::NET_HOME_WIFI) != 0;

    // Up over down.
    for (baseline, up, metric) in [(l1, true, id::NET_TX_MBPS), (l2, false, id::NET_RX_MBPS)] {
        let mut cx = tx + 10.0;
        if !connected {
            pen.bold(cx, baseline, "--", 20.0, muted);
            continue;
        }
        let (value, unit) = rate(ctx.f(metric));
        cx += arrow(pen, cx, baseline, up, muted) + 4.0;
        cx += pen.bold(cx, baseline, &value, 20.0, theme::TEXT);
        pen.text(cx, baseline, unit, 13.0, muted);
    }

    // The link: its name over the signal.
    let centred = |width: f64| mx + (W2 - width) / 2.0;
    if !connected {
        let left = centred(44.0 + pen.measure(t.not_connected, 14.0));
        icons::antenna(pen, left, l1 + 2.0, 0, muted);
        pen.text(left + 44.0, l1, t.not_connected, 14.0, muted);
        pen.bold(centred(pen.measure_bold("--", 20.0)), l2, "--", 20.0, muted);
    } else {
        let dbm = ctx.f(id::NET_SIGNAL_DBM);
        let signal = level_low(dbm, th.wifi_warn_dbm, th.wifi_crit_dbm);
        let name = if home { t.link_home } else { t.link_dongle };
        let value = num(dbm, 0);
        let left = centred(44.0 + pen.measure(name, 15.0));
        icons::antenna(pen, left, l1 + 2.0, wifi_bars(dbm, th).max(1), signal.color());
        pen.text(left + 44.0, l1, name, 15.0, muted);
        let left = centred(pen.measure_bold(&value, 20.0) + 4.0 + pen.measure("dBm", 13.0));
        let width = pen.bold(left, l2, &value, 20.0, signal.color());
        pen.text(left + width + 4.0, l2, "dBm", 13.0, muted);
    }

    // The PHY rate, out / in.
    let right = ax + W3 - 10.0;
    pen.text(ax + 10.0, l1, t.r_link_rate, 15.0, muted);
    let base = if home { id::NET_HOME_BASE } else { id::NET_DONGLE_BASE };
    let band = band_text(ctx.i(base + id::NET_BAND));
    if connected {
        pen.right(right, l1, band, 13.0, muted);
    }
    let (out, into) = (ctx.f(id::NET_TX_LINK_MBPS), ctx.f(id::NET_RX_LINK_MBPS));
    if !connected || (out.is_nan() && into.is_nan()) {
        pen.bold(ax + 10.0, l2, "--", 20.0, muted);
    } else {
        let value = format!("{} / {}", num(out, 0), num(into, 0));
        let room = right - (ax + 10.0) - pen.measure(" Mbps", 13.0);
        let size = pen.fit_size(&value, 20.0, 14.0, room, true);
        let width = pen.bold(ax + 10.0, l2, &value, size, theme::TEXT);
        pen.text(ax + 10.0 + width, l2, " Mbps", 13.0, muted);
    }
}

/// Plugged in, yet the battery has been giving power for 15 s and is not nearly full. (Near full the charger regulates
/// in and out, which would flash the warning.)
fn draining(watts: &History, pct: f64, now: f64) -> bool {
    if pct >= 95.0 {
        return false;
    }
    let mut count = 0;
    let mut first = now;
    for p in watts.points().iter().filter(|p| p.t >= now - 15.0) {
        if p.v.is_nan() || p.v >= -0.3 {
            return false;
        }
        first = first.min(p.t);
        count += 1;
    }
    count >= 2 && now - first >= 9.0
}

/// "USB-C PD" over "9.2W out of 30W offered".
fn charger_tile(pen: &Pen, mx: f64, y: f64, ctx: &WidgetContext, h: &Histories) {
    let t = &ENGLISH;
    let muted = theme::TEXT_MUTED;
    let (l1, l2) = (y + PAD + 25.0, y + PAD + 51.0);
    let centred = |width: f64| mx + (W2 - width) / 2.0;
    if ctx.i(id::BATTERY_PLUGGED) == 0 {
        let left = centred(22.0 + pen.measure("USB-C", 15.0));
        icons::plug(pen, left, l1 - 5.0, muted, true);
        pen.text(left + 22.0, l1, "USB-C", 15.0, muted);
        let note = t.r_usb_not_connected;
        pen.text(centred(pen.measure(note, 15.0)), l2, note, 15.0, muted);
        return;
    }
    let full = ctx.i(id::BATTERY_STATUS) == battery_status::FULL || ctx.s(id::BATTERY_CHARGER_MODE) == "Full";
    let weak = !full && draining(&h.a, ctx.f(id::BATTERY_PCT), ctx.now);
    // A plain USB-C charger reads "USB-C", not "USB-C C".
    let kind = ctx.s(id::BATTERY_USB_TYPE);
    let label = if kind.is_empty() || kind == "C" { "USB-C".to_string() } else { format!("USB-C {kind}") };
    let color = if weak { theme::WARN } else { theme::TEXT };
    if weak {
        pen.stroke_rounded(mx + 0.75, y + PAD + 0.75, W2 - 1.5, GRID_TILE_H - 1.5, 8.0, YELLOW, 1.5);
    }
    let left = centred(22.0 + pen.measure(&label, 15.0));
    icons::plug(pen, left, l1 - 5.0, color, false);
    pen.text(left + 22.0, l1, &label, 15.0, color);
    let input = ctx.f(id::BATTERY_INPUT_W);
    let value = if input.is_nan() { "--".to_string() } else { format!("{}W", num(input, 1)) };
    let offered = ctx.f(id::BATTERY_PD_OFFERED_W);
    let tail =
        if offered.is_nan() { t.r_in.to_string() } else { printf(t.r_offered_format, &[Arg::S(&num(offered, 0))]) };
    let left = centred(pen.measure_bold(&value, 13.0) + pen.measure(&tail, 13.0));
    let width = pen.bold(left, l2, &value, 13.0, color);
    pen.text(left + width, l2, &tail, 13.0, if weak { theme::WARN } else { muted });
}

/// The draw, the charger and the three batteries.
pub(crate) fn draw_power_battery(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext, h: &Histories) {
    let th = &ctx.thresholds;
    let t = &ENGLISH;
    let muted = theme::TEXT_MUTED;
    let (l1, l2) = (y + PAD + 25.0, y + PAD + 51.0);
    let (tx, mx, bx) = tiles(pen, x, y);

    pen.text(tx + 10.0, l1, t.power, 15.0, muted);
    let draw = ctx.f(id::POWER_VPH_W);
    let color = level(draw, th.power_warn_w, th.power_crit_w).color();
    let width = pen.bold(tx + 10.0, l2, &num(draw, 2), 20.0, color);
    pen.text(tx + 13.0 + width, l2, "W", 13.0, muted);

    charger_tile(pen, mx, y, ctx, h);

    let (w, right) = (52.0, bx + W3 - 10.0);
    let pct = ctx.f(id::BATTERY_PCT);
    let charging = ctx.i(id::BATTERY_STATUS) == battery_status::CHARGING;
    let plugged = ctx.i(id::BATTERY_PLUGGED) != 0;
    let (c1, c2) = (l1 - 5.0, l2 - 5.0);
    icons::headset(pen, bx + 10.0, c1, muted);
    let battery_level = level_low(pct, th.battery_warn_pct, th.battery_crit_pct);
    icons::battery(pen, bx + 38.0, c1, pct, battery_level, charging, w);
    // From 95% the current tapers, so the time to full overshoots by far and is not shown.
    let time = |metric| (ctx.i(metric) as f64 / 60.0 + 0.5) as i64;
    let minutes = |metric| printf(t.r_minutes_format, &[Arg::I(time(metric))]);
    let left = if charging && ctx.ok(id::BATTERY_TIME_TO_FULL_S) && (pct.is_nan() || pct < 95.0) {
        Some(printf(t.r_to_full_format, &[Arg::S(&minutes(id::BATTERY_TIME_TO_FULL_S))]))
    } else if !plugged && ctx.ok(id::BATTERY_TIME_TO_EMPTY_S) {
        Some(printf(t.r_left_format, &[Arg::S(&minutes(id::BATTERY_TIME_TO_EMPTY_S))]))
    } else {
        None
    };
    if let Some(left) = left {
        // A longer wording gets smaller, not over the battery.
        let room = right - (bx + 38.0 + w + 12.0);
        pen.right(right, c1 + 5.0, &left, pen.fit_size(&left, 13.0, 10.0, room, false), muted);
    }

    icons::controllers(pen, bx + 10.0, c2, muted);
    for (at, metric) in [(bx + 38.0, id::CTRL_LEFT_PCT), (right - 4.0 - w, id::CTRL_RIGHT_PCT)] {
        let pct = ctx.f(metric);
        let level: Level = level_low(pct, th.controller_warn_pct, th.controller_crit_pct);
        icons::battery(pen, at, c2, pct, level, false, w);
    }
}
