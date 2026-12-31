//! Running as the overlay. Ported from `runOverlay` of frame-perf-overlay's `headset/main.cpp`.
//!
//! The loop sleeps until the earliest of: the 2 Hz tick (SteamVR's events, the config, who is looking), the sources
//! and the panel at their intervals, the pointer while the tab shows, the wrist fade, and the avatar's 30 Hz while
//! the friend is there. Signals and the lobby wake it early.

use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::Duration;

use comm_core::metric::SourceId;
use comm_core::scheduler::Demand;
use comm_dashboard::thumbnail;
use comm_dashboard::{Action, Page, HEIGHT};
use comm_openvr::{ActivityLevel, DEVICE_INVALID};
use comm_panel::config::Attachment;
use comm_panel::detached::LaserPass;
use comm_panel::paths;
use signal_hook::consts::{SIGINT, SIGTERM, SIGUSR1, SIGUSR2};

use crate::app::{update_interval, App};
use crate::clock;
use crate::link::POSE_EVERY_S;
use crate::screen::{Pointer, Polled, Screen};
use crate::wake::Wake;

const TICK_S: f64 = 0.5;
const POINTER_S: f64 = 0.05;
const POINTER_IDLE_S: f64 = 0.1;
/// The pointer counts as in use this long after its last event.
const POINTER_HOLD_S: f64 = 3.0;
const AUTOSTART_EVERY_S: f64 = 3.0;
/// A placement check is made this early if the loop is awake anyway.
const COALESCE_S: f64 = 0.02;
const GRAB_S: f64 = 1.0 / 60.0;
/// The panel is redrawn early for the lobby card, but not more often than this.
const SOON_S: f64 = 0.1;
const RETRY_CONNECT_S: f64 = 3.0;
const THUMBNAIL_PX: u32 = 256;

#[derive(Debug, PartialEq, Eq)]
pub enum Exit {
    /// Asked to by the player: systemd does not start it again.
    Quit,
    /// SteamVR is going, or a signal.
    Stopped,
    /// A new version is in place.
    Restart,
}

struct Loop {
    wake: Receiver<Wake>,
    exit: Option<Exit>,
    next_tick: f64,
    next_pose: f64,
    drawn_panel: f64,
    tab_visible: bool,
    tab_was_visible: bool,
    autostart_at: f64,
    pointer_at: f64,
    logs_revision: u64,
    panel_was_shown: bool,
    dump: bool,
}

pub fn run(app: &mut App, wake: Receiver<Wake>) -> Exit {
    let mut state = Loop {
        wake,
        exit: None,
        next_tick: 0.0,
        next_pose: 0.0,
        drawn_panel: 0.0,
        tab_visible: false,
        tab_was_visible: false,
        autostart_at: 0.0,
        pointer_at: -1e9,
        logs_revision: u64::MAX,
        panel_was_shown: false,
        dump: false,
    };
    if !state.connect(app) {
        return finish(app, state.exit.unwrap_or(Exit::Stopped));
    }
    let now = clock::now();
    if app.config.session_logs {
        app.refresh_scene_app(now);
    }
    app.apply_config(now);
    if let Some(screen) = &mut app.screen {
        match thumbnail::render(&app.fonts, THUMBNAIL_PX as i32, None) {
            Ok(rgba) => screen.submit_thumbnail(&rgba, THUMBNAIL_PX),
            Err(error) => log::warn!("tab: no icon: {error}"),
        }
    }
    while state.exit.is_none() && !app.quit {
        state.pass(app);
        let asleep = state.sleep_for(app);
        state.receive(app, asleep);
    }
    let exit = if app.quit { Exit::Quit } else { state.exit.unwrap_or(Exit::Stopped) };
    finish(app, exit)
}

fn finish(app: &mut App, exit: Exit) -> Exit {
    app.logs.shutdown();
    app.link.stop();
    app.screen = None;
    log::info!("stopped");
    exit
}

impl Loop {
    /// Waits for SteamVR. False if told to stop first.
    fn connect(&mut self, app: &mut App) -> bool {
        let mut said = String::new();
        while self.exit.is_none() && !app.quit {
            let (panel, tab) = app.sizes();
            let message = match Screen::connect(panel, tab) {
                Ok(Some(screen)) => {
                    log::info!("vr: connected to SteamVR");
                    app.screen = Some(screen);
                    return true;
                }
                Ok(None) => "SteamVR is not running; waiting".to_owned(),
                Err(error) => format!("connecting failed: {error:#}"),
            };
            if message != said {
                log::info!("vr: {message}");
                said = message;
            }
            let until = clock::now() + RETRY_CONNECT_S;
            while self.exit.is_none() && !app.quit && clock::now() < until {
                self.receive(app, until - clock::now());
                self.write_dump(app);
            }
        }
        false
    }

    /// Sleeps up to `seconds`, then takes everything that has arrived.
    fn receive(&mut self, app: &mut App, seconds: f64) {
        let first = match self.wake.recv_timeout(Duration::from_secs_f64(seconds.clamp(0.0, 60.0))) {
            Ok(wake) => Some(wake),
            Err(RecvTimeoutError::Timeout) => None,
            // Every sender is gone, which the app holding them rules out.
            Err(RecvTimeoutError::Disconnected) => {
                self.exit = Some(Exit::Stopped);
                None
            }
        };
        let rest: Vec<Wake> = self.wake.try_iter().collect();
        for wake in first.into_iter().chain(rest) {
            let now = clock::now();
            match wake {
                Wake::Signal(SIGTERM | SIGINT) => self.exit = Some(Exit::Stopped),
                Wake::Signal(SIGUSR1) => {
                    app.act(Action::Show(!app.config.visible), now);
                    log::info!("startup: asked to show or hide the panel");
                }
                Wake::Signal(SIGUSR2) => self.dump = true,
                Wake::Signal(_) => {}
                Wake::Mcp(request) => app.mcp(request, now),
                Wake::Dictation(done) => app.dictated(done, now),
                Wake::Lobby(generation, event) => app.link.event(generation, event, now),
                Wake::Update(done) => {
                    if app.updates.done(done) {
                        self.exit = Some(Exit::Restart);
                    }
                    app.tab_dirty = true;
                }
            }
        }
    }

    fn pass(&mut self, app: &mut App) {
        let now = clock::now();
        if let Some(screen) = &mut app.screen {
            if now >= screen.next_placement_at() - COALESCE_S {
                screen.update_placement(&app.config, now);
            }
        }
        let tick = now >= self.next_tick;
        if tick {
            self.next_tick = now + TICK_S;
            if app.watcher.reload_if_changed(&mut app.config) {
                app.fonts.reload(&app.config.font, &app.config.font_bold);
                app.renderer.invalidate();
                app.apply_config(now);
            }
            app.updates.tick(app.config.update_check, now);
        }
        let polled = match &mut app.screen {
            Some(screen) if tick || self.tab_visible || screen.panel_interactive() => {
                screen.poll(tick || screen.panel_interactive(), f64::from(HEIGHT))
            }
            _ => Polled::default(),
        };
        if polled.quit {
            self.exit = Some(Exit::Stopped);
            return;
        }
        if polled.close {
            app.quit = true;
            return;
        }
        if tick && app.screen.as_ref().is_some_and(|s| !s.steamvr_alive()) {
            log::info!("vr: vrserver is gone");
            self.exit = Some(Exit::Stopped);
            return;
        }
        if polled.scene_changed {
            if app.config.session_logs {
                app.refresh_scene_app(now);
            } else {
                app.scheduler.request_read(SourceId::SceneApp);
            }
        }
        if let Some(text) = &polled.keyboard {
            app.typed(text, now);
        }
        if polled.keyboard_closed {
            app.keyboard = None;
        }
        let mut changed = self.pointer(app, &polled.pointer, now);
        changed |= app.menu_pointer(&polled.panel, now);
        if app.quit {
            return;
        }
        self.grab(app, &polled, changed);
        if tick {
            self.look(app, now);
        }
        self.lobby(app, now);
        if app.screen.as_ref().is_some_and(|s| !s.panel_interactive()) {
            app.menu_hover = None;
        }
        app.refresh_menu(now);
        app.step_recording(now);
        let adjusting = self.tab_visible && matches!(app.dashboard.page(), Page::Placement | Page::Layout);
        if let Some(screen) = &mut app.screen {
            screen.set_preview(adjusting || app.recording.is_some(), now);
        }
        if self.tab_visible && (app.tab_dirty || !self.tab_was_visible) {
            app.tab_dirty = false;
            app.draw_tab(now);
        }
        self.tab_was_visible = self.tab_visible;
        self.read(app);
        self.panel(app);
        self.write_dump(app);
    }

    /// The laser on the tab. True if a setting changed.
    fn pointer(&mut self, app: &mut App, events: &[Pointer], now: f64) -> bool {
        let mut changed = false;
        for &event in events {
            self.pointer_at = now;
            match event {
                Pointer::Move { x, y } => app.tab_dirty |= app.dashboard.pointer_move(x, y),
                Pointer::Scroll { dy } => app.tab_dirty |= app.dashboard.scroll(dy),
                Pointer::Down { x, y } => {
                    if let Some(action) = app.dashboard.pointer_down(x, y, now) {
                        changed |= app.act(action, now);
                    }
                    app.tab_dirty = true;
                }
                Pointer::Up { x, y } => app.tab_dirty |= app.dashboard.pointer_up(x, y),
                Pointer::Leave => app.tab_dirty |= app.dashboard.pointer_leave(),
            }
            app.take_layout_edit();
        }
        changed
    }

    /// A press on the panel grabs it; it follows the laser until released, or until the dashboard closes, a setting
    /// moves it, or the laser goes to the other controller.
    fn grab(&mut self, app: &mut App, polled: &Polled, changed: bool) {
        let App { screen: Some(screen), grab, config, .. } = app else { return };
        let detached = config.attachment == Attachment::Detached;
        let laser_device =
            grab.active().then(|| screen.vr().dashboard_pointer()).filter(|device| *device != DEVICE_INVALID);
        let pass = LaserPass {
            inputs: &polled.grab,
            end: polled.dashboard_closed || changed,
            interactive: screen.panel_interactive() && detached,
            laser_device,
        };
        let step = grab.step(pass, |device| screen.vr().device_pose(device), &mut config.detached_pose);
        if polled.dashboard_closed {
            screen.set_panel_interactive(false);
        }
        if step.moved && detached {
            screen.show_in_room(&config.detached_pose);
        }
        if step.released {
            self.released(app);
        }
    }

    fn released(&mut self, app: &mut App) {
        if let Some(screen) = &mut app.screen {
            screen.apply_config(&app.config, clock::now());
        }
        app.save_config();
        app.tab_dirty = true;
    }

    /// The 2 Hz look around: the tab, the grab, and whether anyone is looking.
    fn look(&mut self, app: &mut App, now: f64) {
        app.tab_dirty |= app.dashboard.tick(now);
        app.tab_dirty |= app.autostart.poll();
        let away = app.screen.as_ref().is_some_and(|s| s.vr().hmd_activity() == ActivityLevel::Standby);
        if away != app.away {
            app.away = away;
            app.apply_lobby();
        }
        let Some((open, visible, activity)) = app.screen.as_ref().map(|screen| {
            let (open, visible) = screen.tab_visibility();
            (open, visible, screen.vr().hmd_activity())
        }) else {
            return;
        };
        if self.tab_visible && !visible {
            app.tab_dirty |= app.dashboard.pointer_leave();
        }
        self.tab_visible = visible;
        // In the room but never placed: put in front once the headset is tracked.
        if !app.config.detached_pose.valid && app.apply_detached(None) {
            app.save_config();
            app.apply_config(now);
        }
        let interactive = open
            && app.config.attachment == Attachment::Detached
            && app.config.visible
            && app.config.detached_pose.valid;
        if !interactive && app.grab.active() {
            app.grab = Default::default();
            self.released(app);
        }
        if let Some(screen) = &mut app.screen {
            screen.set_panel_interactive(interactive);
        }
        if app.logs.state.revision != self.logs_revision {
            self.logs_revision = app.logs.state.revision;
            app.tab_dirty = true;
        }
        if visible && (!self.tab_was_visible || now - self.autostart_at >= AUTOSTART_EVERY_S) {
            self.autostart_at = now;
            app.tab_dirty |= app.autostart.refresh();
        }
        // With Session Record on, the reads go on while the wrist fade hides the panel, so a game's log stays whole.
        let shown = app.screen.as_ref().is_some_and(Screen::panel_shown);
        let demand = Demand {
            hud_shown: if app.config.session_logs { app.config.visible } else { shown },
            hmd_in_use: activity != ActivityLevel::Standby,
            editor_open: visible,
            record: app.logs.recording(),
        };
        let before = app.scheduler.demand();
        // Shown again, or the headset back from standby: fresh pixels now.
        if demand.hud_shown && demand.hmd_in_use && !(before.hud_shown && before.hmd_in_use) {
            app.next_panel = app.next_panel.min(now);
        }
        app.scheduler.set_demand(demand);
    }

    /// The avatar, and the lobby's state for the tab and the card.
    fn lobby(&mut self, app: &mut App, now: f64) {
        if app.link.connected() && now >= self.next_pose {
            self.next_pose = now + POSE_EVERY_S;
            if let Some(screen) = &app.screen {
                app.link.send_pose(screen.vr());
            }
        }
        let view = app.link.view(now);
        if view != app.lobby {
            app.next_panel = app.next_panel.min(self.drawn_panel + SOON_S);
            app.lobby = view;
            app.tab_dirty = true;
        }
        app.link.store(&app.lobby, app.config.lobby.muted, &mut app.store, now);
    }

    fn read(&mut self, app: &mut App) {
        let now = clock::now();
        let due = app.scheduler.take_due(now);
        let vr = app.screen.as_ref().map(Screen::vr);
        app.sources.read(&due, vr, &mut app.store, now);
        app.sources.expire_session(&mut app.store, now);
        let looking = app.scheduler.demand().looking();
        app.logs.tick(now, clock::unix(), looking, app.sources.session(), &app.store);
    }

    fn panel(&mut self, app: &mut App) {
        let now = clock::now();
        let mut shown = app.scheduler.demand().hud_shown;
        if app.config.session_logs {
            shown = app.screen.as_ref().is_some_and(Screen::panel_shown);
            if shown && !self.panel_was_shown {
                app.next_panel = app.next_panel.min(now);
            }
        }
        self.panel_was_shown = shown;
        if app.recording.is_some() {
            app.next_panel = app.next_panel.min(self.drawn_panel + SOON_S);
            shown = true;
        }
        if now < app.next_panel {
            return;
        }
        if shown && app.scheduler.demand().hmd_in_use {
            self.drawn_panel = now;
            app.draw_panel(now);
        }
        // No catching up after a delay.
        app.next_panel = (app.next_panel + update_interval(&app.config)).max(now);
    }

    fn sleep_for(&self, app: &App) -> f64 {
        let now = clock::now();
        let mut until = self.next_tick.min(app.scheduler.next_due(now));
        if app.scheduler.demand().hud_shown {
            until = until.min(app.next_panel);
        }
        if self.tab_visible {
            let in_use = now - self.pointer_at < POINTER_HOLD_S;
            until = until.min(now + if in_use { POINTER_S } else { POINTER_IDLE_S });
        }
        if let Some(screen) = &app.screen {
            until = until.min(screen.next_placement_at());
            if screen.panel_interactive() {
                until = until.min(now + if app.grab.active() { GRAB_S } else { POINTER_S });
            }
        }
        // The countdown is redrawn and ends on time.
        if app.recording.is_some() {
            until = until.min(now + SOON_S).min(app.next_panel.max(now + POINTER_S));
        }
        if app.link.connected() {
            until = until.min(self.next_pose);
        }
        until - now
    }

    fn write_dump(&mut self, app: &App) {
        if !std::mem::take(&mut self.dump) {
            return;
        }
        let now = clock::now();
        let text = format!(
            "frame-communicator {} debug dump, pid {}\ndashboard tab visible: {}\nlobby: {:?}\n\n{}\n{}\n{}",
            crate::updates::VERSION,
            std::process::id(),
            self.tab_visible,
            app.lobby.state,
            app.scheduler.dump(now),
            app.store.dump(now),
            app.sources.describe(),
        );
        let path = paths::debug_dump_path();
        let temporary = path.with_extension("tmp");
        if let Err(error) = std::fs::write(&temporary, text).and_then(|()| std::fs::rename(&temporary, &path)) {
            log::warn!("debug: {}: {error}", path.display());
        }
    }
}
