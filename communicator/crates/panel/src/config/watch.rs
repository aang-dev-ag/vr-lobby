//! The file on disk: read it again when it changes, and never overwrite something we could not read.

use super::{parse, to_json, Config};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// What tells that the file changed: its time and size, `None` if it is not there.
type Stamp = Option<(SystemTime, u64)>;

pub struct ConfigWatcher {
    path: PathBuf,
    stamp: Stamp,
    /// The file is there but could not be read.
    load_failed: bool,
    layout_rejected: bool,
}

impl ConfigWatcher {
    pub fn new(path: PathBuf) -> Self {
        Self { path, stamp: None, load_failed: false, layout_rejected: false }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn last_load_failed(&self) -> bool {
        self.load_failed
    }

    fn stat(&self) -> Stamp {
        let meta = fs::metadata(&self.path).ok()?;
        Some((meta.modified().ok()?, meta.len()))
    }

    fn load(&mut self) -> Option<Config> {
        let parsed = fs::read_to_string(&self.path).map_err(|e| e.to_string()).and_then(|text| parse(&text));
        self.load_failed = parsed.is_err();
        match parsed {
            Ok(parsed) => {
                for warning in &parsed.warnings {
                    log::warn!("config: {warning}");
                }
                self.layout_rejected = parsed.config.layout_rejected;
                Some(parsed.config)
            }
            Err(error) => {
                log::error!("config: cannot read {}: {error}", self.path.display());
                None
            }
        }
    }

    /// The first read; the defaults if there is no file or it is broken.
    pub fn load_initial(&mut self) -> Config {
        self.stamp = self.stat();
        if self.stamp.is_none() {
            log::info!("config: no {}, using the defaults", self.path.display());
            return Config::default();
        }
        self.load().unwrap_or_default()
    }

    /// One `stat`, so it can be called every pass. True if `config` was replaced.
    pub fn reload_if_changed(&mut self, config: &mut Config) -> bool {
        let stamp = self.stat();
        if stamp == self.stamp {
            return false;
        }
        self.stamp = stamp;
        if stamp.is_none() {
            log::info!("config: {} is gone, back to the defaults", self.path.display());
            *config = Config::default();
            return true;
        }
        match self.load() {
            Some(loaded) => {
                *config = loaded;
                true
            }
            None => false,
        }
    }

    /// Every save of the running app goes through here. A file that could not be read, or whose layout was not used,
    /// is kept as `<path>.bad` first.
    pub fn save(&mut self, config: &Config) -> io::Result<()> {
        if self.load_failed || self.layout_rejected {
            let mut bad = self.path.as_os_str().to_owned();
            bad.push(".bad");
            match fs::rename(&self.path, &bad) {
                Ok(()) => log::warn!("config: kept the unreadable file as {}", PathBuf::from(&bad).display()),
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
            (self.load_failed, self.layout_rejected) = (false, false);
        }
        comm_core::atomic::write_file(&self.path, to_json(config).as_bytes())?;
        self.stamp = self.stat();
        Ok(())
    }
}
