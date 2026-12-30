//! The Battery card: the gauge and the flow; with Compact off the capacity, health, charger and USB-C source.

use comm_core::layout::Widget;
use comm_core::metric::{battery_status, id};
use comm_core::text::ENGLISH;

use crate::context::WidgetContext;
use crate::draw::Pen;
use crate::graph::{big_value, bolt, duration, label_value, level_low, num, volts_amps_watts, IN_R, IN_X, ROW_H, TOP};
use crate::theme::{self, Color};

const COMPACT_H: i32 = TOP as i32 + 82;

/// Which optional rows show; the height follows them.
struct Rows {
    plugged: bool,
    to_full: bool,
    to_empty: bool,
    set_current: bool,
    pd_offered: bool,
    sag: bool,
}

impl Rows {
    fn of(ctx: &WidgetContext) -> Self {
        let plugged = ctx.i(id::BATTERY_PLUGGED) != 0;
        Self {
            plugged,
            to_full: ctx.ok(id::BATTERY_TIME_TO_FULL_S),
            to_empty: ctx.ok(id::BATTERY_TIME_TO_EMPTY_S),
            set_current: ctx.ok(id::BATTERY_SET_CURRENT_A),
            pd_offered: plugged && ctx.ok(id::BATTERY_PD_OFFERED_V),
            sag: plugged && ctx.ok(id::BATTERY_SAG_V),
        }
    }

    fn count(&self) -> i32 {
        let flags = [self.to_full, self.to_empty, self.set_current, self.pd_offered, self.sag];
        4 + flags.iter().map(|&f| i32::from(f)).sum::<i32>() + if self.plugged { 2 } else { 1 }
    }
}

/// Without values: the rows of a Frame running on its battery.
pub fn height(w: &Widget, ctx: Option<&WidgetContext>) -> i32 {
    if w.compact {
        return COMPACT_H;
    }
    TOP as i32 + 106 + ctx.map_or(7, |c| Rows::of(c).count()) * ROW_H as i32 + 10
}

pub(super) fn status_text(ctx: &WidgetContext) -> &'static str {
    let t = &ENGLISH;
    match ctx.i(id::BATTERY_STATUS) {
        battery_status::CHARGING => t.status_charging,
        battery_status::DISCHARGING => t.status_discharging,
        battery_status::FULL => t.status_full,
        battery_status::NOT_CHARGING if ctx.i(id::BATTERY_CHARGER_ONLINE) != 0 => t.status_plugged,
        battery_status::NOT_CHARGING => t.status_idle,
        _ => "",
    }
}

fn lower_first(text: &str) -> String {
    let mut chars = text.chars();
    chars.next().map_or_else(String::new, |c| c.to_ascii_lowercase().to_string() + chars.as_str())
}

fn or_dashes(text: &str) -> &str {
    if text.is_empty() {
        "--"
    } else {
        text
    }
}

pub fn draw(pen: &Pen, x: f64, y: f64, w: &Widget, ctx: &WidgetContext) {
    let th = &ctx.thresholds;
    let t = &ENGLISH;
    let (cx, top) = (x + IN_X, y + TOP);
    let pct = ctx.f(id::BATTERY_PCT);
    let muted = theme::TEXT_MUTED;
    pen.dot(cx + 4.0, top + 42.0, theme::ACCENT);
    let mut bx = cx + 14.0;
    if ctx.ok(id::BATTERY_PCT) {
        let color = level_low(pct, th.battery_warn_pct, th.battery_crit_pct).color();
        bx += big_value(pen, bx, top + 52.0, &num(pct, 0), "%", color) + 8.0;
        if ctx.i(id::BATTERY_STATUS) == battery_status::CHARGING {
            bx += bolt(pen, bx, top + 50.0, theme::WARN) + 4.0;
        }
        pen.text(bx, top + 50.0, status_text(ctx), 15.0, muted);
    } else {
        big_value(pen, bx, top + 52.0, "--", "%", muted);
        pen.text(bx + 70.0, top + 50.0, &ctx.na(id::BATTERY_PCT), 14.0, muted);
    }
    let watts = ctx.f(id::BATTERY_POWER_W);
    let into = if watts < 0.0 { t.flow_out } else { t.flow_in };
    let flow = if watts.is_nan() { "--".into() } else { format!("{} W {}", num(watts.abs(), 2), lower_first(into)) };
    pen.dot(cx + 4.0, top + 67.0, theme::GPU);
    pen.text(cx + 14.0, top + 72.0, &flow, 15.0, theme::TEXT);
    if w.compact {
        return;
    }
    pen.text(cx + 14.0, top + 88.0, t.battery_note, 13.0, muted);
    draw_rows(pen, cx, x + IN_R, top + 106.0, ctx, into);
}

fn draw_rows(pen: &Pen, cx: f64, right: f64, mut ry: f64, ctx: &WidgetContext, flow_label: &str) {
    let t = &ENGLISH;
    let rows = Rows::of(ctx);
    let mut row = |label: &str, value: &str, c: Color| {
        ry += ROW_H;
        label_value(pen, cx + 8.0, right, ry, label, value, c, 14.0);
    };
    let text = theme::TEXT;
    let whole = |metric| num(ctx.f(metric), 0);
    let charge = format!(
        "{} / {} mAh ({} {})",
        whole(id::BATTERY_CHARGE_NOW_MAH),
        whole(id::BATTERY_CHARGE_FULL_MAH),
        t.design,
        whole(id::BATTERY_CHARGE_DESIGN_MAH)
    );
    row(t.charge, &charge, text);
    let flow = volts_amps_watts(
        ctx.f(id::BATTERY_VOLTAGE_V),
        ctx.f(id::BATTERY_CURRENT_MA).abs() / 1000.0,
        ctx.f(id::BATTERY_POWER_W).abs(),
    );
    row(flow_label, &flow, text);
    // Time rows only while they mean something.
    if rows.to_full {
        row(t.to_full, &duration(ctx.i(id::BATTERY_TIME_TO_FULL_S) as f64), text);
    }
    if rows.to_empty {
        row(t.to_empty, &duration(ctx.i(id::BATTERY_TIME_TO_EMPTY_S) as f64), text);
    }
    let cycles = ctx.store.int(id::BATTERY_CYCLES).map_or_else(|| "--".into(), |c| c.to_string());
    let health = format!("{} · {} {cycles}", or_dashes(ctx.s(id::BATTERY_HEALTH)), t.cycles);
    row(t.health, &health, text);
    row(t.charger, or_dashes(ctx.s(id::BATTERY_CHARGER_MODE)), text);
    if rows.set_current {
        let set = format!(
            "{} A (max {} A)",
            num(ctx.f(id::BATTERY_SET_CURRENT_A), 2),
            num(ctx.f(id::BATTERY_SET_CURRENT_MAX_A), 2)
        );
        row(t.set_current, &set, text);
    }
    if !rows.plugged {
        row(t.usb, t.unplugged, theme::TEXT_MUTED);
        return;
    }
    row(t.usb, or_dashes(ctx.s(id::BATTERY_USB_TYPE)), text);
    let offered_v = ctx.f(id::BATTERY_PD_OFFERED_V);
    if rows.pd_offered {
        let offered = volts_amps_watts(offered_v, ctx.f(id::BATTERY_PD_OFFERED_A), ctx.f(id::BATTERY_PD_OFFERED_W));
        row(t.pd_offered, &offered, text);
    }
    let arriving = volts_amps_watts(ctx.f(id::BATTERY_INPUT_V), ctx.f(id::BATTERY_INPUT_A), ctx.f(id::BATTERY_INPUT_W));
    row(t.arriving, &arriving, text);
    if rows.sag {
        // A tenth of the offered voltage or more is worth a look (cable, plug, charger).
        let sag = ctx.f(id::BATTERY_SAG_V);
        let high = offered_v > 0.0 && sag >= 0.10 * offered_v;
        let value = format!("{} V{}", num(sag, 2), if high { t.sag_high } else { "" });
        row(t.sag, &value, if high { theme::WARN } else { text });
    }
}
