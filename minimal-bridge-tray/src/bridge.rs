//! The bridge as a child of the tray. Its standard input is a pipe of ours: closing it stops the
//! bridge and what the bridge started, and it closes by itself if the tray dies.

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, ensure};

/// How long the bridge has to end after being asked.
const STOP_WAIT: Duration = Duration::from_secs(10);

pub fn program_name(base: &str) -> String {
    format!("{base}{}", std::env::consts::EXE_SUFFIX)
}

fn quiet(command: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

#[derive(Debug, Clone)]
pub struct Paths {
    pub program: PathBuf,
    /// Passed on to the bridge.
    args: Vec<String>,
    pub config: PathBuf,
    pub config_dir: PathBuf,
    pub log: PathBuf,
}

impl Paths {
    /// Asks the bridge in `install_dir` where its configuration is.
    pub fn ask(install_dir: &Path, args: Vec<String>) -> Result<Self> {
        let program = install_dir.join(program_name("vr-lobby-minimal-bridge"));
        let output = quiet(Command::new(&program).args(&args).args(["config", "path"]))
            .stdin(Stdio::null())
            .output()
            .with_context(|| format!("{} cannot be started", program.display()))?;
        ensure!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        let config =
            PathBuf::from(String::from_utf8(output.stdout)?.trim_end_matches(['\r', '\n']));
        let config_dir = config
            .parent()
            .context("the configuration is in no folder")?
            .to_owned();
        let log = config_dir.join("bridge.log");
        Ok(Self {
            program,
            args,
            config,
            config_dir,
            log,
        })
    }

    /// This tray again, with the same arguments.
    pub fn tray_command(&self) -> Command {
        let tray = self
            .program
            .with_file_name(program_name("vr-lobby-minimal-bridge-tray"));
        let mut command = Command::new(tray);
        command.args(&self.args);
        command
    }

    /// The bridge's version, as it says it.
    pub fn version(&self) -> Result<String> {
        let output = quiet(Command::new(&self.program).arg("--version"))
            .stdin(Stdio::null())
            .output()?;
        let said = String::from_utf8(output.stdout)?;
        Ok(said
            .split_whitespace()
            .last()
            .context("the bridge did not say its version")?
            .to_owned())
    }
}

/// A running bridge. Dropping it stops it.
#[derive(Debug)]
pub struct Bridge {
    child: Child,
}

impl Bridge {
    /// The log is begun anew, the one before is kept as `.1`.
    pub fn start(paths: &Paths) -> Result<Self> {
        let _ = fs::rename(&paths.log, paths.log.with_extension("log.1"));
        let log = File::create(&paths.log).context("the log")?;
        let child = quiet(
            Command::new(&paths.program)
                .args(&paths.args)
                .args(["serve", "--exit-with-stdin"]),
        )
        .stdin(Stdio::piped())
        .stdout(log.try_clone()?)
        .stderr(log)
        .spawn()
        .with_context(|| format!("{} cannot be started", paths.program.display()))?;
        Ok(Self { child })
    }

    pub fn running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let until = Instant::now() + STOP_WAIT;
        while self.running() {
            if Instant::now() > until {
                let _ = self.child.kill();
                let _ = self.child.wait();
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// The last line of the log: why a bridge stopped.
pub fn last_line(log: &Path) -> Option<String> {
    let mut file = File::open(log).ok()?;
    let length = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(length.saturating_sub(4096)))
        .ok()?;
    let mut end = Vec::new();
    file.read_to_end(&mut end).ok()?;
    String::from_utf8_lossy(&end)
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(120).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_line_is_the_reason() {
        let dir = tempfile::tempdir().expect("a folder");
        let log = dir.path().join("bridge.log");
        assert_eq!(last_line(&log), None);
        fs::write(&log, "listening\nError: the address is in use\n\n").expect("written");
        assert_eq!(
            last_line(&log).as_deref(),
            Some("Error: the address is in use")
        );
    }
}
