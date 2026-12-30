//! The Temp card: CPU and GPU, the fan, the thermal-limit badge and every other spot.

use comm_core::layout::Widget;
use comm_core::metric::id;
use comm_core::text::ENGLISH;

use super::{height, GRAPH_CARD_H};
use crate::context::{Histories, WidgetContext};
use crate::draw::Pen;
use crate::graph::{big_value, grouped, label_value, level, num, Area, CARD_W, IN_R, IN_X, LINE_H, TOP};
use crate::theme::{self, Color};

const SPOTS: i32 = 11;
pub const FULL_H: i32 = GRAPH_CARD_H + (SPOTS + 2) / 3 * LINE_H as i32 + 8;

fn temp_color(ctx: &WidgetContext, v: f64) -> Color {
    level(v, ctx.thresholds.temp_warn_c, ctx.thresholds.temp_crit_c).color()
}

/// CPU large over GPU, shared with Classic. Returns the GPU text's width.
pub(super) fn heads(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext) -> f64 {
    let t = &ENGLISH;
    let (cx, top) = (x + IN_X, y + TOP);
    let (cpu, gpu) = (ctx.f(id::TEMP_CPU_C), ctx.f(id::TEMP_GPU_C));
    pen.dot(cx + 4.0, top + 42.0, theme::ACCENT);
    big_value(pen, cx + 14.0, top + 52.0, &num(cpu, 0), t.cpu_temp_unit, temp_color(ctx, cpu));
    pen.dot(cx + 4.0, top + 67.0, theme::GPU);
    let line = format!("GPU {}{}", num(gpu, 0), t.celsius);
    pen.text(cx + 14.0, top + 72.0, &line, 15.0, temp_color(ctx, gpu))
}

/// The two temperature lines and, while throttled, the badge. Returns whether it is.
pub(super) fn graph(
    pen: &Pen,
    x: f64,
    y: f64,
    ctx: &WidgetContext,
    cpu: &comm_core::series::History,
    gpu: &comm_core::series::History,
) -> bool {
    let th = &ctx.thresholds;
    let t = &ENGLISH;
    let low = cpu.min_value().min(gpu.min_value());
    let high = cpu.max_value().max(gpu.max_value());
    let min = if low.is_nan() { 30.0 } else { ((low / 5.0).floor() * 5.0 - 5.0).min(30.0) };
    let floor = th.temp_crit_c + 5.0;
    let max = if high.is_nan() { floor } else { (high + 5.0).max(floor) };
    let area = Area::in_card(x, y, min, max, ctx);
    area.label(pen, &format!("{}{}", num(max, 0), t.celsius));
    area.guide(pen, th.temp_warn_c, theme::WARN);
    area.guide(pen, th.temp_crit_c, theme::DANGER);
    area.series(pen, gpu, theme::GPU);
    area.series(pen, cpu, theme::ACCENT);
    let which = match (ctx.i(id::THROTTLE_CPU) != 0, ctx.i(id::THROTTLE_GPU) != 0) {
        (true, true) => t.cpu_and_gpu,
        (true, false) => "CPU",
        (false, true) => "GPU",
        (false, false) => return false,
    };
    area.badge(pen, &format!("{}{which}", t.thermal_limit), theme::DANGER);
    true
}

pub fn draw(pen: &Pen, x: f64, y: f64, w: &Widget, ctx: &WidgetContext, h: &Histories) {
    let t = &ENGLISH;
    let (cx, top) = (x + IN_X, y + TOP);
    let muted = theme::TEXT_MUTED;
    let gpu_w = heads(pen, x, y, ctx);
    if !w.compact {
        let ddr = format!("{} {}{}", t.t_ddr, num(ctx.f(id::TEMP_DDR_C), 0), t.celsius);
        pen.text(cx + 14.0 + gpu_w + 10.0, top + 72.0, &ddr, 15.0, muted);
    }
    let fan = format!("{}{} rpm", t.fan, grouped(ctx.f(id::FAN_RPM)));
    pen.text(cx + 14.0, top + 90.0, &fan, 15.0, muted);
    let throttled = graph(pen, x, y, ctx, &h.a, &h.b);

    // The other temperatures, three per row (full card only).
    let spots: [(&str, u16); SPOTS as usize] = [
        (t.t_battery, id::TEMP_BATTERY_C),
        (t.t_display, id::TEMP_DISPLAY_C),
        (t.t_exhaust, id::TEMP_EXHAUST_C),
        (t.t_heatsink, id::TEMP_HEATSINK_C),
        (t.t_npu, id::TEMP_NPU_C),
        (t.t_camera, id::TEMP_CAMERA_C),
        (t.t_video, id::TEMP_VIDEO_C),
        (t.t_wifi, id::TEMP_WIFI_C),
        (t.t_flash, id::TEMP_FLASH_C),
        (t.t_nrf, id::TEMP_NRF_C),
        (t.t_connector, id::TEMP_CONNECTOR_C),
    ];
    let column = (IN_R - IN_X) / 3.0;
    for (k, (label, spot)) in spots.into_iter().enumerate().take(if w.compact { 0 } else { spots.len() }) {
        let sx = cx + (k % 3) as f64 * column;
        let sy = top + 114.0 + (k / 3) as f64 * LINE_H;
        let v = ctx.f(spot);
        let value = format!("{}{}", num(v, 0), t.celsius);
        label_value(pen, sx + 8.0, sx + column - 10.0, sy, label, &value, temp_color(ctx, v), 14.0);
    }
    if throttled {
        pen.stroke_rounded(x, y, CARD_W, f64::from(height(w, None)), 12.0, theme::DANGER, 3.0);
    }
}
