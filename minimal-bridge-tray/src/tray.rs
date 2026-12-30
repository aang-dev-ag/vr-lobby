//! What the tray knows and does: the bridge it runs, the update, and what the menu shows.

use std::path::Path;
use std::process::Command;
use std::sync::mpsc::{Receiver, TryRecvError, channel};

use crate::bridge::{self, Bridge, Paths};
use crate::update;

pub const RESTART: &str = "restart";
pub const UPDATE: &str = "update";
pub const CONFIG: &str = "config";
pub const LOG: &str = "log";
pub const QUIT: &str = "quit";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct View {
    pub running: bool,
    pub status: String,
    pub updating: bool,
    /// What the last update came to.
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Next {
    Continue,
    Quit,
    /// A newer tray is installed: end, and start it.
    Restart,
}

pub struct Tray {
    paths: Paths,
    bridge: Option<Bridge>,
    version: String,
    /// Why the bridge could not be started.
    failed: Option<String>,
    updating: Option<Receiver<anyhow::Result<Option<String>>>>,
    note: Option<String>,
}

fn open(path: &Path) {
    let opener = if cfg!(windows) {
        "notepad"
    } else if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    let mut command = Command::new(opener);
    if cfg!(target_os = "macos") {
        command.arg("-t");
    }
    if let Ok(mut child) = command.arg(path).spawn() {
        std::thread::spawn(move || child.wait());
    }
}

impl Tray {
    pub fn new(paths: Paths) -> Self {
        let mut tray = Self {
            paths,
            bridge: None,
            version: String::new(),
            failed: None,
            updating: None,
            note: None,
        };
        tray.start();
        tray
    }

    fn start(&mut self) {
        // The one before is stopped first: it holds the port.
        self.bridge = None;
        self.version = self.paths.version().unwrap_or_default();
        match Bridge::start(&self.paths) {
            Ok(bridge) => {
                self.bridge = Some(bridge);
                self.failed = None;
            }
            Err(error) => self.failed = Some(format!("{error:#}")),
        }
    }

    pub fn click(&mut self, id: &str) -> Next {
        match id {
            RESTART => self.start(),
            UPDATE if self.updating.is_none() => {
                let (done, result) = channel();
                let paths = self.paths.clone();
                std::thread::spawn(move || done.send(update::install(&paths)));
                self.updating = Some(result);
                self.note = None;
            }
            CONFIG => open(&self.paths.config),
            LOG => open(&self.paths.log),
            QUIT => return Next::Quit,
            _ => {}
        }
        Next::Continue
    }

    /// Takes what an update has come to.
    pub fn poll(&mut self) -> Next {
        let Some(result) = &self.updating else {
            return Next::Continue;
        };
        let result = match result.try_recv() {
            Err(TryRecvError::Empty) => return Next::Continue,
            Ok(result) => result,
            Err(TryRecvError::Disconnected) => Err(anyhow::anyhow!("it ended without a result")),
        };
        self.updating = None;
        match result {
            Ok(Some(_)) => return Next::Restart,
            Ok(None) => self.note = Some("Up to date".to_owned()),
            Err(error) => self.note = Some(format!("Update failed: {error:#}")),
        }
        Next::Continue
    }

    pub fn view(&mut self) -> View {
        let running = self.bridge.as_mut().is_some_and(Bridge::running);
        let status = if running {
            format!("Running — {}", self.version)
        } else {
            let why = self
                .failed
                .clone()
                .or_else(|| bridge::last_line(&self.paths.log));
            why.map_or_else(|| "Stopped".to_owned(), |why| format!("Stopped — {why}"))
        };
        View {
            running,
            status,
            updating: self.updating.is_some(),
            note: self.note.clone(),
        }
    }

    /// Stops the bridge, and waits for it.
    pub fn stop(&mut self) {
        self.bridge = None;
    }
}
