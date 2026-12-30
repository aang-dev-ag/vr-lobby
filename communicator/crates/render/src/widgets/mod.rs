//! The cards. Each reads only the metrics it owns, and those the registry says it shows of others.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash as _, Hasher as _};

use comm_core::layout::{has_compact_view, is_process_list, is_redux_card, Widget};
use comm_core::metric::{id, WidgetType as W};
use comm_core::registry;
use comm_core::text::{text, Lang, Text};

use crate::context::{Histories, WidgetContext};
use crate::draw::Pen;
use crate::graph::{CARD_W, GRAPH_H, GRAPH_W, GRAPH_X, IN_X, TOP};
use crate::redux;
use crate::theme;

mod battery;
mod classic;
mod cpu;
mod frame;
mod general;
mod lobby;
mod network;
mod power;
mod process;
mod temp;

pub(crate) use network::band_text;

/// The usual card with a graph.
pub(crate) const GRAPH_CARD_H: i32 = 102;

/// Whether the widget draws its extra rows (Compact off).
pub(crate) fn more_rows(w: &Widget) -> bool {
    has_compact_view(w.kind) && !w.compact
}

/// The card's height. Some follow their rows when a context is given.
pub fn height(w: &Widget, ctx: Option<&WidgetContext>) -> i32 {
    let more = more_rows(w);
    match w.kind {
        W::Frame if more => frame::FULL_H,
        W::Frame | W::GpuRam => GRAPH_CARD_H,
        W::Power if more => power::FULL_H,
        W::Power => GRAPH_CARD_H,
        W::Temp if w.compact => GRAPH_CARD_H,
        W::Temp => temp::FULL_H,
        W::Cpu if more => cpu::full_height(ctx),
        W::Cpu => cpu::COMPACT_H,
        W::Battery => battery::height(w, ctx),
        W::CpuItems | W::RamItems => process::height(w),
        W::Network => network::height(more, ctx),
        W::General => general::height(more, ctx),
        W::Classic => classic::height(ctx),
        W::Overview => redux::overview_height(ctx),
        W::Memory => redux::MEMORY_H,
        W::LinkAudio | W::PowerBattery => redux::GRID_CARD_H,
        W::Lobby => GRAPH_CARD_H,
        W::None => 0,
    }
}

/// How far a card draws outside itself: Classic's thermal frame goes round it.
pub fn bleed(kind: W) -> i32 {
    if kind == W::Classic {
        classic::BLEED
    } else {
        0
    }
}

pub fn title(kind: W, t: &'static Text) -> &'static str {
    match kind {
        W::Frame => t.frame,
        W::Cpu => t.cpu,
        W::GpuRam => t.gpu_ram,
        W::Power => t.power,
        W::Battery => t.battery,
        W::Temp => t.temp,
        W::CpuItems => t.cpu_items,
        W::RamItems => t.ram_items,
        W::Network => t.network,
        W::General => t.general,
        W::Classic => t.classic,
        W::Overview => t.overview,
        W::Memory => t.memory,
        W::LinkAudio => t.wifi,
        W::PowerBattery => t.power_battery,
        W::Lobby => t.lobby,
        W::None => "",
    }
}

pub(crate) fn static_card(pen: &Pen, x: f64, y: f64, h: i32) {
    pen.card(x, y, CARD_W, f64::from(h), 12.0, theme::CARD, theme::CARD, 0.0);
}

pub(crate) fn static_graph_bed(pen: &Pen, x: f64, y: f64) {
    pen.fill_rounded(x + GRAPH_X, y + TOP + 4.0, GRAPH_W, GRAPH_H, 6.0, theme::BG);
}

pub(crate) fn static_title(pen: &Pen, x: f64, y: f64, title: &str) {
    pen.text(x + IN_X, y + TOP + 17.0, title, 16.0, theme::TEXT_MUTED);
}

/// What only changes with the layout or the language: the card, graph beds and title.
pub fn draw_static(pen: &Pen, x: f64, y: f64, w: &Widget, lang: Lang, height_override: Option<i32>) {
    let h = height_override.unwrap_or_else(|| height(w, None));
    let t = text(lang);
    if w.kind == W::Classic {
        classic::draw_static(pen, x, y, h, t);
        return;
    }
    if is_redux_card(w.kind) {
        redux::draw_static(pen, x, y, h, w.kind, t);
        return;
    }
    static_card(pen, x, y, h);
    if matches!(w.kind, W::Frame | W::GpuRam | W::Power | W::Temp) {
        static_graph_bed(pen, x, y);
    }
    if w.kind == W::Frame && more_rows(w) {
        frame::static_times_beds(pen, x, y);
    }
    static_title(pen, x, y, title(w.kind, t));
}

/// What the widget's picture depends on: when each metric it shows was last set, and the settings it draws with.
/// Equal signatures give identical pixels, so the grid skips that widget.
pub fn signature(w: &Widget, ctx: &WidgetContext) -> u64 {
    let mut hash = DefaultHasher::new();
    let owned = registry::registry().iter().filter(|d| d.owner == w.kind).map(|d| d.id);
    for id in owned.chain(registry::shown_by(w.kind).iter().copied()) {
        if let Some(v) = ctx.store.get(id) {
            v.sampled_at.to_bits().hash(&mut hash);
        }
    }
    format!("{:?}", ctx.thresholds).hash(&mut hash);
    (ctx.graph_seconds, ctx.clock_format, ctx.lang == Lang::En, ctx.processes.is_some()).hash(&mut hash);
    if let Some(lists) = ctx.processes.filter(|_| is_process_list(w.kind)) {
        lists.generation.hash(&mut hash);
    }
    hash.finish()
}

/// Appends this redraw's samples to the graphs. Call once per redraw, before [`draw`].
pub fn push_history(w: &Widget, ctx: &WidgetContext, h: &mut Histories) {
    let keep = f64::from(ctx.graph_seconds.max(1));
    let now = ctx.now;
    match w.kind {
        W::Frame => {
            h.a.push(now, ctx.f(id::FRAME_APP_FPS), keep);
            // Kept while compact too, so turning Compact off shows full graphs at once.
            h.c.push(now, ctx.f(id::FRAME_CPU_MAX_MS), keep);
            h.d.push(now, ctx.f(id::FRAME_GPU_MAX_MS), keep);
        }
        W::GpuRam => h.a.push(now, ctx.f(id::GPU_BUSY_PCT), keep),
        W::Power => h.a.push(now, ctx.f(id::POWER_VPH_W), keep),
        W::Temp => {
            h.a.push(now, ctx.f(id::TEMP_CPU_C), keep);
            h.b.push(now, ctx.f(id::TEMP_GPU_C), keep);
        }
        W::Classic => {
            h.a.push(now, ctx.f(id::FRAME_APP_FPS), keep);
            h.b.push(now, ctx.f(id::GPU_BUSY_PCT), keep);
            h.c.push(now, ctx.f(id::POWER_VPH_W), keep);
            h.d.push(now, ctx.f(id::TEMP_CPU_C), keep);
            h.e.push(now, ctx.f(id::TEMP_GPU_C), keep);
        }
        W::Overview => {
            h.c.push(now, ctx.f(id::FRAME_CPU_MAX_MS), keep);
            h.d.push(now, ctx.f(id::FRAME_GPU_MAX_MS), keep);
        }
        // The weak-charger check.
        W::PowerBattery => h.a.push(now, ctx.f(id::BATTERY_POWER_W), 20.0),
        _ => {}
    }
}

/// The values, on top of the static layer.
pub fn draw(pen: &Pen, x: f64, y: f64, w: &Widget, ctx: &WidgetContext, h: &Histories) {
    match w.kind {
        W::Frame => frame::draw(pen, x, y, w, ctx, h),
        W::Cpu => cpu::draw_cpu(pen, x, y, w, ctx),
        W::GpuRam => cpu::draw_gpu_ram(pen, x, y, ctx, h),
        W::Power => power::draw(pen, x, y, w, ctx, h),
        W::Battery => battery::draw(pen, x, y, w, ctx),
        W::Temp => temp::draw(pen, x, y, w, ctx, h),
        W::CpuItems | W::RamItems => process::draw(pen, x, y, w, ctx),
        W::Network => network::draw(pen, x, y, w, ctx),
        W::General => general::draw(pen, x, y, w, ctx),
        W::Classic => classic::draw(pen, x, y, ctx, h),
        W::Overview => redux::draw_overview(pen, x, y, ctx, h),
        W::Memory => redux::draw_memory(pen, x, y, ctx),
        W::LinkAudio => redux::draw_wifi(pen, x, y, ctx),
        W::PowerBattery => redux::draw_power_battery(pen, x, y, ctx, h),
        W::Lobby => lobby::draw(pen, x, y, ctx),
        W::None => {}
    }
}
