//! Every card draws with no values and with values, and the grid redraws only what changed.

use comm_core::layout::{default_layout, Layout, Widget, PRESETS};
use comm_core::metric::{id, WidgetType as W};
use comm_core::reason::Reason;
use comm_core::store::MetricStore;
use comm_core::text::Lang;
use comm_render::{Fonts, GridRenderer, ProcessItem, ProcessLists, WidgetContext};

const ALL: [W; 16] = [
    W::Frame,
    W::Cpu,
    W::GpuRam,
    W::Power,
    W::Battery,
    W::Temp,
    W::CpuItems,
    W::RamItems,
    W::Network,
    W::General,
    W::Classic,
    W::Overview,
    W::Memory,
    W::LinkAudio,
    W::PowerBattery,
    W::Lobby,
];

/// Plausible values for every metric.
fn filled(at: f64) -> MetricStore {
    let mut store = MetricStore::new();
    for def in store.defs() {
        let id = def.id;
        match def.kind {
            comm_core::WireType::F32 => store.set_f32(id, sample(def.name), at),
            comm_core::WireType::I32 => store.set_i32(id, 3, at),
            comm_core::WireType::Enum => store.set_enum(id, 1, at),
            comm_core::WireType::ShortString => store.set_text(id, text_sample(def.name), at),
        };
    }
    store.set_enum(id::LOBBY_STATE, 4, at);
    store.set_enum(id::NET_HOME_WIFI, 0, at);
    store.set_enum(id::LOBBY_MUTED, 0, at);
    store.set_enum(id::LOBBY_FRIEND_MUTED, 0, at);
    store
}

fn sample(name: &str) -> f64 {
    match name {
        n if n.ends_with("_dbm") => -52.0,
        n if n.ends_with("_mhz") => 2265.0,
        n if n.ends_with("_mbps") => 143.0,
        n if n.ends_with("_ms") => 8.4,
        n if n.ends_with("_v") => 8.1,
        n if n.ends_with("_a") => 1.4,
        n if n.ends_with("_w") => 6.2,
        n if n.ends_with("_c") => 52.0,
        n if n.ends_with("_gib") => 9.5,
        n if n.ends_with("_mah") => 2800.0,
        n if n.ends_with("_px") => 2160.0,
        "temp.fan_rpm" => 3400.0,
        "battery.current_ma" => -950.0,
        "frame.app_fps" => 71.6,
        "frame.display_hz" => 72.0,
        "ram.total_gib" => 15.6,
        _ => 61.0,
    }
}

fn text_sample(name: &str) -> &'static str {
    match name {
        "general.clock" => "2026-12-30 21:07:12",
        "general.app_name" => "A Game With A Rather Long Name",
        "general.app_key" => "steam.app.1",
        "lobby.friend_name" => "Friend",
        n if n.ends_with(".ip") => "192.0.2.10",
        n if n.ends_with(".ifname") => "wlan0",
        _ => "Good",
    }
}

fn lists() -> ProcessLists {
    let item = |name: &str| ProcessItem { name: name.into(), pid: 1, count: 2, cpu_core_pct: 37.5, rss_mib: 812.0 };
    let rows = vec![item("vrcompositor"), item("a-process-with-a-very-long-name-that-has-to-be-cut-off-somewhere")];
    ProcessLists { by_cpu: rows.clone(), by_ram: rows, hide_rules_error: true, generation: 1 }
}

fn layouts() -> Vec<(String, Layout)> {
    let mut layouts: Vec<_> = PRESETS.iter().map(|p| (p.key.to_string(), (p.build)())).collect();
    for (name, compact) in [("all-compact", true), ("all-full", false)] {
        let widget = |kind| Widget { compact, max_items: 4, hide_system: true, ..Widget::new(kind) };
        let columns = ALL.chunks(4).map(|c| c.iter().map(|&k| widget(k)).collect()).collect();
        layouts.push((name.into(), Layout { version: 1, columns }));
    }
    layouts
}

/// Set `COMM_PNG_DIR` to look at the pictures.
fn save(renderer: &GridRenderer, name: &str) {
    if let Some(dir) = std::env::var_os("COMM_PNG_DIR") {
        renderer.write_png(&std::path::Path::new(&dir).join(format!("{name}.png"))).unwrap();
    }
}

#[test]
fn every_card_draws_with_and_without_values() {
    let fonts = Fonts::default();
    let lists = lists();
    for (name, layout) in layouts() {
        for lang in [Lang::En, Lang::Ja] {
            let suffix = if lang == Lang::En { "" } else { "-ja" };
            let mut renderer = GridRenderer::new();
            renderer.set_layout(&layout);
            let empty = MetricStore::new();
            let ctx = WidgetContext { lang, ..WidgetContext::new(&empty) };
            assert!(renderer.render(&fonts, &ctx).unwrap());
            save(&renderer, &format!("{name}{suffix}-empty"));

            let mut store = filled(9.0);
            let mut ctx = WidgetContext { lang, processes: Some(&lists), now: 10.0, ..WidgetContext::new(&store) };
            assert!(renderer.render(&fonts, &ctx).unwrap());
            for step in 0..20 {
                let at = 10.0 + f64::from(step);
                store.set_f32(id::FRAME_APP_FPS, 60.0 + f64::from(step % 5) * 3.0, at);
                store.set_f32(id::TEMP_CPU_C, 50.0 + f64::from(step), at);
                ctx = WidgetContext { lang, processes: Some(&lists), now: at, ..WidgetContext::new(&store) };
                renderer.render(&fonts, &ctx).unwrap();
            }
            save(&renderer, &format!("{name}{suffix}"));
            assert!(!renderer.render(&fonts, &ctx).unwrap(), "{name}: nothing changed, nothing to upload");
            renderer.set_overlay(&["Last: A Game · 1 h 05 min".into(), "fps avg 71.8 · 12 dropped".into()]);
            assert!(renderer.render(&fonts, &ctx).unwrap());
            let size = (renderer.geometry().texture_width * renderer.geometry().texture_height * 4) as usize;
            assert_eq!(renderer.rgba().unwrap().len(), size);
        }
    }
}

#[test]
fn a_reading_that_is_not_there_shows_its_reason_without_panicking() {
    let mut store = MetricStore::new();
    for def in store.defs() {
        store.set_na(def.id, Reason::ReadFailed, 1.0);
    }
    let mut renderer = GridRenderer::new();
    renderer.set_layout(&default_layout());
    let fonts = Fonts::default();
    assert!(renderer.render(&fonts, &WidgetContext::new(&store)).unwrap());
    save(&renderer, "default-failed");
}
