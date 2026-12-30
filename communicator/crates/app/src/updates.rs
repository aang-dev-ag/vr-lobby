//! Updating from the project's GitHub Releases, through the updater the room's bridge uses. A build installs only
//! releases signed with the key it was built with (`VR_LOBBY_RELEASE_PUBKEY`, the bridges' key); without one it only
//! tells.

use std::sync::mpsc::Sender;
use std::time::Duration;

use comm_dashboard::model::{UpdateState, UpdateStatus};
use vr_lobby_updater::{parse_public_key, Check, Options, Outcome};

use crate::wake::Wake;

/// The release's number, which the release build gives; a build by hand has the crate's.
pub const VERSION: &str = match option_env!("COMMUNICATOR_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};
const PUBLIC_KEY: Option<&str> = option_env!("VR_LOBBY_RELEASE_PUBKEY");
const PROGRAM: &str = "frame-communicator";
const CHECK_EVERY_S: f64 = 6.0 * 3600.0;

#[derive(Debug)]
pub enum Done {
    Checked(Result<Check, String>),
    Installed(Result<Outcome, String>),
}

pub struct Updates {
    wake: Sender<Wake>,
    status: UpdateStatus,
    checked_at: Option<f64>,
}

fn key() -> Option<[u8; 32]> {
    PUBLIC_KEY.and_then(|text| parse_public_key(text).inspect_err(|e| log::warn!("update: {e:#}")).ok())
}

fn options() -> anyhow::Result<Options> {
    let program = std::env::current_exe()?.canonicalize()?;
    let install_dir = program.parent().map(ToOwned::to_owned).unwrap_or_default();
    Ok(Options {
        repository: ("aang-dev-ag".to_owned(), "vr-lobby".to_owned()),
        tag_prefix: "communicator-v".to_owned(),
        archive_prefix: PROGRAM.to_owned(),
        required: vec![PROGRAM.to_owned()],
        optional: Vec::new(),
        program: PROGRAM.to_owned(),
        current_version: VERSION.to_owned(),
        install_dir,
        api_base_url: None,
        public_key: key(),
        timeout: Duration::from_secs(60),
        max_download_bytes: 128 * 1024 * 1024,
    })
}

impl Updates {
    pub fn new(wake: Sender<Wake>) -> Self {
        let status = UpdateStatus { current: VERSION.into(), ..UpdateStatus::default() };
        Self { wake, status, checked_at: None }
    }

    pub fn status(&self) -> &UpdateStatus {
        &self.status
    }

    fn busy(&self) -> bool {
        self.status.checking || self.status.state == UpdateState::Installing
    }

    /// Checks by itself at start and then a few times a day.
    pub fn tick(&mut self, enabled: bool, now: f64) {
        if enabled && self.checked_at.is_none_or(|at| now - at >= CHECK_EVERY_S) {
            self.check(now);
        }
    }

    /// Runs `work` off the main thread and wakes it with the result.
    fn run(&self, work: impl FnOnce() -> Done + Send + 'static) {
        let wake = self.wake.clone();
        let spawned = std::thread::Builder::new().name("comm-update".into()).spawn(move || {
            let _ = wake.send(Wake::Update(work()));
        });
        if let Err(error) = spawned {
            log::warn!("update: no thread: {error}");
        }
    }

    pub fn check(&mut self, now: f64) {
        if self.busy() {
            return;
        }
        self.checked_at = Some(now);
        self.status.checking = true;
        self.run(|| {
            let found = options().and_then(|o| vr_lobby_updater::check(&o));
            Done::Checked(found.map_err(|e| format!("{e:#}")))
        });
    }

    pub fn install(&mut self) {
        if self.busy() {
            return;
        }
        self.status.state = UpdateState::Installing;
        self.run(|| {
            let done = options().and_then(|o| vr_lobby_updater::install(&o));
            Done::Installed(done.map_err(|e| format!("{e:#}")))
        });
    }

    pub fn dismiss(&mut self) {
        self.status.state = UpdateState::Unknown;
    }

    /// Takes a result. True when a new version is in place and the program should start it.
    pub fn done(&mut self, done: Done) -> bool {
        self.status.checking = false;
        self.status.state = match done {
            Done::Checked(Ok(Check::UpToDate)) => UpdateState::UpToDate,
            Done::Checked(Ok(Check::Available(latest))) => {
                UpdateState::Available { latest, installable: key().is_some() }
            }
            Done::Checked(Err(error)) => {
                log::warn!("update: check failed: {error}");
                UpdateState::CheckFailed(error)
            }
            Done::Installed(Ok(Outcome::UpToDate)) => UpdateState::UpToDate,
            Done::Installed(Ok(Outcome::Installed { version, .. })) => {
                log::info!("update: installed {version}");
                self.status.state = UpdateState::Installed { version };
                return true;
            }
            Done::Installed(Err(error)) => {
                log::warn!("update: install failed: {error}");
                UpdateState::InstallFailed(error)
            }
        };
        false
    }
}
