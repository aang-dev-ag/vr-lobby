//! Where the app keeps things on the Frame.

use std::env;
use std::path::PathBuf;

/// The name of every folder, the unit, the lock file and the binary.
pub const APP_NAME: &str = "frame-communicator";

fn set(name: &str) -> Option<PathBuf> {
    env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from)
}

fn home() -> PathBuf {
    set("HOME").unwrap_or_else(|| ".".into())
}

/// `~/.config/frame-communicator`: config.json, the profiles and our own lobby's key.
pub fn config_dir() -> PathBuf {
    set("XDG_CONFIG_HOME").unwrap_or_else(|| home().join(".config")).join(APP_NAME)
}

pub fn data_home() -> PathBuf {
    set("XDG_DATA_HOME").unwrap_or_else(|| home().join(".local/share"))
}

/// Where the logs go.
pub fn state_dir() -> PathBuf {
    set("XDG_STATE_HOME").unwrap_or_else(|| home().join(".local/state")).join(APP_NAME)
}

/// The same place whether started by systemd, by Steam or over SSH.
pub fn runtime_dir() -> PathBuf {
    if let Some(runtime) = set("XDG_RUNTIME_DIR") {
        return runtime;
    }
    // SAFETY: getuid cannot fail.
    let user = PathBuf::from(format!("/run/user/{}", unsafe { libc::getuid() }));
    if user.is_dir() {
        user
    } else {
        "/tmp".into()
    }
}

/// Where a running instance writes its debug dump (tmpfs, never the disk).
pub fn debug_dump_path() -> PathBuf {
    // SAFETY: getuid cannot fail.
    runtime_dir().join(format!("{APP_NAME}-debug-{}.txt", unsafe { libc::getuid() }))
}
