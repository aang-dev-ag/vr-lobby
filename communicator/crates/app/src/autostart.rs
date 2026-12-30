//! Starting with SteamVR: the systemd user unit that `install.sh` puts in place, enabled or not. Ported from
//! `headset/autostart.cpp` of frame-perf-overlay.

use std::io::Read;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};

use comm_dashboard::model::{Autostart, AutostartStatus};

pub const UNIT: &str = "frame-communicator.service";

pub struct Switch {
    /// `~/.config/systemd/user`.
    dir: PathBuf,
    child: Option<Child>,
    status: AutostartStatus,
}

fn systemd_user_dir() -> PathBuf {
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".config"));
    config.join("systemd/user")
}

impl Switch {
    pub fn new() -> Self {
        Self::at(systemd_user_dir())
    }

    fn at(dir: PathBuf) -> Self {
        let mut switch = Switch { dir, child: None, status: AutostartStatus::default() };
        switch.refresh();
        switch
    }

    pub fn status(&self) -> AutostartStatus {
        self.status
    }

    /// Reads the state from the disk; true if it changed.
    pub fn refresh(&mut self) -> bool {
        let state = if !self.dir.join(UNIT).exists() {
            Autostart::NotInstalled
        } else if self.dir.join("steamvr.service.wants").join(UNIT).symlink_metadata().is_ok() {
            Autostart::Enabled
        } else {
            Autostart::Disabled
        };
        std::mem::replace(&mut self.status.state, state) != state
    }

    /// Runs `systemctl --user enable` or `disable` without waiting for it.
    pub fn request(&mut self, enable: bool) {
        self.refresh();
        let wanted = if enable { Autostart::Enabled } else { Autostart::Disabled };
        if self.child.is_some() || self.status.state == Autostart::NotInstalled || self.status.state == wanted {
            return;
        }
        let verb = if enable { "enable" } else { "disable" };
        let child = Command::new("systemctl")
            .args(["--user", verb, UNIT])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn();
        match child {
            Ok(child) => {
                self.child = Some(child);
                self.status.busy = true;
                self.status.failed = false;
            }
            Err(error) => {
                log::warn!("autostart: systemctl: {error}");
                self.status.failed = true;
            }
        }
    }

    /// Collects `systemctl` when it has finished; true if the status changed.
    pub fn poll(&mut self) -> bool {
        let Some(child) = &mut self.child else { return false };
        let ok = match child.try_wait() {
            Ok(None) => return false,
            Ok(Some(status)) => status.success(),
            Err(_) => false,
        };
        if !ok {
            let mut said = String::new();
            if let Some(mut stderr) = child.stderr.take() {
                let _ = stderr.read_to_string(&mut said);
            }
            log::warn!("autostart: systemctl failed: {}", said.trim());
        }
        self.child = None;
        self.status.busy = false;
        self.status.failed = !ok;
        self.refresh();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_state_is_read_from_the_unit_and_its_link() {
        let dir = std::env::temp_dir().join(format!("comm-autostart-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("steamvr.service.wants")).unwrap();
        let mut switch = Switch::at(dir.clone());
        assert_eq!(switch.status().state, Autostart::NotInstalled);
        std::fs::write(dir.join(UNIT), "").unwrap();
        assert!(switch.refresh());
        assert_eq!(switch.status().state, Autostart::Disabled);
        std::os::unix::fs::symlink(dir.join(UNIT), dir.join("steamvr.service.wants").join(UNIT)).unwrap();
        switch.refresh();
        assert_eq!(switch.status().state, Autostart::Enabled);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
