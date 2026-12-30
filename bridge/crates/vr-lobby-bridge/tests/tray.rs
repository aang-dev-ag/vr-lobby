//! The tray's controller, without its icon: a real bridge from a configuration folder, and a
//! stand-in for the desktop around it.

mod common;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use common::{FakePage, ORIGIN, connect_page_at, next};
use tokio::sync::mpsc;
use vr_lobby_bridge::app::Badge;
use vr_lobby_bridge::config::Role;
use vr_lobby_bridge::endpoint::discovery::Found;
use vr_lobby_bridge::instance::{Instance, Signal, send};
use vr_lobby_bridge::paths::Paths;
use vr_lobby_bridge::security;
use vr_lobby_bridge::tray::controller::{Command, Controller, Desktop, Flow, Releases, Schedule};
use vr_lobby_bridge::update;

const AGENT: &str = env!("CARGO_BIN_EXE_acp_mock_agent");

#[derive(Default)]
struct Seen {
    notified: Vec<String>,
    copied: Vec<String>,
    opened: Vec<PathBuf>,
    autostart: bool,
    relaunched: usize,
}

#[derive(Clone, Default)]
struct Fake(Arc<Mutex<Seen>>);

impl Fake {
    fn seen(&self) -> std::sync::MutexGuard<'_, Seen> {
        self.0.lock().unwrap()
    }

    fn last_notice(&self) -> String {
        self.seen().notified.last().cloned().unwrap_or_default()
    }
}

impl Desktop for Fake {
    fn notify(&self, body: &str) {
        self.seen().notified.push(body.into());
    }
    fn copy(&self, text: &str) -> Result<()> {
        self.seen().copied.push(text.into());
        Ok(())
    }
    fn open_editor(&self, path: &Path) -> Result<()> {
        self.seen().opened.push(path.into());
        Ok(())
    }
    fn open_folder(&self, path: &Path) -> Result<()> {
        self.seen().opened.push(path.into());
        Ok(())
    }
    fn autostart_enabled(&self) -> bool {
        self.seen().autostart
    }
    fn set_autostart(&self, on: bool, _: &Paths, _: Option<Role>) -> Result<()> {
        self.seen().autostart = on;
        Ok(())
    }
    fn relaunch(&self) -> Result<()> {
        self.seen().relaunched += 1;
        Ok(())
    }
    fn online(&self) -> bool {
        false
    }
    fn releases(&self) -> Option<Arc<dyn Releases>> {
        None
    }
}

struct Tray {
    _dir: tempfile::TempDir,
    paths: Paths,
    desktop: Fake,
    controller: Controller,
}

/// `config` follows a `[node]` that listens on a free port.
async fn tray(config: &str) -> Tray {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(dir.path());
    write(&paths, config);
    let desktop = Fake::default();
    let (commands, _inbox) = mpsc::unbounded_channel();
    let mut controller = Controller::new(paths.clone(), None, Box::new(desktop.clone()), commands);
    controller.start().await;
    Tray {
        _dir: dir,
        paths,
        desktop,
        controller,
    }
}

fn write(paths: &Paths, rest: &str) {
    let text = format!("schema_version = 1\n[node]\nbind = \"127.0.0.1:0\"\n{rest}");
    std::fs::write(paths.config(), text).unwrap();
}

/// The port the pairing link names, and its token.
async fn pair(tray: &mut Tray) -> (u16, String) {
    tray.controller.handle(Command::CopyPairingLink(0)).await;
    let link = tray.desktop.seen().copied.last().cloned().unwrap();
    let token = security::load_token(&tray.paths, false).unwrap();
    assert!(link.contains(token.expose()), "the link carries the token");
    let status = tray.controller.view().status;
    let address = status.split(" · ").nth(1).unwrap();
    (
        address.rsplit_once(':').unwrap().1.parse().unwrap(),
        token.expose().to_owned(),
    )
}

/// Whether the page is still connected: its end of the socket has not closed.
async fn alive(page: &mut FakePage) -> bool {
    tokio::time::sleep(Duration::from_millis(100)).await;
    loop {
        match page.frames.try_recv() {
            Ok(_) => {}
            Err(mpsc::error::TryRecvError::Empty) => return true,
            Err(mpsc::error::TryRecvError::Disconnected) => return false,
        }
    }
}

async fn page_gets(port: u16, token: &str, origin: &str) -> bool {
    match connect_page_at(port, token, Some(origin)).await {
        Err(_) => false,
        Ok(mut socket) => {
            common::send(&mut socket, common::hello()).await;
            next(&mut socket).await["type"] == "sys.welcome"
        }
    }
}

#[tokio::test]
async fn a_first_run_writes_a_configuration_and_serves_it() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(dir.path().join("new"));
    let desktop = Fake::default();
    let (commands, _inbox) = mpsc::unbounded_channel();
    let mut controller = Controller::new(
        paths.clone(),
        Some(Role::Node),
        Box::new(desktop.clone()),
        commands,
    );
    controller.start().await;
    assert!(paths.config().exists());
    // Its port may be taken on the computer that runs the tests: then it says so and waits.
    let view = controller.view();
    assert!(view.node);
    controller.handle(Command::OpenConfig).await;
    controller.handle(Command::OpenLogs).await;
    assert_eq!(desktop.seen().opened, [paths.config(), paths.logs()]);
    assert_eq!(controller.handle(Command::Quit).await, Flow::Exit);
}

#[tokio::test]
async fn a_reload_takes_new_pages_and_keeps_the_page_that_is_connected() {
    let mut tray = tray("").await;
    assert_eq!(tray.controller.view().badge, Badge::Idle);
    let (port, token) = pair(&mut tray).await;
    let first = FakePage::connect_at(port, &token).await;
    assert_eq!(tray.controller.view().badge, Badge::Paired);
    drop(first);
    assert!(!page_gets(port, &token, "https://lobby.example").await);
    assert!(page_gets(port, &token, ORIGIN).await);
    // The last page to connect took the first one's place; connect the one that stays again.
    let mut page = FakePage::connect_at(port, &token).await;

    write(&tray.paths, "origins = [\"https://lobby.example\"]\n");
    tray.controller.handle(Command::Reload).await;
    assert!(
        tray.desktop.last_notice().contains("in effect"),
        "{}",
        tray.desktop.last_notice()
    );
    assert_eq!(pair(&mut tray).await.0, port, "it listens as before");
    assert!(alive(&mut page).await);
    assert_eq!(tray.controller.view().badge, Badge::Paired);
    assert!(
        tray.controller
            .view()
            .pairing
            .contains(&"https://lobby.example".to_owned())
    );
    assert!(page_gets(port, &token, "https://lobby.example").await);
}

#[tokio::test]
async fn a_configuration_that_cannot_be_taken_changes_nothing() {
    let mut tray = tray("").await;
    let (port, token) = pair(&mut tray).await;
    for bad in [
        "bind = 3\n",
        "[stt]\nprotocol = \"deepgram\"\n",
        "nonsense = true\n",
        "tls_cert = \"gone.pem\"\ntls_key = \"gone.key\"\n",
    ] {
        write(&tray.paths, bad);
        tray.controller.handle(Command::Reload).await;
        assert!(
            tray.desktop.last_notice().contains("was not taken"),
            "{bad}: {}",
            tray.desktop.last_notice()
        );
        assert!(page_gets(port, &token, ORIGIN).await, "{bad}");
    }
    assert!(
        !tray
            .desktop
            .seen()
            .notified
            .iter()
            .any(|n| n.contains(&token)),
        "the token is in no notice"
    );
    // An address that is taken is found out only on starting: the old one comes back.
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    std::fs::write(
        tray.paths.config(),
        format!(
            "schema_version = 1\n[node]\nbind = \"{}\"\n",
            taken.local_addr().unwrap()
        ),
    )
    .unwrap();
    tray.controller.handle(Command::Reload).await;
    assert!(tray.desktop.last_notice().contains("was not taken"));
    let (port, token) = pair(&mut tray).await;
    assert!(page_gets(port, &token, ORIGIN).await);
}

#[tokio::test]
async fn a_new_token_means_connecting_again() {
    let mut tray = tray("").await;
    let (port, old) = pair(&mut tray).await;
    security::load_token(&tray.paths, true).unwrap();
    tray.controller.handle(Command::Reload).await;
    assert!(tray.desktop.last_notice().contains("connect again"));
    let (new_port, new) = pair(&mut tray).await;
    assert_ne!(old, new);
    assert!(page_gets(new_port, &new, ORIGIN).await);
    let _ = port;
}

#[tokio::test]
async fn a_changed_provider_starts_the_agent_anew_under_the_same_page() {
    let mut tray = tray("").await;
    let (port, token) = pair(&mut tray).await;
    let mut page = FakePage::connect_at(port, &token).await;
    let with = |id: &str| format!("[[providers]]\nid = \"{id}\"\ncommand = {AGENT:?}\n");

    write(&tray.paths, &with("first"));
    tray.controller.handle(Command::Reload).await;
    let providers = page.frame("acp.providers").await;
    assert_eq!(providers["providers"][0]["id"], "first");

    write(&tray.paths, &with("second"));
    tray.controller.handle(Command::Reload).await;
    loop {
        let providers = page.frame("acp.providers").await;
        if providers["providers"][0]["id"] == "second" {
            break;
        }
    }

    write(&tray.paths, "");
    tray.controller.handle(Command::Reload).await;
    loop {
        let providers = page.frame("acp.providers").await;
        if providers["providers"].as_array().unwrap().is_empty() {
            break;
        }
    }
    assert!(alive(&mut page).await);
}

#[tokio::test]
async fn a_changed_file_is_taken_by_itself_only_when_asked_to() {
    let mut tray = tray("").await;
    let instance = Instance::acquire(&tray.paths.dir, Duration::ZERO)
        .unwrap()
        .unwrap();
    let extra = "origins = [\"https://lobby.example\"]\n";
    // A second later, so that the file's time is another one.
    tokio::time::sleep(Duration::from_millis(1100)).await;
    write(&tray.paths, extra);
    tray.controller.tick(&instance).await;
    assert!(
        tray.controller
            .view()
            .pairing
            .iter()
            .all(|p| !p.contains("example"))
    );

    write(&tray.paths, "[tray]\nauto_reload_config = true\n");
    tray.controller.handle(Command::Reload).await;
    tokio::time::sleep(Duration::from_millis(1100)).await;
    write(
        &tray.paths,
        &format!("{extra}[tray]\nauto_reload_config = true\n"),
    );
    let until = Instant::now() + Duration::from_secs(5);
    while !tray
        .controller
        .view()
        .pairing
        .iter()
        .any(|p| p.contains("example"))
    {
        assert!(Instant::now() < until, "the change was not taken");
        tray.controller.tick(&instance).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    send(&tray.paths.dir, Signal::Show).unwrap();
    assert_eq!(tray.controller.tick(&instance).await, Flow::Continue);
    assert!(tray.desktop.last_notice().contains("runs already"));
    send(&tray.paths.dir, Signal::Quit).unwrap();
    assert_eq!(tray.controller.tick(&instance).await, Flow::Exit);
}

#[tokio::test]
async fn an_endpoint_offers_its_address_and_no_token() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(dir.path());
    let token = dir.path().join("endpoint-token");
    std::fs::write(&token, common::TOKEN).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&token, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    std::fs::write(
        paths.config(),
        format!(
            "schema_version = 1\nrole = \"endpoint\"\n[endpoint]\nbind = \"127.0.0.1:0\"\nsecret_ref = \"file:{}\"\n",
            token.display().to_string().replace('\\', "/")
        ),
    )
    .unwrap();
    let desktop = Fake::default();
    let (commands, _inbox) = mpsc::unbounded_channel();
    let mut controller = Controller::new(paths, None, Box::new(desktop.clone()), commands);
    controller.start().await;
    let view = controller.view();
    assert!(
        !view.node && view.endpoint && view.pairing.is_empty(),
        "{view:?}"
    );
    assert!(
        view.status.starts_with("Endpoint · 127.0.0.1:"),
        "{}",
        view.status
    );
    controller.handle(Command::CopyEndpointUrl).await;
    let copied = desktop.seen().copied.clone();
    assert!(copied[0].starts_with("ws://127.0.0.1:"), "{copied:?}");
    assert!(!copied[0].contains(common::TOKEN));
}

#[tokio::test]
async fn the_menu_does_what_it_says() {
    let mut tray = tray("").await;
    for (id, expected) in [("pair:1", true), ("found:0", true), ("nothing", false)] {
        assert_eq!(Command::of_menu(id).is_some(), expected, "{id}");
    }

    tray.controller.handle(Command::ToggleAutostart).await;
    assert!(tray.controller.view().autostart);
    tray.controller.handle(Command::ToggleAutostart).await;
    assert!(!tray.controller.view().autostart);

    tray.controller
        .handle(Command::Found(vec![Found {
            name: "mac".into(),
            url: "ws://mac.local:47820".into(),
            addresses: Vec::new(),
        }]))
        .await;
    assert_eq!(
        tray.controller.view().endpoints,
        ["mac — ws://mac.local:47820"]
    );
    tray.controller.handle(Command::CopyFound(0)).await;
    assert_eq!(
        tray.desktop.seen().copied.last().unwrap(),
        "ws://mac.local:47820"
    );

    tray.controller
        .handle(Command::Checked {
            found: Ok(update::Check::Available("9.0.0".into())),
            asked: true,
        })
        .await;
    assert_eq!(tray.controller.view().update.as_deref(), Some("9.0.0"));
    assert!(tray.desktop.last_notice().contains("9.0.0"));
    let flow = tray
        .controller
        .handle(Command::Installed {
            done: Err("no release key".into()),
            asked: true,
        })
        .await;
    assert_eq!(flow, Flow::Continue);
    assert!(tray.desktop.last_notice().contains("no release key"));

    let (done, stopped) = std::sync::mpsc::sync_channel(1);
    assert_eq!(tray.controller.handle(Command::Restart).await, Flow::Exit);
    assert_eq!(tray.desktop.seen().relaunched, 1);
    assert_eq!(tray.controller.view().badge, Badge::Error, "it stopped");
    assert_eq!(
        tray.controller.handle(Command::EndSession(done)).await,
        Flow::Exit
    );
    stopped.try_recv().unwrap();
}

#[tokio::test]
async fn video_sources_are_listed_and_switched() {
    let mut tray =
        tray("[[video.sources]]\nid = \"desk\"\nlabel = \"Desk\"\nhost = \"desk.local\"\n").await;
    assert_eq!(tray.controller.view().video, ["Desk — off"]);
    assert!(Command::of_menu("video:0").is_some() && Command::of_menu("video-pair:0").is_some());
    // No sidecar is beside the test: starting it fails, and says so in the list.
    tray.controller.handle(Command::ToggleVideo(0)).await;
    let until = Instant::now() + Duration::from_secs(10);
    while tray.controller.view().video != ["Desk — failed"] {
        assert!(Instant::now() < until, "{:?}", tray.controller.view().video);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tray.controller.handle(Command::ToggleVideo(5)).await;
    assert!(tray.desktop.last_notice().contains("gone"));
    tray.controller
        .handle(Command::PairingPin("4321".into()))
        .await;
    assert!(tray.desktop.last_notice().contains("4321"));
    tray.controller
        .handle(Command::PairingDone(Err("refused".into())))
        .await;
    assert!(tray.desktop.last_notice().contains("refused"));
}

/// A connected page that leaves when the sender it returns is dropped, and what it is sent
/// until then. A [`FakePage`]'s socket stays open.
async fn leaving_page(
    port: u16,
    token: &str,
) -> (
    tokio::sync::oneshot::Sender<()>,
    mpsc::UnboundedReceiver<serde_json::Value>,
) {
    let mut socket = connect_page_at(port, token, Some(ORIGIN)).await.unwrap();
    common::send(&mut socket, common::hello()).await;
    assert_eq!(next(&mut socket).await["type"], "sys.welcome");
    let (leave, mut left) = tokio::sync::oneshot::channel();
    let (seen, frames) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                frame = next(&mut socket) => {
                    let _ = seen.send(frame);
                }
                _ = &mut left => break,
            }
        }
    });
    (leave, frames)
}

/// A desktop whose releases are answered from a script.
struct Online(Fake, Arc<Feed>);

#[derive(Default)]
struct Feed {
    /// Looks that still fail.
    failures: Mutex<u32>,
    /// Installs that still fail.
    broken: Mutex<u32>,
    /// The newest release.
    newest: Mutex<Option<String>>,
    checks: Mutex<u32>,
    installs: Mutex<u32>,
}

impl Releases for Feed {
    fn check(&self) -> Result<update::Check> {
        *self.checks.lock().unwrap() += 1;
        let mut failures = self.failures.lock().unwrap();
        if *failures > 0 {
            *failures -= 1;
            anyhow::bail!("the network is down");
        }
        Ok(match self.newest.lock().unwrap().clone() {
            Some(version) => update::Check::Available(version),
            None => update::Check::UpToDate,
        })
    }
    fn install(&self) -> Result<update::Outcome> {
        *self.installs.lock().unwrap() += 1;
        let mut broken = self.broken.lock().unwrap();
        if *broken > 0 {
            *broken -= 1;
            anyhow::bail!("the download broke off");
        }
        Ok(update::Outcome::Installed {
            version: self.newest.lock().unwrap().clone().unwrap(),
            files: Vec::new(),
        })
    }
    fn installs(&self) -> bool {
        true
    }
}

impl Desktop for Online {
    fn notify(&self, body: &str) {
        self.0.notify(body);
    }
    fn copy(&self, text: &str) -> Result<()> {
        self.0.copy(text)
    }
    fn open_editor(&self, path: &Path) -> Result<()> {
        self.0.open_editor(path)
    }
    fn open_folder(&self, path: &Path) -> Result<()> {
        self.0.open_folder(path)
    }
    fn autostart_enabled(&self) -> bool {
        self.0.autostart_enabled()
    }
    fn set_autostart(&self, on: bool, paths: &Paths, role: Option<Role>) -> Result<()> {
        self.0.set_autostart(on, paths, role)
    }
    fn relaunch(&self) -> Result<()> {
        self.0.relaunch()
    }
    fn online(&self) -> bool {
        false
    }
    fn releases(&self) -> Option<Arc<dyn Releases>> {
        Some(self.1.clone())
    }
}

struct Updating {
    tray: Tray,
    feed: Arc<Feed>,
    inbox: mpsc::UnboundedReceiver<Command>,
    instance: Instance,
}

/// A started tray that looks and waits for only moments.
async fn updating(config: &str, feed: Feed) -> Updating {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(dir.path());
    write(&paths, config);
    let desktop = Fake::default();
    let feed = Arc::new(feed);
    let (commands, inbox) = mpsc::unbounded_channel();
    let online = Online(desktop.clone(), feed.clone());
    let mut controller = Controller::new(paths.clone(), None, Box::new(online), commands)
        .with_schedule(Schedule {
            every: Duration::from_millis(200),
            retry: Duration::from_millis(20),
            quiet: Duration::from_millis(100),
        });
    let instance = Instance::acquire(&paths.dir, Duration::ZERO)
        .unwrap()
        .unwrap();
    controller.start().await;
    Updating {
        tray: Tray {
            _dir: dir,
            paths,
            desktop,
            controller,
        },
        feed,
        inbox,
        instance,
    }
}

impl Updating {
    /// Runs the tray for `time`, or until it exits.
    async fn run(&mut self, time: Duration) -> Flow {
        let until = Instant::now() + time;
        while Instant::now() < until {
            let mut flow = self.tray.controller.tick(&self.instance).await;
            while flow == Flow::Continue
                && let Ok(command) = self.inbox.try_recv()
            {
                flow = self.tray.controller.handle(command).await;
            }
            if flow == Flow::Exit {
                return flow;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        Flow::Continue
    }
}

#[tokio::test]
async fn releases_are_looked_for_again_and_a_later_one_is_installed() {
    let feed = Feed {
        failures: Mutex::new(2),
        ..Feed::default()
    };
    let mut up = updating("", feed).await;
    // Two failed looks, then ones that find nothing.
    assert_eq!(up.run(Duration::from_millis(600)).await, Flow::Continue);
    assert!(*up.feed.checks.lock().unwrap() >= 4);
    assert!(
        up.tray.desktop.seen().notified.is_empty(),
        "unasked, a failed look says nothing"
    );
    // A release that appears while the tray runs.
    *up.feed.newest.lock().unwrap() = Some("9.0.0".into());
    assert_eq!(up.run(Duration::from_secs(5)).await, Flow::Exit);
    assert_eq!(*up.feed.installs.lock().unwrap(), 1);
    assert_eq!(up.tray.desktop.seen().relaunched, 1);
}

#[tokio::test]
async fn an_install_that_failed_is_tried_again() {
    let feed = Feed {
        broken: Mutex::new(2),
        newest: Mutex::new(Some("9.0.0".into())),
        ..Feed::default()
    };
    let mut up = updating("", feed).await;
    assert_eq!(up.run(Duration::from_secs(5)).await, Flow::Exit);
    assert_eq!(*up.feed.installs.lock().unwrap(), 3);
    assert_eq!(up.tray.desktop.seen().notified.len(), 1);
}

#[tokio::test]
async fn an_update_waits_while_a_page_is_connected_and_then_goes_on() {
    let feed = Feed {
        newest: Mutex::new(Some("9.0.0".into())),
        ..Feed::default()
    };
    let mut up = updating("", feed).await;
    let (port, token) = pair(&mut up.tray).await;
    let (page, mut frames) = leaving_page(port, &token).await;
    assert_eq!(up.run(Duration::from_millis(600)).await, Flow::Continue);
    assert_eq!(*up.feed.installs.lock().unwrap(), 0);
    loop {
        let shown = tokio::time::timeout(Duration::from_secs(5), frames.recv())
            .await
            .unwrap()
            .unwrap();
        if shown["type"] == "sys.settings"
            && shown["facts"].as_array().unwrap().iter().any(|f| {
                f["label"] == "Update" && f["value"] == "9.0.0 waits: a lobby page is connected"
            })
        {
            break;
        }
    }
    let view = up.tray.controller.view();
    assert_eq!(view.update.as_deref(), Some("9.0.0"));
    assert_eq!(
        view.update_waits.as_deref(),
        Some("a lobby page is connected")
    );
    drop(page);
    assert_eq!(up.run(Duration::from_secs(5)).await, Flow::Exit);
    assert_eq!(*up.feed.installs.lock().unwrap(), 1);
}

#[tokio::test]
async fn a_page_that_came_during_the_download_is_not_cut_off() {
    let mut up = updating("[tray]\nauto_update = false\n", Feed::default()).await;
    let (port, token) = pair(&mut up.tray).await;
    let (page, _frames) = leaving_page(port, &token).await;
    let flow = up
        .tray
        .controller
        .handle(Command::Installed {
            done: Ok(update::Outcome::Installed {
                version: "9.0.0".into(),
                files: Vec::new(),
            }),
            asked: false,
        })
        .await;
    assert_eq!(flow, Flow::Continue);
    assert_eq!(up.run(Duration::from_millis(400)).await, Flow::Continue);
    assert_eq!(up.tray.desktop.seen().relaunched, 0);
    drop(page);
    assert_eq!(up.run(Duration::from_secs(5)).await, Flow::Exit);
    assert_eq!(up.tray.desktop.seen().relaunched, 1);
}

#[tokio::test]
async fn updates_can_be_left_to_the_user() {
    let newest = || Feed {
        newest: Mutex::new(Some("9.0.0".into())),
        ..Feed::default()
    };
    let mut up = updating("[tray]\nauto_update = false\n", newest()).await;
    assert_eq!(up.run(Duration::from_millis(500)).await, Flow::Continue);
    assert_eq!(up.tray.controller.view().update.as_deref(), Some("9.0.0"));
    assert_eq!(*up.feed.installs.lock().unwrap(), 0);
    drop(up);

    let mut up = updating("[tray]\ncheck_updates_on_start = false\n", newest()).await;
    assert_eq!(up.run(Duration::from_millis(500)).await, Flow::Continue);
    assert_eq!(*up.feed.checks.lock().unwrap(), 0);
}
