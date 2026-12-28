//! Start at login, of the tray: a `Run` value on Windows, a launchd agent on macOS, an XDG
//! autostart entry elsewhere. The program is copied to where it stays first, so that the entry
//! does not point into a download or a build folder.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

use crate::config::Role;
use crate::paths::{Paths, default_config_dir};

/// The arguments of the tray that is started at login.
fn arguments(paths: &Paths, role: Option<Role>) -> Result<Vec<String>> {
    let mut args = Vec::new();
    if let Some(role) = role {
        args.push("--mode".to_owned());
        args.push(match role {
            Role::Node => "node".to_owned(),
            Role::Endpoint => "endpoint".to_owned(),
        });
    }
    if default_config_dir().as_deref() != Some(paths.dir.as_path()) {
        args.push("--config-dir".to_owned());
        args.push(std::path::absolute(&paths.dir)?.display().to_string());
    }
    Ok(args)
}

#[cfg(target_os = "macos")]
mod system {
    use super::*;
    use crate::config_store::{create_private_dir, write_atomic};
    use crate::paths::home_dir;
    use crate::service::{Spec, copy_program, plist};

    const LABEL: &str = "dev.vrlobby.bridge.tray";

    fn home() -> Result<PathBuf> {
        home_dir().context("there is no home directory")
    }

    fn file() -> Result<PathBuf> {
        Ok(home()?
            .join("Library/LaunchAgents")
            .join(format!("{LABEL}.plist")))
    }

    pub fn is_enabled() -> bool {
        file().is_ok_and(|f| f.exists())
    }

    /// launchd reads the file at the next login; loading it now would start a second tray.
    pub fn enable(paths: &Paths, role: Option<Role>) -> Result<()> {
        let program = home()?.join(".local/bin/vr-lobby-bridge");
        copy_program(&program)?;
        let logs = home()?.join("Library/Logs/vr-lobby-bridge");
        create_private_dir(&logs)?;
        let spec = Spec {
            label: LABEL,
            keep_alive: false,
            program,
            args: std::iter::once("tray".to_owned())
                .chain(arguments(paths, role)?)
                .collect(),
            path: std::env::var("PATH").unwrap_or_default(),
            errors: logs.join("tray.err.log"),
        };
        let file = file()?;
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        write_atomic(&file, plist(&spec).as_bytes())?;
        Ok(())
    }

    pub fn disable() -> Result<()> {
        if is_enabled() {
            std::fs::remove_file(file()?)?;
        }
        Ok(())
    }

    /// After an update of the programs in `from`.
    pub fn refresh(from: &Path) -> Result<()> {
        crate::service::refresh_copy(from)
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod system {
    use super::*;
    use crate::config_store::write_atomic;
    use crate::paths::home_dir;
    use crate::service::copy_program;

    fn home() -> Result<PathBuf> {
        home_dir().context("there is no home directory")
    }

    fn file() -> Result<PathBuf> {
        let config = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute());
        Ok(config
            .map_or_else(|| home().map(|h| h.join(".config")), Ok)?
            .join("autostart/vr-lobby-bridge.desktop"))
    }

    pub fn is_enabled() -> bool {
        file().is_ok_and(|f| f.exists())
    }

    pub fn enable(paths: &Paths, role: Option<Role>) -> Result<()> {
        let program = home()?.join(".local/bin/vr-lobby-bridge");
        copy_program(&program)?;
        let args: Vec<String> = std::iter::once("tray".to_owned())
            .chain(arguments(paths, role)?)
            .collect();
        let file = file()?;
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        write_atomic(&file, desktop_entry(&program, &args).as_bytes())?;
        Ok(())
    }

    pub fn disable() -> Result<()> {
        if is_enabled() {
            std::fs::remove_file(file()?)?;
        }
        Ok(())
    }

    /// After an update of the programs in `from`.
    pub fn refresh(from: &Path) -> Result<()> {
        crate::service::refresh_copy(from)
    }
}

#[cfg(windows)]
mod system {
    use std::os::windows::ffi::OsStrExt;

    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ, RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW,
    };

    use super::*;
    use crate::update::program_name;

    const KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    const VALUE: &str = "VRLobbyBridge";
    const FILES: [&str; 2] = ["vr-lobby-bridge", "vr-lobby-bridge-tray"];
    const EXTRAS: [&str; 2] = ["vr-lobby-moonlight.exe", "LICENSE.moonlight"];

    fn wide(text: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
        text.as_ref().encode_wide().chain([0]).collect()
    }

    /// `%LOCALAPPDATA%\VRLobbyBridge`, where the program may update itself.
    fn install_dir() -> Result<PathBuf> {
        let local = std::env::var_os("LOCALAPPDATA").context("LOCALAPPDATA is not set")?;
        Ok(PathBuf::from(local).join("VRLobbyBridge"))
    }

    pub fn is_enabled() -> bool {
        let (key, value) = (wide(KEY), wide(VALUE));
        // SAFETY: both names are NUL-terminated, and no data is asked for.
        let found = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        found == ERROR_SUCCESS
    }

    /// Copies the programs in `from` to the install folder, unless that is where they are.
    fn settle(from: &Path, to: &Path) -> Result<()> {
        std::fs::create_dir_all(to)?;
        if std::fs::canonicalize(to).ok() == std::fs::canonicalize(from).ok() {
            return Ok(());
        }
        let names = FILES
            .into_iter()
            .map(|n| (program_name(n), true))
            .chain(EXTRAS.into_iter().map(|n| (n.to_owned(), false)));
        for (name, needed) in names {
            let source = from.join(&name);
            if !needed && !source.exists() {
                continue;
            }
            let staged = to.join(format!("{name}.new"));
            std::fs::copy(&source, &staged)
                .with_context(|| format!("cannot copy {}", source.display()))?;
            // A program that runs cannot be overwritten, only moved aside.
            vr_lobby_updater::swap(&[(staged, to.join(&name))])?.keep();
        }
        Ok(())
    }

    pub fn enable(paths: &Paths, role: Option<Role>) -> Result<()> {
        let dir = install_dir()?;
        settle(&crate::update::install_dir()?, &dir)?;
        let program = dir.join(program_name("vr-lobby-bridge-tray"));
        let command = command_line(&program, &arguments(paths, role)?);
        let (key, value, data) = (wide(KEY), wide(VALUE), wide(command));
        let bytes = u32::try_from(data.len() * 2)?;
        // SAFETY: the names are NUL-terminated and `bytes` is the size of `data`.
        let set = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                value.as_ptr(),
                REG_SZ,
                data.as_ptr().cast(),
                bytes,
            )
        };
        anyhow::ensure!(set == ERROR_SUCCESS, "the registry refused ({set})");
        Ok(())
    }

    pub fn disable() -> Result<()> {
        if !is_enabled() {
            return Ok(());
        }
        let (key, value) = (wide(KEY), wide(VALUE));
        // SAFETY: both names are NUL-terminated.
        let removed =
            unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), value.as_ptr()) };
        anyhow::ensure!(removed == ERROR_SUCCESS, "the registry refused ({removed})");
        Ok(())
    }

    /// After an update of the programs in `from`: brings the copy that starts at login up to date.
    pub fn refresh(from: &Path) -> Result<()> {
        if is_enabled() {
            settle(from, &install_dir()?)?;
        }
        Ok(())
    }

    /// The installed tray.
    pub fn installed_tray() -> Result<PathBuf> {
        Ok(install_dir()?.join(program_name("vr-lobby-bridge-tray")))
    }
}

#[cfg(windows)]
pub use system::installed_tray;
pub use system::{disable, enable, is_enabled, refresh};

/// A Windows command line that `CommandLineToArgvW` splits back into these: backslashes before a
/// quote are doubled.
#[cfg_attr(not(windows), allow(dead_code))]
fn command_line(program: &Path, args: &[String]) -> String {
    let quoted = |text: &str| {
        let mut out = String::from("\"");
        let mut slashes = 0usize;
        for c in text.chars() {
            match c {
                '\\' => slashes += 1,
                '"' => {
                    out.extend(std::iter::repeat_n('\\', slashes + 1));
                    slashes = 0;
                }
                _ => slashes = 0,
            }
            out.push(c);
        }
        out.extend(std::iter::repeat_n('\\', slashes));
        out.push('"');
        out
    };
    std::iter::once(program.display().to_string())
        .chain(args.iter().cloned())
        .map(|a| quoted(&a))
        .collect::<Vec<_>>()
        .join(" ")
}

/// An XDG desktop entry. Its `Exec` quotes `"`, `` ` ``, `$` and `\`, and doubles `%`.
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
fn desktop_entry(program: &Path, args: &[String]) -> String {
    let quoted = |text: &str| {
        let mut out = String::from("\"");
        for c in text.chars() {
            match c {
                // The value is unescaped once as a string and once as a command line.
                '\\' => out.push_str("\\\\\\\\"),
                '"' | '`' | '$' => {
                    out.push_str("\\\\");
                    out.push(c);
                }
                '%' => out.push_str("%%"),
                '\n' | '\r' => out.push(' '),
                _ => out.push(c),
            }
        }
        out.push('"');
        out
    };
    let exec: Vec<String> = std::iter::once(program.display().to_string())
        .chain(args.iter().cloned())
        .map(|a| quoted(&a))
        .collect();
    format!(
        "[Desktop Entry]\nType=Application\nName=VR lobby bridge\nExec={}\nTerminal=false\n",
        exec.join(" ")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_windows_command_line_keeps_spaces_quotes_and_backslashes() {
        let line = command_line(
            Path::new("C:\\A B\\tray.exe"),
            &[
                "--config-dir".into(),
                "D:\\x y\\".into(),
                "say \"hi\"".into(),
            ],
        );
        assert_eq!(
            line,
            r#""C:\A B\tray.exe" "--config-dir" "D:\x y\\" "say \"hi\"""#
        );
    }

    #[test]
    fn the_desktop_entry_quotes_its_command() {
        let entry = desktop_entry(Path::new("/h/a b/bridge"), &["50%".into(), "$x".into()]);
        assert!(
            entry.contains("Exec=\"/h/a b/bridge\" \"50%%\" \"\\\\$x\"\n"),
            "{entry}"
        );
    }
}
