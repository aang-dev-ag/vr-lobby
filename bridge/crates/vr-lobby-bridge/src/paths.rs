//! Where the bridge keeps its files.

use std::path::{Path, PathBuf};

pub const APP_DIR: &str = "vr-lobby-bridge";
pub const CONFIG_DIR_ENV: &str = "VR_LOBBY_BRIDGE_CONFIG_DIR";

/// `%APPDATA%\vr-lobby-bridge`, `~/Library/Application Support/vr-lobby-bridge` or
/// `$XDG_CONFIG_HOME/vr-lobby-bridge`; [`CONFIG_DIR_ENV`] overrides.
pub fn default_config_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os(CONFIG_DIR_ENV).filter(|d| !d.is_empty()) {
        return Some(dir.into());
    }
    platform_config_dir().map(|base| base.join(APP_DIR))
}

/// The user's directory for configuration, as the platform names it.
fn platform_config_dir() -> Option<PathBuf> {
    let absolute = |name: &str| {
        std::env::var_os(name)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    if cfg!(windows) {
        absolute("APPDATA").or_else(|| Some(home_dir()?.join("AppData").join("Roaming")))
    } else if cfg!(target_os = "macos") {
        Some(home_dir()?.join("Library").join("Application Support"))
    } else {
        absolute("XDG_CONFIG_HOME").or_else(|| Some(home_dir()?.join(".config")))
    }
}

pub fn home_dir() -> Option<PathBuf> {
    std::env::home_dir().filter(|p| p.is_absolute())
}

/// The files below a configuration directory.
#[derive(Debug, Clone)]
pub struct Paths {
    pub dir: PathBuf,
}

impl Paths {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn config(&self) -> PathBuf {
        self.dir.join("config.toml")
    }

    /// The owner's own versions of what is built in ([`crate::overrides`]).
    pub fn overrides(&self) -> PathBuf {
        self.dir.join(crate::overrides::DIR)
    }

    /// What the owner adds to the bridge with files ([`crate::ext`]).
    pub fn extensions(&self) -> PathBuf {
        self.dir.join(crate::ext::DIR)
    }

    /// The scripts the owner approved on this computer ([`crate::ext::trust`]). Beside
    /// `config.toml`, never below `extensions/`.
    pub fn approved_scripts(&self) -> PathBuf {
        self.dir.join(crate::ext::trust::APPROVALS_FILE)
    }

    pub fn token(&self) -> PathBuf {
        self.dir.join("token")
    }

    pub fn logs(&self) -> PathBuf {
        self.dir.join("logs")
    }

    /// Where the hosted agent works when the configuration names no other place.
    pub fn workspace(&self) -> PathBuf {
        self.dir.join("workspace")
    }

    /// The panels of the hosted agent's conversations.
    pub fn panels(&self) -> PathBuf {
        self.dir.join("panels")
    }

    pub fn opencode_isolated(&self) -> PathBuf {
        self.dir.join("opencode-isolated")
    }

    /// `path` as the configuration means it: relative to the configuration directory, `~/`
    /// being the home directory.
    pub fn resolve(&self, path: &str) -> PathBuf {
        if let Some(rest) = path.strip_prefix("~/")
            && let Some(home) = home_dir()
        {
            return home.join(rest);
        }
        self.dir.join(Path::new(path))
    }
}
