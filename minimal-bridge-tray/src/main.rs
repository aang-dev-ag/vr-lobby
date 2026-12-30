//! `vr-lobby-minimal-bridge-tray`: an icon in the tray or menu bar that runs the Minimal Bridge
//! beside it, says whether it runs, restarts it and installs a newer release.
//!
//! Its arguments are passed on to the bridge (`--config <path>`).
#![cfg_attr(windows, windows_subsystem = "windows")]
#![forbid(unsafe_op_in_unsafe_fn)]

mod bridge;
mod shell;
mod tray;
mod update;

use std::fs::{self, File, TryLockError};
use std::process::ExitCode;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};

/// How long a tray started after an update waits for the one before it to end.
const REPLACE_WAIT: Duration = Duration::from_secs(20);
const REPLACE_ARG: &str = "--replace";

/// Held while the tray runs, so that there is one. `None` when another has it.
fn lock(file: File, wait: Duration) -> Result<Option<File>> {
    let until = Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(Some(file)),
            Err(TryLockError::WouldBlock) if Instant::now() < until => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(TryLockError::WouldBlock) => return Ok(None),
            Err(TryLockError::Error(error)) => return Err(error).context("the tray's lock"),
        }
    }
}

fn run() -> Result<()> {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let replace = args.iter().any(|a| a == REPLACE_ARG);
    args.retain(|a| a != REPLACE_ARG);
    let install_dir = update::install_dir()?;
    let paths = bridge::Paths::ask(&install_dir, args)?;
    fs::create_dir_all(&paths.config_dir)?;
    let wait = if replace {
        REPLACE_WAIT
    } else {
        Duration::ZERO
    };
    let Some(_lock) = lock(File::create(paths.config_dir.join("tray.lock"))?, wait)? else {
        return Ok(());
    };
    update::clean_up(&install_dir);
    let restart = shell::run(tray::Tray::new(paths.clone()))?;
    if restart {
        // The new tray waits for this one to let go of the lock.
        paths
            .tray_command()
            .arg(REPLACE_ARG)
            .spawn()
            .context("starting the new tray")?;
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            // Windows gives the tray no console: beside the program, where it can be found.
            eprintln!("{error:#}");
            if let Ok(dir) = update::install_dir() {
                let _ = fs::write(dir.join("tray-error.txt"), format!("{error:#}\n"));
            }
            ExitCode::FAILURE
        }
    }
}
