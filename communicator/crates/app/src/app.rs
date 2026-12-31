//! The running app's state, and what a change of the settings or the layout reaches.

use std::sync::mpsc::Sender;

use comm_core::layout::Layout;
use comm_core::scheduler::Scheduler;
use comm_core::store::MetricStore;
use comm_core::text::ENGLISH;
use comm_dashboard::model::{LobbyView, View};
use comm_dashboard::{CommitOutcome, Dashboard, HEIGHT, WIDTH};
use comm_panel::authority::{try_set_layout, Outcome};
use comm_panel::config::{Config, ConfigWatcher};
use comm_panel::detached::Grab;
use comm_panel::paths;
use comm_panel::profiles::ProfileStore;
use comm_render::{Fonts, GridRenderer, WidgetContext};
use comm_system::logs::service::SessionService;

use crate::autostart::Switch;
use crate::dictate::Dictation;
use crate::link::Link;
use crate::recording::Recording;
use crate::screen::Screen;
use crate::sources::Sources;
use crate::updates::Updates;
use crate::wake::Wake;

/// What SteamVR's keyboard is open for.
pub enum Keyboard {
    /// A profile's new name.
    Rename(String),
    Invite,
    Name,
}

pub struct App {
    pub config: Config,
    pub watcher: ConfigWatcher,
    pub store: MetricStore,
    pub scheduler: Scheduler,
    pub sources: Sources,
    pub logs: SessionService,
    pub fonts: Fonts,
    pub renderer: GridRenderer,
    pub dashboard: Dashboard,
    pub profiles: ProfileStore,
    pub profile_status: String,
    pub keyboard: Option<Keyboard>,
    pub autostart: Switch,
    pub updates: Updates,
    pub link: Link,
    pub lobby: LobbyView,
    /// Set while connected to SteamVR.
    pub screen: Option<Screen>,
    pub grab: Grab,
    /// The panel's button the laser is on.
    pub menu_hover: Option<comm_render::Press>,
    pub recording: Option<Recording>,
    pub dictation: Dictation,
    /// Wakes the main loop from another thread.
    pub wake: Sender<Wake>,
    /// The headset is off the head.
    pub away: bool,
    /// The dashboard tab needs drawing.
    pub tab_dirty: bool,
    /// When the panel is drawn next.
    pub next_panel: f64,
    pub quit: bool,
}

/// How often the panel is redrawn, in seconds.
pub fn update_interval(config: &Config) -> f64 {
    f64::from(config.update_interval_ms.max(100)) / 1000.0
}

impl App {
    pub fn new(mut watcher: ConfigWatcher, wake: Sender<Wake>) -> anyhow::Result<App> {
        let mut config = watcher.load_initial();
        if !config.layout_in_file && !watcher.last_load_failed() {
            // Written out so it can be edited.
            if let Err(error) = watcher.save(&config) {
                log::warn!("config: not written: {error}");
            }
        }
        // Out of the lobby until asked: the microphone does not open by itself.
        if config.lobby.enabled != config.lobby.auto_join {
            config.lobby.enabled = config.lobby.auto_join;
            if let Err(error) = watcher.save(&config) {
                log::warn!("config: not saved: {error}");
            }
        }
        let fonts = Fonts::load(&config.font, &config.font_bold);
        // Everything the app keeps sits beside the config file.
        let dir = watcher.path().parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(".".as_ref()).to_owned();
        let mut renderer = GridRenderer::new();
        renderer.set_layout(&config.layout);
        let mut profiles = ProfileStore::new(dir.join("profiles"));
        let mut warnings = Vec::new();
        profiles.load(&mut warnings);
        for warning in warnings {
            log::warn!("profiles: {warning}");
        }
        let mut app = App {
            sources: Sources::new(&dir.join("hide_rules.json"), true),
            logs: SessionService::new(paths::state_dir()),
            store: MetricStore::new(),
            scheduler: Scheduler::default(),
            fonts,
            renderer,
            dashboard: Dashboard::new()?,
            profiles,
            profile_status: String::new(),
            keyboard: None,
            autostart: Switch::new(),
            updates: Updates::new(wake.clone()),
            link: Link::new(wake.clone(), dir.clone())?,
            dictation: Dictation::default(),
            wake,
            lobby: LobbyView::default(),
            screen: None,
            grab: Grab::default(),
            menu_hover: None,
            recording: None,
            away: false,
            tab_dirty: true,
            next_panel: 0.0,
            quit: false,
            config: std::mem::take(&mut config),
            watcher,
        };
        app.apply_layout();
        let now = crate::clock::now();
        app.logs.start(app.config.crash_recorder, &mut app.store, now);
        app.apply_log_settings(now);
        Ok(app)
    }

    pub fn save_config(&mut self) {
        // Through the watcher, which keeps an unreadable file as `.bad` instead of overwriting it.
        if let Err(error) = self.watcher.save(&self.config) {
            log::warn!("config: not saved: {error}");
        }
    }

    /// The layout reaches the renderer, the scheduler and the process lists: a widget that is off reads nothing.
    fn apply_layout(&mut self) {
        self.renderer.set_layout(&self.config.layout);
        self.scheduler.set_enabled_widgets(&self.config.layout.enabled());
        self.sources.set_layout(&self.config.layout);
        self.scheduler.set_update_interval(update_interval(&self.config));
        self.logs.set_update_interval(update_interval(&self.config));
    }

    /// Session Record and Crash Record follow the config at once.
    pub fn apply_log_settings(&mut self, now: f64) {
        if self.config.session_logs != self.logs.session_logs() {
            self.logs.set_session_logs(self.config.session_logs);
            if self.config.session_logs {
                self.refresh_scene_app(now);
            }
        }
        if self.config.crash_recorder != self.logs.crash_recorder_on() {
            self.logs.set_crash_recorder(self.config.crash_recorder);
        }
        self.scheduler.set_pinned(self.logs.pinned_sources());
    }

    pub fn refresh_scene_app(&mut self, now: f64) {
        let vr = self.screen.as_ref().map(Screen::vr);
        self.sources.refresh_scene_app(vr, &mut self.store, now);
    }

    /// Everything that follows from the config, after it changed.
    pub fn apply_config(&mut self, now: f64) {
        self.apply_layout();
        self.apply_log_settings(now);
        if let Some(screen) = &mut self.screen {
            screen.apply_config(&self.config, now);
        }
        self.apply_lobby();
        self.renderer.set_transparent(self.config.transparent);
        self.next_panel = self.next_panel.min(now);
        self.tab_dirty = true;
    }

    /// The lobby's settings, with the microphone also off while the headset is put down.
    pub fn apply_lobby(&mut self) {
        let mut lobby = self.config.lobby.clone();
        lobby.muted |= self.away && self.config.mute_when_away;
        self.link.apply(&lobby);
    }

    /// The one way the running app changes its layout.
    pub fn set_layout(&mut self, base: u32, layout: &Layout) -> Result<(), String> {
        let watcher = &mut self.watcher;
        match try_set_layout(&mut self.config, base, layout, |config| watcher.save(config)) {
            Outcome::Applied(_) => {
                self.apply_layout();
                self.next_panel = 0.0;
                self.tab_dirty = true;
                Ok(())
            }
            Outcome::Stale => Err("the layout changed meanwhile".into()),
            Outcome::SaveFailed(error) => Err(error),
        }
    }

    /// An edit the layout editor finished goes through the compare-and-set.
    pub fn take_layout_edit(&mut self) {
        let Some((base, edited)) = self.dashboard.take_layout_commit() else { return };
        let stale = base != self.config.layout.version;
        let outcome = match self.set_layout(base, &edited) {
            Ok(()) => CommitOutcome::Applied,
            Err(_) if stale => CommitOutcome::Stale,
            Err(_) => CommitOutcome::Failed,
        };
        self.dashboard.layout_commit_result(outcome);
        self.tab_dirty = true;
    }

    pub fn widget_context<'a>(
        config: &Config,
        store: &'a MetricStore,
        sources: &'a Sources,
        now: f64,
    ) -> WidgetContext<'a> {
        let mut ctx = WidgetContext::new(store);
        ctx.processes = Some(sources.processes());
        if config.warning_colors {
            ctx.thresholds = config.thresholds;
        } else {
            ctx.thresholds = crate::quiet::no_warnings();
        }
        ctx.now = now;
        ctx.graph_seconds = config.graph_seconds;
        ctx.clock_format = config.clock_format;
        ctx
    }

    /// Draws the panel; the picture is uploaded only when something in it changed.
    pub fn draw_panel(&mut self, now: f64) {
        let card = self.recording_card(now).unwrap_or_else(|| self.logs.card(now, &ENGLISH));
        self.renderer.set_overlay(&card);
        let ctx = Self::widget_context(&self.config, &self.store, &self.sources, now);
        match self.renderer.render(&self.fonts, &ctx) {
            Ok(true) => {}
            Ok(false) => return,
            Err(error) => {
                log::warn!("panel: not drawn: {error}");
                return;
            }
        }
        let geometry = self.renderer.geometry();
        let (width, height) = (geometry.texture_width as u32, geometry.texture_height as u32);
        let columns = self.config.layout.columns.len().max(1) as u32;
        if let Some(screen) = &mut self.screen {
            self.renderer.with_premultiplied(|pixels| screen.submit_panel(pixels, width, height, columns));
        }
    }

    pub fn draw_tab(&mut self, now: f64) {
        let profiles = self.profiles_view();
        let ctx = Self::widget_context(&self.config, &self.store, &self.sources, now);
        let view = View {
            config: &self.config,
            autostart: self.autostart.status(),
            update: self.updates.status(),
            profiles: &profiles,
            logs: &self.logs.state,
            lobby: &self.lobby,
            preview: Some((&ctx, Some(&self.renderer))),
        };
        if let Err(error) = self.dashboard.render(&self.fonts, &view) {
            log::warn!("tab: not drawn: {error}");
            return;
        }
        if let Some(screen) = &mut self.screen {
            screen.submit_settings(self.dashboard.rgba());
        }
    }

    /// The texture sizes the overlays start with.
    pub fn sizes(&self) -> ((u32, u32), (u32, u32)) {
        let g = self.renderer.geometry();
        ((g.texture_width as u32, g.texture_height as u32), (WIDTH as u32, HEIGHT as u32))
    }
}
