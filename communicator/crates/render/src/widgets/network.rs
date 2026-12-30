//! The Network card: the link in use; with Compact off both links, one block each.

use comm_core::layout::Widget;
use comm_core::metric::{id, wifi_band};
use comm_core::text::ENGLISH;

use super::more_rows;
use crate::context::WidgetContext;
use crate::draw::Pen;
use crate::graph::{arrow, dbm_text, level_low, num, rate, wifi_bars, wifi_icon, Level, IN_R, IN_X, TOP};
use crate::theme;

const SHORT_H: i32 = 64;
const FULL_H: i32 = TOP as i32 + 82;
/// The first block's top, and the two heights of a block.
const BLOCK_TOP: f64 = 24.0;
const BLOCK_SHORT_H: f64 = 50.0;
const BLOCK_FULL_H: f64 = 92.0;

pub(crate) fn band_text(band: i64) -> &'static str {
    match band {
        wifi_band::GHZ2_4 => "2.4 GHz",
        wifi_band::GHZ5 => "5 GHz",
        wifi_band::GHZ6 => "6 GHz",
        wifi_band::GHZ60 => "60 GHz",
        _ => "",
    }
}

/// Whether the adapter's block has a peer.
fn connected(ctx: &WidgetContext, base: u16) -> bool {
    ctx.i(base + id::NET_PRESENT) != 0 && ctx.i(base + id::NET_HAS_PEER) != 0
}

pub fn height(more: bool, ctx: Option<&WidgetContext>) -> i32 {
    if more {
        let blocks: f64 = [id::NET_DONGLE_BASE, id::NET_HOME_BASE]
            .into_iter()
            .map(|base| if ctx.is_none_or(|c| connected(c, base)) { BLOCK_FULL_H } else { BLOCK_SHORT_H })
            .sum();
        return (TOP + BLOCK_TOP + blocks) as i32 + 6;
    }
    let up = |c: &WidgetContext| c.i(id::NET_INTERFACE_UP) != 0 && c.i(id::NET_CONNECTED) != 0;
    if ctx.is_some_and(|c| !up(c)) {
        SHORT_H
    } else {
        FULL_H
    }
}

fn signal_level(ctx: &WidgetContext, dbm: f64) -> Level {
    level_low(dbm, ctx.thresholds.wifi_warn_dbm, ctx.thresholds.wifi_crit_dbm)
}

/// The signal in dBm and the icon, ending at `right`.
fn signal(pen: &Pen, right: f64, baseline: f64, dbm: f64, ctx: &WidgetContext) {
    let level = signal_level(ctx, dbm);
    let text = format!("{} dBm", dbm_text(dbm));
    let width = pen.right(right, baseline, &text, 13.0, level.color_or(theme::TEXT_MUTED));
    wifi_icon(pen, right - width - 32.0, baseline + 1.0, wifi_bars(dbm, &ctx.thresholds), level.color(), false);
}

/// ↓ rx ↑ tx, each with its unit.
fn traffic(pen: &Pen, mut x: f64, y: f64, rx: f64, tx: f64) {
    let (down, up) = (rate(rx), rate(tx));
    let muted = theme::TEXT_MUTED;
    x += arrow(pen, x, y, false, muted);
    x += pen.bold(x, y, &down.0, 17.0, theme::TEXT);
    x += pen.text(x, y, down.1, 14.0, muted) + 8.0;
    x += arrow(pen, x, y, true, muted);
    x += pen.text(x, y, &up.0, 15.0, theme::TEXT);
    pen.text(x, y, up.1, 14.0, muted);
}

fn link_rate(ctx: &WidgetContext, tx: u16, rx: u16) -> String {
    format!("{}{}/{} Mbps", ENGLISH.link, num(ctx.f(tx), 0), num(ctx.f(rx), 0))
}

/// One link: label, interface and signal; rates; radio; IP. Returns its height.
fn block(pen: &Pen, x: f64, top: f64, label: &str, base: u16, ctx: &WidgetContext) -> f64 {
    let t = &ENGLISH;
    let (cx, right) = (x + IN_X + 8.0, x + IN_R);
    let muted = theme::TEXT_MUTED;
    let lx = cx + pen.bold(cx, top + 20.0, label, 15.0, theme::TEXT);
    let interface = ctx.s(base + id::NET_IFNAME);
    if !interface.is_empty() {
        pen.text(lx + 8.0, top + 20.0, interface, 13.0, muted);
    }
    let present = base + id::NET_PRESENT;
    if !ctx.ok(present) || !connected(ctx, base) {
        wifi_icon(pen, right - 26.0, top + 21.0, 0, muted, true);
        let note = if ctx.ok(present) { t.not_connected.to_string() } else { ctx.na(present) };
        pen.text(cx, top + 42.0, &note, 15.0, muted);
        return BLOCK_SHORT_H;
    }
    signal(pen, right, top + 20.0, ctx.f(base + id::NET_SIGNAL), ctx);
    traffic(pen, cx, top + 42.0, ctx.f(base + id::NET_RX), ctx.f(base + id::NET_TX));
    let mut radio = link_rate(ctx, base + id::NET_TX_LINK, base + id::NET_RX_LINK);
    let band = band_text(ctx.i(base + id::NET_BAND));
    if !band.is_empty() {
        radio.push_str(&format!("  ·  {band}"));
    }
    if ctx.ok(base + id::NET_CHANNEL) {
        radio.push_str(&format!("  ch {}", ctx.i(base + id::NET_CHANNEL)));
    }
    if ctx.ok(base + id::NET_WIDTH) {
        radio.push_str(&format!("  {} MHz", ctx.i(base + id::NET_WIDTH)));
    }
    pen.text(cx, top + 62.0, &radio, 14.0, muted);
    let ip = ctx.s(base + id::NET_IP);
    pen.text(cx, top + 82.0, &format!("{}{}", t.ip, if ip.is_empty() { "--" } else { ip }), 14.0, muted);
    BLOCK_FULL_H
}

pub fn draw(pen: &Pen, x: f64, y: f64, w: &Widget, ctx: &WidgetContext) {
    let t = &ENGLISH;
    let (cx, right, top) = (x + IN_X, x + IN_R, y + TOP);
    if more_rows(w) {
        let mut by = top + BLOCK_TOP;
        by += block(pen, x, by, t.link_dongle, id::NET_DONGLE_BASE, ctx);
        block(pen, x, by, t.link_home, id::NET_HOME_BASE, ctx);
        return;
    }
    let muted = theme::TEXT_MUTED;
    let up = ctx.i(id::NET_INTERFACE_UP) != 0;
    let online = up && ctx.i(id::NET_CONNECTED) != 0;
    // The dongle if it has a peer, otherwise home Wi-Fi.
    let dongle = online && ctx.i(id::NET_HOME_WIFI) == 0;
    let after = cx + pen.measure(t.network, 16.0) + 8.0;
    pen.text(after, top + 17.0, if dongle { t.link_dongle } else { t.link_home }, 13.0, muted);
    if !up {
        wifi_icon(pen, right - 26.0, top + 18.0, 0, muted, true);
        let (note, size) = if ctx.ok(id::NET_INTERFACE_UP) {
            (t.not_connected.to_string(), 16.0)
        } else {
            (ctx.na(id::NET_INTERFACE_UP), 15.0)
        };
        pen.text(cx + 8.0, top + 44.0, &note, size, muted);
        return;
    }
    if !online {
        wifi_icon(pen, right - 26.0 - 6.0, top + 18.0, 0, muted, true);
        pen.text(cx + 8.0, top + 44.0, t.not_connected, 16.0, muted);
        return;
    }
    signal(pen, right, top + 17.0, ctx.f(id::NET_SIGNAL_DBM), ctx);
    // Peer to Frame first: with Steam Link the video comes this way.
    traffic(pen, cx + 8.0, top + 44.0, ctx.f(id::NET_RX_MBPS), ctx.f(id::NET_TX_MBPS));
    let link = link_rate(ctx, id::NET_TX_LINK_MBPS, id::NET_RX_LINK_MBPS);
    pen.text(cx + 8.0, top + 68.0, &link, 14.0, muted);
}
