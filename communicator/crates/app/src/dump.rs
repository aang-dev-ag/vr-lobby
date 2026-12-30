//! The modes that look and leave: readings, PNGs, raw frame timings. None of them creates an overlay.

use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result};
use comm_core::layout::Layout;
use comm_core::metric::id;
use comm_core::scheduler::{Demand, Scheduler};
use comm_core::store::MetricStore;
use comm_dashboard::model::{AutostartStatus, LobbyView, ProfilesView, UpdateStatus, View};
use comm_dashboard::{thumbnail, Dashboard};
use comm_openvr::{FrameTiming, Purpose, Vr, MAX_FRAME_TIMINGS};
use comm_panel::config::ConfigWatcher;
use comm_render::{Fonts, GridRenderer};
use comm_system::logs::service::LogsState;

use crate::app::{update_interval, App};
use crate::cli::Options;
use crate::fake;
use crate::sources::Sources;

/// The sources read for `layout`, as if someone were looking.
struct Reading {
    sources: Sources,
    scheduler: Scheduler,
    store: MetricStore,
    vr: Option<Vr>,
}

impl Reading {
    fn new(options: &Options, layout: &Layout, interval: f64, vr: Option<Vr>) -> Self {
        let hide = options.config.with_file_name("hide_rules.json");
        let mut reading = Reading {
            sources: Sources::new(&hide, false),
            scheduler: Scheduler::default(),
            store: MetricStore::new(),
            vr,
        };
        reading.sources.set_layout(layout);
        reading.scheduler.set_enabled_widgets(&layout.enabled());
        reading.scheduler.set_update_interval(interval);
        reading.scheduler.set_demand(Demand { hud_shown: true, hmd_in_use: true, ..Demand::default() });
        reading.read();
        reading
    }

    fn read(&mut self) {
        let now = crate::clock::now();
        let due = self.scheduler.take_due(now);
        self.sources.read(&due, self.vr.as_ref(), &mut self.store, now);
    }
}

fn background() -> Result<Vr> {
    Vr::connect(Purpose::Background).context("can't connect to SteamVR")
}

pub fn print(options: &Options) -> Result<()> {
    let config = ConfigWatcher::new(options.config.clone()).load_initial();
    let vr = options.vr.then(background).transpose()?;
    let mut reading = Reading::new(options, &config.layout, update_interval(&config), vr);
    println!("== Sensors found ==\n{}", reading.sources.describe());
    for i in 1..=options.count {
        std::thread::sleep(Duration::from_secs(1));
        reading.read();
        let now = crate::clock::now();
        println!("== [{i}/{}] ==\n{}\n{}", options.count, reading.scheduler.dump(now), reading.store.dump(now));
    }
    Ok(())
}

pub fn panel_png(options: &Options, path: &Path) -> Result<()> {
    let mut config = ConfigWatcher::new(options.config.clone()).load_initial();
    if let Some(preset) = options.preset {
        config.layout = (preset.build)();
    } else if let Some(file) = &options.layout {
        let text = std::fs::read_to_string(file).with_context(|| file.display().to_string())?;
        let value: serde_json::Value = serde_json::from_str(&text)?;
        let object = value.get("layout").unwrap_or(&value);
        let mut warnings = Vec::new();
        config.layout = Layout::from_json(object, &mut warnings).map_err(anyhow::Error::msg)?;
        for warning in warnings {
            log::warn!("layout: {warning}");
        }
    }
    let fonts = Fonts::load(&config.font, &config.font_bold);
    let mut renderer = GridRenderer::new();
    renderer.set_layout(&config.layout);
    let interval = update_interval(&config);
    let mut reading = Reading::new(options, &config.layout, interval, None);
    let start = crate::clock::now();
    loop {
        std::thread::sleep(Duration::from_secs_f64(interval));
        reading.read();
        let now = crate::clock::now();
        if options.fake_frames || options.fake_warnings {
            fake::frames(&mut reading.store, now - start, now);
            fake::session(&mut reading.store, now);
        }
        if options.fake_warnings {
            fake::warnings(&mut reading.store, now);
        }
        // A lobby that shows what its card looks like in use.
        if options.fake_frames {
            fake::lobby(&mut reading.store, now);
        } else {
            reading.store.set_enum(id::LOBBY_STATE, 0, now);
        }
        let ctx = App::widget_context(&config, &reading.store, &reading.sources, now);
        renderer.render(&fonts, &ctx)?;
        if now - start >= options.seconds {
            break;
        }
    }
    renderer.write_png(path)?;
    let g = renderer.geometry();
    println!("wrote {} ({}x{}, {} cards)", path.display(), g.texture_width, g.texture_height, g.slots.len());
    Ok(())
}

pub fn tab_png(options: &Options, path: &Path) -> Result<()> {
    let config = ConfigWatcher::new(options.config.clone()).load_initial();
    let fonts = Fonts::load(&config.font, &config.font_bold);
    let mut dashboard = Dashboard::new()?;
    dashboard.show_page(options.page);
    let update = UpdateStatus { current: env!("CARGO_PKG_VERSION").into(), ..UpdateStatus::default() };
    let view = View {
        config: &config,
        autostart: AutostartStatus::default(),
        update: &update,
        profiles: &ProfilesView::default(),
        logs: &LogsState::default(),
        lobby: &LobbyView::default(),
        preview: None,
    };
    dashboard.render(&fonts, &view)?;
    dashboard.write_png(path)?;
    println!("wrote {}", path.display());
    if let Some(icon) = &options.thumbnail {
        thumbnail::render(&fonts, options.size as i32, Some(icon))?;
        println!("wrote {} ({1}x{1})", icon.display(), options.size);
    }
    Ok(())
}

/// Raw frame timings, from a background connection, so it can run beside the overlay.
pub fn frame_timings(options: &Options) -> Result<()> {
    let vr = background()?;
    let mut timings = vec![FrameTiming::default(); MAX_FRAME_TIMINGS];
    let mut last = None;
    let start = crate::clock::now();
    println!("# t(s) index presents mispresented dropped flags system_time(s) frame_ready(ms) gpu(ms)");
    while crate::clock::now() - start < options.seconds {
        let count = vr.frame_timings(&mut timings);
        let at = crate::clock::now() - start;
        println!("# t={at:.2} frames={count} display={:?} Hz scene={}", vr.display_hz(), vr.scene_process());
        // The first time only the last dozen.
        let from = last.map_or(count.saturating_sub(12), |_| 0);
        for t in timings[from..count].iter().filter(|t| last.is_none_or(|l| t.m_nFrameIndex > l)) {
            println!(
                "{at:.2} {} {} {} {} {:#x} {:.4} {:.2} {:.2}",
                t.m_nFrameIndex,
                t.m_nNumFramePresents,
                t.m_nNumMisPresented,
                t.m_nNumDroppedFrames,
                t.m_nReprojectionFlags,
                t.m_flSystemTimeInSeconds,
                t.m_flNewFrameReadyMs,
                t.m_flTotalRenderGpuMs,
            );
        }
        last = timings[..count].last().map(|t| t.m_nFrameIndex).or(last);
        std::thread::sleep(Duration::from_millis(500));
    }
    Ok(())
}
