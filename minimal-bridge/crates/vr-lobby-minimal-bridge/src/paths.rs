//! The bridge's folders, resolved by hand for each OS, and `~` in configured paths.

use std::env;
use std::path::{Path, PathBuf};

use anyhow::Context;

/// Overrides the folder of `config.toml` and the pairing token.
pub const CONFIG_DIR_ENV: &str = "VR_LOBBY_MINIMAL_BRIDGE_CONFIG_DIR";
const APP: &str = "vr-lobby-minimal-bridge";

fn var_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

pub fn home_dir() -> anyhow::Result<PathBuf> {
    var_path(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .context("the home folder is not known")
}

/// The OS folder for the bridge; `xdg` names the XDG variable and its default below the home.
fn os_dir(xdg: (&str, &str)) -> anyhow::Result<PathBuf> {
    let base = if cfg!(windows) {
        var_path("APPDATA").context("APPDATA is not set")?
    } else if cfg!(target_os = "macos") {
        home_dir()?.join("Library/Application Support")
    } else {
        match var_path(xdg.0).filter(|path| path.is_absolute()) {
            Some(path) => path,
            None => home_dir()?.join(xdg.1),
        }
    };
    Ok(base.join(APP))
}

pub fn config_dir() -> anyhow::Result<PathBuf> {
    var_path(CONFIG_DIR_ENV).map_or_else(|| os_dir(("XDG_CONFIG_HOME", ".config")), Ok)
}

pub fn config_file() -> anyhow::Result<PathBuf> {
    Ok(config_dir()?.join("config.toml"))
}

/// A temporary folder that only this user can open, removed when dropped.
pub fn private_temp(prefix: &str, below: Option<&Path>) -> std::io::Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(prefix);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    match below {
        Some(parent) => builder.tempdir_in(parent),
        None => builder.tempdir(),
    }
}

/// `~` and `~/…` are below the home folder; anything else is as it was.
pub fn expand_tilde(path: &Path) -> anyhow::Result<PathBuf> {
    match path.strip_prefix("~") {
        Ok(rest) if rest.as_os_str().is_empty() => home_dir(),
        Ok(rest) => Ok(home_dir()?.join(rest)),
        Err(_) => Ok(path.to_path_buf()),
    }
}

/// Creates a folder (and missing parents), restricting it to this user on Unix.
pub fn create_private_dir(path: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Drops Windows' `\\?\` prefix from drive-letter paths so tools and the page see `C:\…`.
pub fn strip_verbatim(path: PathBuf) -> PathBuf {
    if let Some(rest) = path.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        let bytes = rest.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/')
        {
            return PathBuf::from(rest);
        }
    }
    path
}
