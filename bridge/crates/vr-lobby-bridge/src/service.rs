//! `vr-lobby-bridge service`: one user service that keeps the bridge running, as a launchd agent
//! on macOS and a systemd user unit on Linux. The program is copied out of wherever it was built
//! to `~/.local/bin`, and the service's files hold no secret.

use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, anyhow, bail};

use crate::config_store::{create_private_dir, write_atomic};
use crate::paths::{Paths, default_config_dir, home_dir};

pub const LABEL: &str = "dev.vrlobby.bridge";
const UNIT: &str = "vr-lobby-bridge.service";

/// What the service is to run.
#[derive(Debug, Clone, PartialEq)]
pub struct Spec {
    /// The launchd agent's name.
    pub label: &'static str,
    /// Whether launchd starts it again when it ends.
    pub keep_alive: bool,
    pub program: PathBuf,
    pub args: Vec<String>,
    /// The `PATH` of whoever installed it: a service starts with a bare one, and would find no
    /// agent.
    pub path: String,
    /// Where what it says before its own logs work goes.
    pub errors: PathBuf,
}

fn xml(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub fn plist(spec: &Spec) -> String {
    let arguments: String = std::iter::once(spec.program.display().to_string())
        .chain(spec.args.iter().cloned())
        .map(|a| format!("    <string>{}</string>\n", xml(&a)))
        .collect();
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
{arguments}  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>{path}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <{keep_alive}/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>{errors}</string>
</dict>
</plist>
"#,
        label = spec.label,
        keep_alive = spec.keep_alive,
        path = xml(&spec.path),
        errors = xml(&spec.errors.display().to_string()),
    )
}

/// A word of a unit file, quoted: `%` begins a specifier there.
fn quoted(text: &str) -> String {
    let inner = text
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%");
    format!("\"{inner}\"")
}

pub fn unit(spec: &Spec) -> String {
    let command: Vec<String> = std::iter::once(spec.program.display().to_string())
        .chain(spec.args.iter().cloned())
        .map(|a| quoted(&a).replace('$', "$$"))
        .collect();
    format!(
        "[Unit]\nDescription=VR lobby bridge\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nExecStart={}\nEnvironment={}\nRestart=always\nRestartSec=10\n\n[Install]\nWantedBy=default.target\n",
        command.join(" "),
        quoted(&format!("PATH={}", spec.path)),
    )
}

fn home() -> Result<PathBuf> {
    home_dir().ok_or_else(|| anyhow!("there is no home directory"))
}

fn service_file() -> Result<PathBuf> {
    if cfg!(target_os = "macos") {
        Ok(home()?
            .join("Library/LaunchAgents")
            .join(format!("{LABEL}.plist")))
    } else if cfg!(unix) {
        let config = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute());
        Ok(config
            .map_or_else(|| home().map(|h| h.join(".config")), Ok)?
            .join("systemd/user")
            .join(UNIT))
    } else {
        bail!("`service` is for macOS and Linux; on Windows the tray starts the bridge at login")
    }
}

/// Runs a system tool, whose complaint is the error.
fn run(program: &str, args: &[&str]) -> Result<String> {
    let output = Command::new(program)
        .args(args)
        .output()
        .with_context(|| format!("cannot run {program}"))?;
    let said = String::from_utf8_lossy(&output.stdout).into_owned();
    if !output.status.success() {
        let why = String::from_utf8_lossy(&output.stderr);
        bail!(
            "{program} {}: {}",
            args.join(" "),
            why.trim().lines().last().unwrap_or("failed")
        );
    }
    Ok(said)
}

#[cfg(unix)]
fn domain() -> String {
    // SAFETY: a call without arguments, which cannot fail.
    format!("gui/{}", unsafe { libc::getuid() })
}

#[cfg(not(unix))]
fn domain() -> String {
    String::new()
}

/// The copy that the service and, outside Windows, the start at login run.
fn settled_program() -> Result<PathBuf> {
    Ok(home()?.join(".local/bin/vr-lobby-bridge"))
}

/// Puts this program at `to`, with what ships beside it.
pub(crate) fn copy_program(to: &Path) -> Result<()> {
    copy_from(&std::env::current_exe()?, to)
}

/// Replaces each file in one step: one of them may be running.
fn copy_from(program: &Path, to: &Path) -> Result<()> {
    if std::fs::canonicalize(program).ok() == std::fs::canonicalize(to).ok() {
        return Ok(());
    }
    let (Some(from_dir), Some(to_dir)) = (program.parent(), to.parent()) else {
        bail!("{} cannot be copied to {}", program.display(), to.display());
    };
    std::fs::create_dir_all(to_dir)?;
    let place = |from: &Path, to: &Path| -> Result<()> {
        let mut staged = to.as_os_str().to_owned();
        staged.push(".new");
        let staged = PathBuf::from(staged);
        std::fs::copy(from, &staged)
            .with_context(|| format!("cannot write {}", staged.display()))?;
        std::fs::rename(&staged, to).with_context(|| format!("cannot write {}", to.display()))
    };
    place(program, to)?;
    let sidecar = crate::update::program_name("vr-lobby-moonlight");
    for name in [sidecar.as_str(), "LICENSE.moonlight"] {
        let source = from_dir.join(name);
        if source.is_file() {
            place(&source, &to_dir.join(name))?;
        }
    }
    Ok(())
}

/// After an update of the programs in `from`: brings the copy that runs at login up to date.
#[cfg(unix)]
pub(crate) fn refresh_copy(from: &Path) -> Result<()> {
    let to = settled_program()?;
    if to.is_file() && (service_file()?.exists() || crate::autostart::is_enabled()) {
        copy_from(
            &from.join(crate::update::program_name("vr-lobby-bridge")),
            &to,
        )?;
    }
    Ok(())
}

/// Installs and starts the service that runs `command` (`serve` or `endpoint`).
pub fn install(paths: &Paths, command: &str) -> Result<String> {
    let file = service_file()?;
    let program = settled_program()?;
    copy_program(&program)?;
    let mut args = vec![command.to_owned()];
    if default_config_dir().as_deref() != Some(paths.dir.as_path()) {
        args.push("--config-dir".into());
        args.push(std::path::absolute(&paths.dir)?.display().to_string());
    }
    let logs = if cfg!(target_os = "macos") {
        home()?.join("Library/Logs/vr-lobby-bridge")
    } else {
        paths.logs()
    };
    create_private_dir(&logs)?;
    let spec = Spec {
        label: LABEL,
        keep_alive: true,
        program: program.clone(),
        args,
        path: std::env::var("PATH").unwrap_or_default(),
        errors: logs.join("service.err.log"),
    };
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    if cfg!(target_os = "macos") {
        write_atomic(&file, plist(&spec).as_bytes())?;
        let domain = domain();
        // Not loaded yet, on the first install.
        let _ = run("launchctl", &["bootout", &format!("{domain}/{LABEL}")]);
        run("launchctl", &["enable", &format!("{domain}/{LABEL}")])?;
        run(
            "launchctl",
            &["bootstrap", &domain, &file.display().to_string()],
        )?;
    } else {
        write_atomic(&file, unit(&spec).as_bytes())?;
        run("systemctl", &["--user", "daemon-reload"])?;
        run("systemctl", &["--user", "enable", UNIT])?;
        run("systemctl", &["--user", "restart", UNIT])?;
    }
    Ok(format!(
        "installed: {} runs `{command}`, set up in {}",
        program.display(),
        file.display()
    ))
}

pub fn uninstall() -> Result<String> {
    let file = service_file()?;
    if !file.exists() {
        return Ok("the service is not installed".into());
    }
    if cfg!(target_os = "macos") {
        let _ = run("launchctl", &["bootout", &format!("{}/{LABEL}", domain())]);
        std::fs::remove_file(&file)?;
    } else {
        run("systemctl", &["--user", "disable", "--now", UNIT])?;
        std::fs::remove_file(&file)?;
        run("systemctl", &["--user", "daemon-reload"])?;
    }
    Ok("uninstalled; the configuration and the program stay".into())
}

pub fn status() -> Result<String> {
    let file = service_file()?;
    if !file.exists() {
        return Ok("not installed".into());
    }
    let running = if cfg!(target_os = "macos") {
        run("launchctl", &["print", &format!("{}/{LABEL}", domain())])
            .is_ok_and(|said| said.lines().any(|l| l.trim() == "state = running"))
    } else {
        run("systemctl", &["--user", "is-active", UNIT]).is_ok()
    };
    Ok(format!(
        "installed ({}), {}",
        file.display(),
        if running { "running" } else { "not running" }
    ))
}

pub fn restart() -> Result<String> {
    if !service_file()?.exists() {
        bail!("the service is not installed; `vr-lobby-bridge service install` does that");
    }
    if cfg!(target_os = "macos") {
        run(
            "launchctl",
            &["kickstart", "-k", &format!("{}/{LABEL}", domain())],
        )?;
    } else {
        run("systemctl", &["--user", "restart", UNIT])?;
    }
    Ok("restarted".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> Spec {
        Spec {
            label: LABEL,
            keep_alive: true,
            program: "/home/a b/.local/bin/vr-lobby-bridge".into(),
            args: vec!["endpoint".into()],
            path: "/opt/<x>&:/usr/bin/100%".into(),
            errors: "/home/a b/err.log".into(),
        }
    }

    #[test]
    fn the_plist_escapes_what_it_holds() {
        let text = plist(&spec());
        assert!(text.contains("<string>/home/a b/.local/bin/vr-lobby-bridge</string>"));
        assert!(text.contains("<string>endpoint</string>"));
        assert!(text.contains("/opt/&lt;x&gt;&amp;:/usr/bin/100%"));
    }

    #[test]
    fn a_copy_takes_what_ships_beside_the_program() {
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("from"), dir.path().join("to"));
        std::fs::create_dir(&from).unwrap();
        let sidecar = crate::update::program_name("vr-lobby-moonlight");
        for name in ["bridge", sidecar.as_str(), "LICENSE.moonlight", "other"] {
            std::fs::write(from.join(name), name).unwrap();
        }
        copy_from(&from.join("bridge"), &to.join("bridge")).unwrap();
        let mut found: Vec<String> = std::fs::read_dir(&to)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        found.sort();
        assert_eq!(found, ["LICENSE.moonlight", "bridge", sidecar.as_str()]);
        std::fs::write(from.join("bridge"), "newer").unwrap();
        copy_from(&from.join("bridge"), &to.join("bridge")).unwrap();
        assert_eq!(std::fs::read(to.join("bridge")).unwrap(), b"newer");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_reads_the_plist() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.plist");
        std::fs::write(&file, plist(&spec())).unwrap();
        run("plutil", &["-lint", &file.display().to_string()]).unwrap();
    }

    #[test]
    fn the_unit_quotes_what_it_holds() {
        let text = unit(&spec());
        assert!(
            text.contains("ExecStart=\"/home/a b/.local/bin/vr-lobby-bridge\" \"endpoint\"\n"),
            "{text}"
        );
        assert!(text.contains("Environment=\"PATH=/opt/<x>&:/usr/bin/100%%\""));
    }
}
