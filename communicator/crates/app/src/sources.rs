//! Reads the sources the scheduler says are due into the store. Ported from `headset/sensor_bridge.cpp` of
//! frame-perf-overlay.

use std::path::Path;

use comm_core::layout::Layout;
use comm_core::metric::{id, SourceId, WidgetType};
use comm_core::reason::Reason;
use comm_core::scheduler::Due;
use comm_core::session::{SessionInfo, SessionTracker, PC_STREAM_APP_KEY, PC_STREAM_NAME};
use comm_core::store::MetricStore;
use comm_openvr::{FrameTiming, Hand, Vr, MAX_FRAME_TIMINGS};
use comm_render::{ProcessItem, ProcessLists};
use comm_system::hide::{built_in, HideRules, BUILT_IN_VERSION};
use comm_system::process::{Options, Row, Scanner};
use comm_system::Sensors;

use crate::frames::FrameReader;
use crate::game::{render_res, scene_app, session_counts};

pub struct Sources {
    sensors: Sensors,
    scanner: Scanner,
    options: Options,
    processes: ProcessLists,
    frames: FrameReader,
    timings: Vec<FrameTiming>,
    display: (Option<f64>, f64),
    tracker: SessionTracker,
    previous_session: i32,
    /// The game whose totals are followed, and its drops at the last read.
    counted_pid: u32,
    last_dropped: u64,
}

fn items(rows: &[Row]) -> Vec<ProcessItem> {
    rows.iter()
        .map(|r| ProcessItem {
            name: r.name.clone(),
            pid: r.pid,
            count: r.count.unsigned_abs(),
            cpu_core_pct: r.cpu_core_pct,
            rss_mib: r.rss_mib,
        })
        .collect()
}

/// How long the process lists must be, and what they sum and leave out, for `layout`'s cards.
fn process_options(layout: &Layout) -> Options {
    let mut options = Options::default();
    for widget in layout.columns.iter().flatten() {
        let max = widget.max_items as usize;
        match widget.kind {
            WidgetType::CpuItems => {
                options.cpu_max = options.cpu_max.max(max);
                options.cpu_sum_same_name |= widget.sum_same_name;
                options.cpu_hide_system |= widget.hide_system;
            }
            WidgetType::RamItems => {
                options.ram_max = options.ram_max.max(max);
                options.ram_sum_same_name |= widget.sum_same_name;
                options.ram_hide_system |= widget.hide_system;
            }
            _ => {}
        }
    }
    options
}

impl Sources {
    /// `write_hide_rules` puts the built-in rules in `hide_rules` when the file is missing or older.
    pub fn new(hide_rules: &Path, write_hide_rules: bool) -> Self {
        let rules = HideRules::new(hide_rules.to_owned());
        if write_hide_rules {
            if let Err(error) = rules.seed_or_upgrade(&built_in(), BUILT_IN_VERSION, &[]) {
                log::warn!("hide: {}: {error}", hide_rules.display());
            }
        }
        let mut scanner = Scanner::system();
        scanner.set_hide_rules(rules);
        Self {
            sensors: Sensors::discover(Path::new("/")),
            scanner,
            options: Options::default(),
            processes: ProcessLists::default(),
            frames: FrameReader::default(),
            timings: vec![FrameTiming::default(); MAX_FRAME_TIMINGS],
            display: (None, 0.0),
            tracker: SessionTracker::default(),
            previous_session: 0,
            counted_pid: 0,
            last_dropped: 0,
        }
    }

    pub fn describe(&self) -> String {
        self.sensors.describe()
    }

    pub fn processes(&self) -> &ProcessLists {
        &self.processes
    }

    pub fn set_layout(&mut self, layout: &Layout) {
        self.options = process_options(layout);
    }

    /// The game session the logs follow.
    pub fn session(&self) -> &SessionInfo {
        self.tracker.current()
    }

    /// Reads what is due. The lobby's metrics are written where the lobby is followed.
    pub fn read(&mut self, due: &[Due], vr: Option<&Vr>, store: &mut MetricStore, now: f64) {
        for &Due { source, resumed } in due {
            match source {
                SourceId::FrameTiming => self.frame_timing(vr, store, now),
                SourceId::Controllers => controllers(vr, store, now),
                SourceId::Processes => self.read_processes(store, now, resumed),
                SourceId::SceneApp => self.refresh_scene_app(vr, store, now),
                SourceId::SessionStats => self.session_stats(vr, store, now),
                _ => {
                    self.sensors.read(source, store, now, resumed);
                }
            }
        }
    }

    fn read_processes(&mut self, store: &mut MetricStore, now: f64, resumed: bool) {
        // CPU % is a difference: after a pause it starts again.
        if resumed {
            self.scanner.reset();
        }
        let lists = self.scanner.scan(now, &self.options);
        self.processes.by_cpu = items(&lists.by_cpu);
        self.processes.by_ram = items(&lists.by_ram);
        self.processes.hide_rules_error = lists.hide_rules_error;
        self.processes.generation += 1;
        if lists.scanned == 0 {
            for id in [id::PROC_SCANNED, id::PROC_VANISHED, id::PROC_SCAN_MS, id::CPU_ITEMS_ROWS, id::RAM_ITEMS_ROWS] {
                store.set_na(id, Reason::ReadFailed, now);
            }
            return;
        }
        store.set_i32(id::PROC_SCANNED, lists.scanned as i32, now);
        store.set_i32(id::PROC_VANISHED, lists.vanished as i32, now);
        store.set_f32(id::PROC_SCAN_MS, lists.scan_ms, now);
        if lists.cpu_valid {
            store.set_i32(id::CPU_ITEMS_ROWS, lists.by_cpu.len() as i32, now);
        } else {
            store.set_na(id::CPU_ITEMS_ROWS, Reason::NotSampledYet, now);
        }
        store.set_i32(id::RAM_ITEMS_ROWS, lists.by_ram.len() as i32, now);
    }

    pub fn refresh_scene_app(&mut self, vr: Option<&Vr>, store: &mut MetricStore, now: f64) {
        let Some(vr) = vr else {
            for id in [id::SCENE_APP_KEY, id::SCENE_APP_NAME, id::SCENE_PID, id::SESSION_ID, id::SESSION_START_UNIX] {
                store.set_na(id, Reason::NoSteamVr, now);
            }
            return;
        };
        let app = scene_app(vr);
        // PC streaming's scene app is the link, not the game, so its session is called that.
        let name = if app.key == PC_STREAM_APP_KEY { PC_STREAM_NAME } else { &app.name };
        let before = self.tracker.current().id;
        if self.tracker.update(&app.key, name, crate::clock::unix()) {
            let s = self.tracker.current();
            let how = if s.id == self.previous_session { "resumed" } else { "new" };
            log::info!("session: {how} session {}: {} ({})", s.id, s.app_key, s.app_name);
            self.previous_session = before;
        }
        self.store_session(store, now);
        store.set_i32(id::SCENE_PID, app.pid as i32, now);
        for (id, value) in [(id::SCENE_APP_KEY, &app.key), (id::SCENE_APP_NAME, &app.name)] {
            if value.is_empty() {
                store.set_na(id, Reason::NotConnected, now);
            } else {
                store.set_text(id, value, now);
            }
        }
    }

    fn store_session(&self, store: &mut MetricStore, now: f64) {
        let s = self.tracker.current();
        if s.id == 0 {
            store.set_na(id::SESSION_ID, Reason::NotConnected, now);
            store.set_na(id::SESSION_START_UNIX, Reason::NotConnected, now);
            return;
        }
        store.set_i32(id::SESSION_ID, s.id, now);
        store.set_i32(id::SESSION_START_UNIX, s.start_unix as i32, now);
    }

    /// Ends a session whose app has been gone for a minute.
    pub fn expire_session(&mut self, store: &mut MetricStore, now: f64) {
        if self.tracker.expire(crate::clock::unix()) {
            self.previous_session = 0;
            self.store_session(store, now);
        }
    }

    /// From SteamVR's running totals. A PC stream has none: all of it is reprojected.
    fn session_stats(&mut self, vr: Option<&Vr>, store: &mut MetricStore, now: f64) {
        match vr.and_then(render_res) {
            Some(res) => {
                store.set_f32(id::RENDER_W, res.width, now);
                store.set_f32(id::RENDER_H, res.height, now);
                store.set_f32(id::RENDER_VR_PCT, res.vr_pct, now);
                store.set_f32(id::RENDER_GAME_PCT, res.game_pct, now);
            }
            None => {
                let why = if vr.is_some() { Reason::NotConnected } else { Reason::NoSteamVr };
                for id in [id::RENDER_W, id::RENDER_H, id::RENDER_VR_PCT, id::RENDER_GAME_PCT] {
                    store.set_na(id, why, now);
                }
            }
        }
        let ids = [id::SESSION_REPROJ_PCT, id::SESSION_DROPPED, id::SESSION_DROP_RECENT, id::SESSION_SECONDS];
        let Some(vr) = vr else {
            for id in ids {
                store.set_na(id, Reason::NoSteamVr, now);
            }
            return;
        };
        let mut counts = session_counts(vr);
        if counts.pid != 0 && scene_app(vr).key == PC_STREAM_APP_KEY {
            counts.pid = 0;
        }
        if counts.pid == 0 {
            self.counted_pid = 0;
            for id in ids {
                store.set_na(id, Reason::NotConnected, now);
            }
            return;
        }
        // A new game: nothing was dropped "recently" by the one before.
        if counts.pid != self.counted_pid {
            self.counted_pid = counts.pid;
            self.last_dropped = counts.dropped;
        }
        let reprojected =
            if counts.presents > 0 { 100.0 * counts.reprojected as f64 / counts.presents as f64 } else { 0.0 };
        store.set_f32(id::SESSION_REPROJ_PCT, reprojected, now);
        store.set_i32(id::SESSION_DROPPED, i32::try_from(counts.dropped).unwrap_or(i32::MAX), now);
        store.set_enum(id::SESSION_DROP_RECENT, u32::from(counts.dropped > self.last_dropped), now);
        self.last_dropped = counts.dropped;
        let s = self.tracker.current();
        if s.id != 0 && s.left_unix == 0 && s.start_unix > 0 {
            let seconds = (crate::clock::unix() - s.start_unix).clamp(0, i64::from(i32::MAX));
            store.set_i32(id::SESSION_SECONDS, seconds as i32, now);
        } else {
            store.set_na(id::SESSION_SECONDS, Reason::NotSampledYet, now);
        }
    }

    fn frame_timing(&mut self, vr: Option<&Vr>, store: &mut MetricStore, now: f64) {
        let ids = [
            id::FRAME_APP_FPS,
            id::FRAME_DISPLAY_HZ,
            id::FRAME_GPU_MS,
            id::FRAME_CPU_MS,
            id::FRAME_GPU_MAX_MS,
            id::FRAME_CPU_MAX_MS,
            id::FRAME_REPROJECTED_PCT,
            id::FRAME_DROPPED,
            id::FRAME_THROTTLED,
            id::FRAME_COUNT,
            id::GPU_BUSY_PCT,
        ];
        let stats = vr.map(|vr| {
            if self.display.0.is_none_or(|at| now - at > 5.0) {
                self.display = (Some(now), vr.display_hz().map_or(0.0, f64::from));
            }
            let count = vr.frame_timings(&mut self.timings);
            self.frames.read(&self.timings[..count], self.display.1)
        });
        let Some(f) = stats.filter(|f| f.valid) else {
            let why = if vr.is_some() { Reason::NoFrames } else { Reason::NoSteamVr };
            for id in ids {
                store.set_na(id, why, now);
            }
            return;
        };
        store.set_f32_or(id::FRAME_APP_FPS, f.app_fps, now, Reason::NoFrames);
        store.set_f32(id::FRAME_DISPLAY_HZ, if f.display_hz > 0.0 { f.display_hz } else { f64::NAN }, now);
        store.set_f32(id::FRAME_REPROJECTED_PCT, f.reprojected_pct, now);
        store.set_i32(id::FRAME_DROPPED, f.dropped as i32, now);
        store.set_enum(id::FRAME_THROTTLED, f.throttled, now);
        store.set_i32(id::FRAME_COUNT, f.frames as i32, now);
        let timed = |value: f64| if f.have_times { value } else { f64::NAN };
        for (id, value) in [
            (id::FRAME_GPU_MS, f.gpu_ms),
            (id::FRAME_CPU_MS, f.cpu_ms),
            (id::FRAME_GPU_MAX_MS, f.gpu_max_ms),
            (id::FRAME_CPU_MAX_MS, f.cpu_max_ms),
            (id::GPU_BUSY_PCT, f.gpu_busy_pct),
        ] {
            store.set_f32_or(id, timed(value), now, Reason::NoFrames);
        }
    }
}

fn controllers(vr: Option<&Vr>, store: &mut MetricStore, now: f64) {
    for (hand, pct, charging) in [
        (Hand::Left, id::CTRL_LEFT_PCT, id::CTRL_LEFT_CHARGING),
        (Hand::Right, id::CTRL_RIGHT_PCT, id::CTRL_RIGHT_CHARGING),
    ] {
        let Some((vr, device)) = vr.and_then(|vr| Some((vr, vr.controller(hand)?))) else {
            let why = if vr.is_some() { Reason::NotConnected } else { Reason::NoSteamVr };
            store.set_na(pct, why, now);
            store.set_na(charging, why, now);
            continue;
        };
        let battery = vr.battery(device).map_or(f64::NAN, |b| (f64::from(b) * 100.0).clamp(0.0, 100.0));
        store.set_f32(pct, battery, now);
        store.set_enum(charging, u32::from(vr.charging(device)), now);
    }
}
