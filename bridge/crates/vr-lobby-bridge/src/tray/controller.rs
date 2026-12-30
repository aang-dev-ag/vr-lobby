//! What the tray does. Nothing here draws: it takes [`Command`]s and says what to show, as a
//! [`View`].

use std::path::Path;
use std::sync::{Arc, mpsc};
use std::time::{Duration, SystemTime};

use tokio::time::Instant;

use anyhow::{Result, anyhow};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use vr_lobby_bridge_proto::video::{StreamState, VideoSource};

use super::Ui;
use crate::app::{Badge, Overrides, Reloaded, Service, Status};
use crate::config::{Config, Role, template};
use crate::config_store::write_atomic;
use crate::endpoint::discovery::{self, Found};
use crate::instance::{Instance, Signal};
use crate::paths::Paths;
use crate::security;
use crate::video::{Forwarder, sidecar};
use crate::{autostart, platform, update};

const TITLE: &str = "VR lobby bridge";
const TICK: Duration = Duration::from_secs(1);
const BROWSE: Duration = Duration::from_secs(3);

/// When releases are looked for and installed without being asked.
#[derive(Debug, Clone, Copy)]
pub struct Schedule {
    /// From one look to the next.
    pub every: Duration,
    /// Until the first look after a failed one; doubled with each failure, up to `every`. The
    /// same after an install or a restart that failed.
    pub retry: Duration,
    /// How long the bridge must have been out of use before an update interrupts it, so that a
    /// page that is loading again does not count as gone.
    pub quiet: Duration,
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            every: Duration::from_secs(15 * 60),
            retry: Duration::from_secs(60),
            quiet: Duration::from_secs(60),
        }
    }
}

impl Schedule {
    fn back_off(&self, failures: u32) -> Duration {
        let doubled = 2u32.saturating_pow(failures.saturating_sub(1));
        self.retry.saturating_mul(doubled).min(self.every)
    }
}

/// Where newer versions come from. Both calls block.
pub trait Releases: Send + Sync {
    fn check(&self) -> Result<update::Check>;
    fn install(&self) -> Result<update::Outcome>;
    /// Whether this build can install at all.
    fn installs(&self) -> bool;
}

struct GitHub;

impl Releases for GitHub {
    fn check(&self) -> Result<update::Check> {
        update::check()
    }

    fn install(&self) -> Result<update::Outcome> {
        update::install()
    }

    fn installs(&self) -> bool {
        update::can_install()
    }
}

#[derive(Debug)]
pub enum Command {
    OpenConfig,
    Reload,
    /// The link for one of [`View::pairing`].
    CopyPairingLink(usize),
    CopyEndpointUrl,
    /// The address of one of [`View::endpoints`].
    CopyFound(usize),
    FindEndpoints,
    /// Start or stop one of [`View::video`].
    ToggleVideo(usize),
    /// Pair with the host of one of [`View::video`].
    PairVideo(usize),
    PairingPin(String),
    /// Something the bridge has to tell the owner on the desktop, in its own words.
    Say(String),
    PairingDone(Result<(), String>),
    OpenLogs,
    CheckForUpdates,
    ToggleAutostart,
    Restart,
    Quit,
    /// The system ends the session: stop, then say so.
    EndSession(mpsc::SyncSender<()>),
    Found(Vec<Found>),
    /// The answer to a look for updates; `asked` when the user clicked for it.
    Checked {
        found: Result<update::Check, String>,
        asked: bool,
    },
    /// How an install ended; `asked` when the user clicked for it.
    Installed {
        done: Result<update::Outcome, String>,
        asked: bool,
    },
}

impl Command {
    /// The command of a menu entry's id.
    pub fn of_menu(id: &str) -> Option<Self> {
        let indexed = |prefix: &str| id.strip_prefix(prefix)?.parse::<usize>().ok();
        Some(match id {
            "open-config" => Self::OpenConfig,
            "reload" => Self::Reload,
            "copy-endpoint" => Self::CopyEndpointUrl,
            "find-endpoints" => Self::FindEndpoints,
            "logs" => Self::OpenLogs,
            "update" => Self::CheckForUpdates,
            "autostart" => Self::ToggleAutostart,
            "restart" => Self::Restart,
            "quit" => Self::Quit,
            _ => indexed("pair:")
                .map(Self::CopyPairingLink)
                .or_else(|| indexed("found:").map(Self::CopyFound))
                .or_else(|| indexed("video:").map(Self::ToggleVideo))
                .or_else(|| indexed("video-pair:").map(Self::PairVideo))?,
        })
    }
}

/// Everything the menu and the icon show.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct View {
    pub badge: Badge,
    pub status: String,
    /// The lobby pages a pairing link can be copied for; none on an endpoint.
    pub pairing: Vec<String>,
    /// Whether there is an endpoint address to copy.
    pub endpoint: bool,
    /// Endpoints heard on the network, `name — address`; a node's.
    pub endpoints: Vec<String>,
    pub node: bool,
    /// The video sources, `label — what it does`.
    pub video: Vec<String>,
    /// The newer version that can be installed.
    pub update: Option<String>,
    /// Why that version is not installed yet.
    pub update_waits: Option<String>,
    pub autostart: bool,
}

/// What the tray asks of the system around it.
pub trait Desktop: Send {
    fn notify(&self, body: &str);
    fn copy(&self, text: &str) -> Result<()>;
    fn open_editor(&self, path: &Path) -> Result<()>;
    fn open_folder(&self, path: &Path) -> Result<()>;
    fn autostart_enabled(&self) -> bool;
    fn set_autostart(&self, on: bool, paths: &Paths, role: Option<Role>) -> Result<()>;
    /// Starts this program again, to take over once this one has ended.
    fn relaunch(&self) -> Result<()>;
    /// Looks for endpoints only when the system is the real one.
    fn online(&self) -> bool;
    /// Where newer versions come from; none where the network is not to be used.
    fn releases(&self) -> Option<Arc<dyn Releases>>;
}

pub struct System;

impl Desktop for System {
    fn notify(&self, body: &str) {
        platform::notify(TITLE, body);
    }

    fn copy(&self, text: &str) -> Result<()> {
        Ok(platform::copy_to_clipboard(text)?)
    }

    fn open_editor(&self, path: &Path) -> Result<()> {
        Ok(platform::open_in_editor(path, false)?)
    }

    fn open_folder(&self, path: &Path) -> Result<()> {
        Ok(platform::open_folder(path)?)
    }

    fn autostart_enabled(&self) -> bool {
        autostart::is_enabled()
    }

    fn set_autostart(&self, on: bool, paths: &Paths, role: Option<Role>) -> Result<()> {
        if on {
            autostart::enable(paths, role)
        } else {
            autostart::disable()
        }
    }

    fn relaunch(&self) -> Result<()> {
        let mut args: Vec<_> = std::env::args_os().skip(1).collect();
        if !args.iter().any(|a| a == "--replace") {
            args.push("--replace".into());
        }
        std::process::Command::new(std::env::current_exe()?)
            .args(args)
            .spawn()?;
        Ok(())
    }

    fn online(&self) -> bool {
        true
    }

    fn releases(&self) -> Option<Arc<dyn Releases>> {
        Some(Arc::new(GitHub))
    }
}

/// Whether the tray goes on after a command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Flow {
    Continue,
    Exit,
}

pub struct Controller {
    paths: Paths,
    role: Option<Role>,
    desktop: Box<dyn Desktop>,
    /// For what is looked up in the background.
    commands: UnboundedSender<Command>,
    service: Option<Service>,
    /// Why there is no service.
    failure: Option<String>,
    found: Vec<Found>,
    /// The newer version that was found.
    update: Option<String>,
    installing: bool,
    /// The version that is installed and runs after the next restart.
    ready: Option<String>,
    schedule: Schedule,
    next_check: Instant,
    failed_checks: u32,
    failed_installs: u32,
    /// Not to install or restart before this, after that failed.
    not_before: Option<Instant>,
    /// Since when nothing has used the bridge.
    quiet_since: Option<Instant>,
    /// Why the update waits, as last logged.
    waits: Option<String>,
    /// When config.toml was last seen changed.
    changed: Option<SystemTime>,
}

impl Controller {
    pub fn new(
        paths: Paths,
        role: Option<Role>,
        desktop: Box<dyn Desktop>,
        commands: UnboundedSender<Command>,
    ) -> Self {
        Self {
            paths,
            role,
            desktop,
            commands,
            service: None,
            failure: None,
            found: Vec::new(),
            update: None,
            installing: false,
            ready: None,
            schedule: Schedule::default(),
            next_check: Instant::now(),
            failed_checks: 0,
            failed_installs: 0,
            not_before: None,
            quiet_since: None,
            waits: None,
            changed: None,
        }
    }

    /// Other times than the usual ones, for tests.
    pub fn with_schedule(mut self, schedule: Schedule) -> Self {
        self.schedule = schedule;
        self
    }

    fn modified(&self) -> Option<SystemTime> {
        std::fs::metadata(self.paths.config())
            .and_then(|m| m.modified())
            .ok()
    }

    /// Starts the bridge. A first run gets a configuration to edit.
    pub async fn start(&mut self) {
        if !self.paths.config().exists() {
            let text = template(self.role.unwrap_or(Role::Node));
            if let Err(error) = write_atomic(&self.paths.config(), text.as_bytes()) {
                tracing::warn!(%error, "config.toml cannot be written");
            }
        }
        self.changed = self.modified();
        match Service::start(self.paths.clone(), self.role, Overrides::default()).await {
            Ok(service) => {
                self.service = Some(service);
                self.failure = None;
                self.hear_notices();
            }
            Err(error) => {
                tracing::error!("{error:#}");
                self.failure = Some(format!("{error:#}"));
            }
        }
        // The network is searched only when asked from the menu: listening on it makes Windows
        // ask whether to let the program through its firewall, which a node does not need.
        if self.ready.is_none() && self.checks_by_itself() {
            self.look_for_updates(false);
        }
    }

    /// Has the bridge say on the desktop what the owner has to hear of outside the lobby: a
    /// script that was approved there ([`crate::ext::ask`]).
    fn hear_notices(&self) {
        if let Some(hub) = self.service.as_ref().and_then(Service::hub) {
            let commands = self.commands.clone();
            hub.script_asks.set_notice(move |said| {
                let _ = commands.send(Command::Say(said.to_owned()));
            });
        }
    }

    fn config(&self) -> Option<&Config> {
        self.service.as_ref().map(Service::config)
    }

    fn role_now(&self) -> Role {
        self.service
            .as_ref()
            .map(Service::role)
            .or(self.role)
            .unwrap_or_default()
    }

    fn browse(&self) {
        if !self.desktop.online() {
            return;
        }
        let commands = self.commands.clone();
        tokio::task::spawn_blocking(move || match discovery::browse(BROWSE) {
            Ok(found) => {
                let _ = commands.send(Command::Found(found));
            }
            Err(error) => tracing::debug!(%error, "mDNS is not available"),
        });
    }

    fn checks_by_itself(&self) -> bool {
        self.config().is_none_or(|c| c.tray.check_updates_on_start)
    }

    fn installs_by_itself(&self) -> bool {
        self.checks_by_itself() && self.config().is_none_or(|c| c.tray.auto_update)
    }

    fn look_for_updates(&mut self, asked: bool) {
        // Set before the answer is there, so that one that never comes stops nothing.
        self.next_check = Instant::now() + self.schedule.every;
        let Some(releases) = self.desktop.releases() else {
            return;
        };
        let commands = self.commands.clone();
        tokio::task::spawn_blocking(move || {
            let found = releases.check().map_err(|e| format!("{e:#}"));
            let _ = commands.send(Command::Checked { found, asked });
        });
    }

    fn install(&mut self, asked: bool) {
        let Some(releases) = self.desktop.releases() else {
            return;
        };
        self.installing = true;
        self.waits = None;
        let commands = self.commands.clone();
        tokio::task::spawn_blocking(move || {
            let done = releases.install().map_err(|e| format!("{e:#}"));
            let _ = commands.send(Command::Installed { done, asked });
        });
    }

    fn in_use(&self) -> Option<&'static str> {
        self.service.as_ref().and_then(Service::in_use)
    }

    /// Says once why the update waits.
    fn wait_for(&mut self, version: &str, why: &str) {
        if self.waits.as_deref() != Some(why) {
            tracing::info!("version {version} waits: {why}");
            self.waits = Some(why.to_owned());
        }
    }

    /// Installs what was found, or starts what was installed, once that interrupts nothing.
    async fn proceed_with_update(&mut self) -> Flow {
        let installed = self.ready.is_some();
        let Some(version) = self.ready.clone().or_else(|| self.update.clone()) else {
            self.waits = None;
            return Flow::Continue;
        };
        if self.installing || (!installed && !self.installs_by_itself()) {
            self.waits = None;
            return Flow::Continue;
        }
        if !installed && !self.desktop.releases().is_some_and(|r| r.installs()) {
            self.wait_for(&version, "this build cannot install releases");
            return Flow::Continue;
        }
        if let Some(why) = self.in_use() {
            self.quiet_since = None;
            self.wait_for(&version, why);
            return Flow::Continue;
        }
        let now = Instant::now();
        let since = *self.quiet_since.get_or_insert(now);
        if now.duration_since(since) < self.schedule.quiet
            || self.not_before.is_some_and(|t| now < t)
        {
            return Flow::Continue;
        }
        self.quiet_since = None;
        if installed {
            tracing::info!("starting {version}");
            self.restart().await
        } else {
            tracing::info!("installing {version}");
            self.install(false);
            Flow::Continue
        }
    }

    pub fn view(&self) -> View {
        let status = match (&self.service, &self.failure) {
            (Some(service), _) => service.status(),
            (None, failure) => Status {
                badge: Badge::Error,
                text: failure.clone().unwrap_or_else(|| "starting".into()),
            },
        };
        let node = self.role_now() == Role::Node;
        let pairing = self
            .config()
            .filter(|_| node)
            .map(|c| c.pages().into_iter().map(|p| p.origin).collect())
            .unwrap_or_default();
        View {
            badge: status.badge,
            status: first_line(&status.text),
            pairing,
            endpoint: self
                .service
                .as_ref()
                .is_some_and(|s| s.endpoint_url().is_some()),
            endpoints: if node {
                self.found
                    .iter()
                    .map(|f| format!("{} — {}", f.name, f.url))
                    .collect()
            } else {
                Vec::new()
            },
            node,
            video: self
                .service
                .as_ref()
                .and_then(Service::video)
                .map(|v| v.list().iter().map(described).collect())
                .unwrap_or_default(),
            update: self.ready.clone().or_else(|| self.update.clone()),
            update_waits: self.waits.clone(),
            autostart: self.desktop.autostart_enabled(),
        }
    }

    fn report(&self, what: &str, result: Result<()>) {
        if let Err(error) = result {
            tracing::warn!("{what}: {error:#}");
            self.desktop.notify(&format!("{what}: {error:#}"));
        }
    }

    async fn reload(&mut self, asked: bool) {
        self.changed = self.modified();
        let Some(service) = &mut self.service else {
            self.start().await;
            if asked {
                let said = self.failure.clone().unwrap_or_else(|| "Started.".into());
                self.desktop.notify(&said);
            }
            return;
        };
        let reloaded = service.reload().await;
        // A reload may have started the bridge anew.
        self.hear_notices();
        match reloaded {
            Ok(reloaded) => {
                if asked {
                    self.desktop.notify(match reloaded {
                        Reloaded::Unchanged => "Nothing changed.",
                        Reloaded::Applied => "The new configuration is in effect.",
                        Reloaded::Restarted => {
                            "The new configuration is in effect; clients connect again."
                        }
                    });
                }
            }
            Err(error) => {
                tracing::warn!("config.toml was not taken: {error:#}");
                self.desktop.notify(&format!(
                    "The configuration was not taken; the one before stays in effect.\n{error:#}"
                ));
            }
        }
    }

    fn pairing_link(&self, at: usize) -> Result<String> {
        let service = self
            .service
            .as_ref()
            .ok_or_else(|| anyhow!("the bridge does not run"))?;
        let page = service
            .config()
            .pages()
            .into_iter()
            .nth(at)
            .ok_or_else(|| anyhow!("there is no such page"))?;
        let port = service
            .addr()
            .ok_or_else(|| anyhow!("the bridge does not run"))?
            .port();
        let token = security::load_token(&self.paths, false)?;
        Ok(security::pairing_link(&page.page, port, &token))
    }

    fn copy(&self, text: Result<String>, said: &str) {
        match text.and_then(|text| self.desktop.copy(&text)) {
            Ok(()) => self.desktop.notify(said),
            Err(error) => self.report("Nothing was copied", Err(error)),
        }
    }

    /// The source at `at` of the menu's list.
    fn video_source(&self, at: usize) -> Result<(Arc<Forwarder>, VideoSource)> {
        let video = self
            .service
            .as_ref()
            .and_then(Service::video)
            .ok_or_else(|| anyhow!("no video is forwarded"))?;
        let source = video
            .list()
            .into_iter()
            .nth(at)
            .ok_or_else(|| anyhow!("that source is gone"))?;
        Ok((video, source))
    }

    fn pair_video(&self, at: usize) -> Result<()> {
        let (video, source) = self.video_source(at)?;
        let host = video
            .config(&source.id)
            .ok_or_else(|| anyhow!("that source is gone"))?
            .host;
        let commands = self.commands.clone();
        let identities = self.paths.dir.join("moonlight");
        tokio::spawn(async move {
            let tell = commands.clone();
            let done = sidecar::pair(&sidecar::program(), &identities, &host, move |pin| {
                let _ = tell.send(Command::PairingPin(pin));
            })
            .await
            .map_err(|e| format!("{e:#}"));
            let _ = commands.send(Command::PairingDone(done));
        });
        Ok(())
    }

    async fn stop(&mut self) {
        if let Some(service) = self.service.take() {
            service.stop().await;
        }
    }

    async fn restart(&mut self) -> Flow {
        // Stopped first, so that the next one finds the port free.
        self.stop().await;
        match self.desktop.relaunch() {
            Ok(()) => Flow::Exit,
            Err(error) => {
                self.report("The bridge cannot be started again", Err(error));
                self.failed_installs += 1;
                self.not_before =
                    Some(Instant::now() + self.schedule.back_off(self.failed_installs));
                self.start().await;
                Flow::Continue
            }
        }
    }

    pub async fn handle(&mut self, command: Command) -> Flow {
        match command {
            Command::OpenConfig => {
                let path = self.paths.config();
                if !path.exists() {
                    let text = template(self.role_now());
                    let written = write_atomic(&path, text.as_bytes()).map_err(Into::into);
                    self.report("config.toml cannot be written", written);
                }
                let opened = self.desktop.open_editor(&path);
                self.report("config.toml cannot be opened", opened);
            }
            Command::Reload => self.reload(true).await,
            Command::CopyPairingLink(at) => {
                let link = self.pairing_link(at);
                self.copy(
                    link,
                    "The pairing link is on the clipboard. Open it in the lobby's browser; do not share it.",
                );
            }
            Command::CopyEndpointUrl => {
                let url = self
                    .service
                    .as_ref()
                    .and_then(Service::endpoint_url)
                    .ok_or_else(|| anyhow!("no endpoint runs"));
                self.copy(url, "The endpoint's address is on the clipboard.");
            }
            Command::CopyFound(at) => {
                let url = self
                    .found
                    .get(at)
                    .map(|f| f.url.clone())
                    .ok_or_else(|| anyhow!("that endpoint is gone"));
                self.copy(url, "The endpoint's address is on the clipboard.");
            }
            Command::FindEndpoints => self.browse(),
            Command::ToggleVideo(at) => {
                let done = self.video_source(at).and_then(|(video, source)| {
                    if matches!(source.state, StreamState::Live | StreamState::Starting) {
                        video.stop(&source.id)
                    } else {
                        video.start(&source.id)
                    }
                });
                self.report("The video source cannot be switched", done);
            }
            Command::PairVideo(at) => {
                let begun = self.pair_video(at);
                self.report("Pairing cannot begin", begun);
            }
            Command::PairingPin(pin) => self.desktop.notify(&format!(
                "Enter the PIN {pin} in the web page of the video host (port 47990)."
            )),
            Command::Say(said) => self.desktop.notify(&said),
            Command::PairingDone(done) => self.desktop.notify(&match done {
                Ok(()) => "Paired with the video host.".to_owned(),
                Err(why) => format!("Pairing failed: {why}"),
            }),
            Command::OpenLogs => {
                let logs = self.paths.logs();
                let opened = self.desktop.open_folder(&logs);
                self.report("The logs cannot be opened", opened);
            }
            Command::CheckForUpdates => {
                if self.installing {
                    return Flow::Continue;
                }
                if self.ready.is_some() {
                    return self.restart().await;
                }
                if self.update.is_none() {
                    self.look_for_updates(true);
                } else {
                    self.install(true);
                }
            }
            Command::ToggleAutostart => {
                let on = !self.desktop.autostart_enabled();
                let set = self.desktop.set_autostart(on, &self.paths, self.role);
                self.report("Start at login cannot be changed", set);
            }
            Command::Restart => return self.restart().await,
            Command::Quit => {
                self.stop().await;
                return Flow::Exit;
            }
            Command::EndSession(done) => {
                self.stop().await;
                let _ = done.send(());
                return Flow::Exit;
            }
            Command::Found(found) => self.found = found,
            Command::Checked { found, asked } => self.checked(found, asked),
            Command::Installed { done, asked } => {
                self.installing = false;
                match done {
                    Ok(update::Outcome::Installed { version, .. }) => {
                        tracing::info!("installed {version}");
                        self.failed_installs = 0;
                        self.update = None;
                        self.ready = Some(version.clone());
                        // Someone may have come while it was being downloaded.
                        match self.in_use().filter(|_| !asked) {
                            Some(why) => self.wait_for(&version, why),
                            None => {
                                tracing::info!("starting {version}");
                                return self.restart().await;
                            }
                        }
                    }
                    Ok(update::Outcome::UpToDate) => self.update = None,
                    Err(why) => {
                        self.failed_installs += 1;
                        let again = self.schedule.back_off(self.failed_installs);
                        self.not_before = Some(Instant::now() + again);
                        tracing::warn!(
                            "the update was not installed (attempt {}, next in {} s at the earliest): {why}",
                            self.failed_installs,
                            again.as_secs()
                        );
                        if asked || self.failed_installs == 1 {
                            self.desktop
                                .notify(&format!("The update was not installed: {why}"));
                        }
                    }
                }
            }
        }
        Flow::Continue
    }

    fn checked(&mut self, found: Result<update::Check, String>, asked: bool) {
        match found {
            Ok(update::Check::Available(version)) => {
                tracing::info!(
                    "looked for updates: {version} is available; this is {}",
                    crate::VERSION
                );
                self.failed_checks = 0;
                if asked {
                    self.desktop.notify(&format!(
                        "Version {version} is available. \"Install {version}\" in the menu installs it."
                    ));
                }
                self.update = Some(version);
            }
            Ok(update::Check::UpToDate) => {
                tracing::info!("looked for updates: {} is the newest", crate::VERSION);
                self.failed_checks = 0;
                self.update = None;
                if asked {
                    self.desktop
                        .notify(&format!("{} is the newest version.", crate::VERSION));
                }
            }
            Err(why) => {
                self.failed_checks += 1;
                let again = self.schedule.back_off(self.failed_checks);
                self.next_check = Instant::now() + again;
                tracing::warn!(
                    "looking for updates failed (attempt {}, again in {} s): {why}",
                    self.failed_checks,
                    again.as_secs()
                );
                if asked {
                    self.desktop.notify(&format!("No look for updates: {why}"));
                }
            }
        }
    }

    /// Once a second: words left by others, a changed configuration if asked for, and updates.
    pub async fn tick(&mut self, instance: &Instance) -> Flow {
        match instance.take() {
            Some(Signal::Show) => self
                .desktop
                .notify("The bridge runs already; see its icon."),
            Some(Signal::Restart) => return self.restart().await,
            Some(Signal::Quit) => return self.handle(Command::Quit).await,
            None => {}
        }
        let auto = self.config().is_none_or(|c| c.tray.auto_reload_config);
        if auto && self.modified() != self.changed {
            self.reload(false).await;
        }
        if self.ready.is_none() && self.checks_by_itself() && Instant::now() >= self.next_check {
            self.look_for_updates(false);
        }
        let flow = self.proceed_with_update().await;
        self.tell_page();
        flow
    }

    /// Shows a waiting update on the page's Bridge tab too.
    fn tell_page(&self) {
        let Some(hub) = self.service.as_ref().and_then(Service::hub) else {
            return;
        };
        let note = self
            .ready
            .as_ref()
            .or(self.update.as_ref())
            .zip(self.waits.as_ref())
            .map(|(version, why)| format!("{version} waits: {why}"));
        if hub.settings.set_update(note) {
            hub.settings.show(&hub.page, None);
        }
    }

    /// Runs until Quit, telling `ui` what to show whenever that changes.
    pub async fn run(
        mut self,
        mut inbox: UnboundedReceiver<Command>,
        ui: mpsc::Sender<Ui>,
        instance: Instance,
    ) {
        let mut shown = View::default();
        let mut show = |view: View| {
            if view != shown {
                let _ = ui.send(Ui::Show(Box::new(view.clone())));
                shown = view;
            }
        };
        show(self.view());
        self.start().await;
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            show(self.view());
            let asked = self.service.as_ref().map(Service::reload_asked);
            let asked = async {
                match asked {
                    Some(asked) => asked.notified().await,
                    None => std::future::pending().await,
                }
            };
            let flow = tokio::select! {
                command = inbox.recv() => match command {
                    Some(command) => self.handle(command).await,
                    None => Flow::Exit,
                },
                _ = tick.tick() => self.tick(&instance).await,
                () = asked => {
                    self.reload(false).await;
                    Flow::Continue
                }
                () = crate::cli::stop_signal() => self.handle(Command::Quit).await,
            };
            if flow == Flow::Exit {
                break;
            }
        }
        self.stop().await;
        // The lock goes before the interface does: a restarted tray waits for it.
        drop(instance);
        let _ = ui.send(Ui::Exit);
    }
}

fn described(source: &VideoSource) -> String {
    let state = match source.state {
        StreamState::Idle => "off".to_owned(),
        StreamState::Starting => "starting".to_owned(),
        StreamState::Live => format!("live {}×{}@{}", source.width, source.height, source.fps),
        StreamState::Error => "failed".to_owned(),
    };
    format!("{} — {state}", source.label)
}

/// An error can run over lines; a menu entry cannot.
fn first_line(text: &str) -> String {
    let line = text.lines().next().unwrap_or_default();
    let mut short: String = line.chars().take(100).collect();
    if short.len() < line.len() {
        short.push('…');
    }
    short
}
