//! Frame Communicator: a voice line to a friend's VR lobby from inside whatever is running on the Steam Frame, with
//! the performance panel of frame-perf-overlay (MIT, © sasaken1102r and contributors), rewritten in Rust.

mod actions;
mod app;
mod autostart;
mod chat;
mod cli;
mod clock;
mod coach;
mod dictate;
mod dump;
mod fake;
mod frames;
mod game;
mod gpu;
mod instance;
mod link;
mod mcp;
mod mcp_tools;
mod menu;
mod profiles;
mod quiet;
mod recording;
mod run;
mod screen;
mod sources;
mod tracking;
mod updates;
mod voice;
mod wake;

use std::os::unix::process::CommandExt;
use std::process::ExitCode;
use std::sync::mpsc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use comm_panel::config::ConfigWatcher;
use comm_panel::paths;

use cli::{Mode, Options};
use instance::Lock;

/// The exit code of a quit from the tab; the unit does not start the app again after it.
const EXIT_QUIT: u8 = 3;

/// Messages go to stderr, which the journal keeps.
struct Log;

impl log::Log for Log {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= log::Level::Info
    }

    fn log(&self, record: &log::Record) {
        // The libraries underneath say little worth keeping below a warning.
        let ours = ["comm", "frame_communicator", "vr_lobby_voice"].iter().any(|own| record.target().starts_with(own));
        if self.enabled(record.metadata()) && (ours || record.level() <= log::Level::Warn) {
            let line = format!("{} {}", record.level(), record.args());
            eprintln!("{line}");
            mcp::remember(line);
        }
    }

    fn flush(&self) {}
}

fn lock_path() -> std::path::PathBuf {
    let dir = paths::runtime_dir();
    if dir == std::path::Path::new("/tmp") {
        // SAFETY: always succeeds.
        let user = unsafe { libc::getuid() };
        return dir.join(format!("frame-communicator-{user}.lock"));
    }
    dir.join("frame-communicator.lock")
}

fn overlay(options: &Options) -> Result<ExitCode> {
    let (wake, woken) = mpsc::channel();
    instance::forward_signals(wake.clone()).context("signals")?;
    let path = lock_path();
    let _lock = loop {
        match instance::lock(&path) {
            Lock::Held(file) => break file,
            // As a service: never toggle (the unit restarts us, which would toggle again and again); wait.
            Lock::Taken(holder) if instance::running_as_service() => {
                log::info!("startup: already running outside the service ({holder:?}); waiting for it to exit");
                if let Ok(wake::Wake::Signal(signal_hook::consts::SIGTERM)) = woken.recv_timeout(Duration::from_secs(2))
                {
                    return Ok(ExitCode::SUCCESS);
                }
            }
            Lock::Taken(holder) => {
                if holder.is_some_and(|pid| instance::signal(pid, signal_hook::consts::SIGUSR1)) {
                    log::info!("startup: already running; showed or hid its panel");
                    return Ok(ExitCode::SUCCESS);
                }
                bail!("seems to be running already, but it can't be signalled ({holder:?})");
            }
        }
    };
    // Without it the app works as before.
    if let Err(error) = mcp::serve(wake.clone()) {
        log::warn!("mcp: {error:#}");
    }
    let mut app = app::App::new(ConfigWatcher::new(options.config.clone()), wake)?;
    let exit = run::run(&mut app, woken);
    drop(app);
    match exit {
        run::Exit::Quit => Ok(ExitCode::from(EXIT_QUIT)),
        run::Exit::Stopped => Ok(ExitCode::SUCCESS),
        run::Exit::Restart => {
            // The same process becomes the new version, so systemd sees nothing. The lock goes with the old image.
            let program = std::env::current_exe().context("where this program is")?;
            // The running file was renamed aside by the update; the new one has its old name.
            let name = program.to_string_lossy();
            let program = name.strip_suffix(" (deleted)").unwrap_or(&name).trim_end_matches(".old").to_owned();
            let error = std::process::Command::new(&program).args(std::env::args_os().skip(1)).exec();
            Err(error).with_context(|| format!("starting {program}"))
        }
    }
}

/// Asks the running copy for its dump and prints it.
fn debug_dump() -> Result<()> {
    let holder = match instance::lock(&lock_path()) {
        Lock::Held(_) => bail!("frame-communicator is not running"),
        Lock::Taken(holder) => holder.context("it is running, but its process id could not be read")?,
    };
    let path = paths::debug_dump_path();
    let _ = std::fs::remove_file(&path);
    if !instance::signal(holder, signal_hook::consts::SIGUSR2) {
        bail!("can't signal process {holder}");
    }
    for _ in 0..30 {
        if let Ok(text) = std::fs::read_to_string(&path) {
            print!("{text}");
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    bail!("no dump from process {holder} after 3 s")
}

fn main() -> ExitCode {
    if log::set_logger(&Log).is_ok() {
        log::set_max_level(log::LevelFilter::Info);
    }
    let options = match cli::parse(std::env::args().skip(1)) {
        Ok(options) => options,
        Err(error) => {
            eprintln!("{error}\n\n{}", cli::USAGE);
            return ExitCode::from(2);
        }
    };
    let done = match &options.mode {
        Mode::Overlay => return overlay(&options).unwrap_or_else(failed),
        Mode::Help => {
            print!("{}", cli::USAGE);
            Ok(())
        }
        Mode::Version => {
            println!("frame-communicator {}", updates::VERSION);
            Ok(())
        }
        Mode::ContrastReport => {
            let (report, passed) = comm_render::theme::contrast_report();
            print!("{report}");
            if passed {
                Ok(())
            } else {
                Err(anyhow::anyhow!("some pairs are below their ratio"))
            }
        }
        Mode::Print => dump::print(&options),
        Mode::DumpPng(path) => dump::panel_png(&options, path),
        Mode::DumpSettingsPng(path) => dump::tab_png(&options, path),
        Mode::DumpFrameTimings => dump::frame_timings(&options),
        Mode::DebugDump => debug_dump(),
        Mode::Mcp => mcp::bridge(),
        Mode::Type(text) => comm_dictate::type_text(text),
        Mode::Ask(text) => {
            let config = ConfigWatcher::new(options.config.clone()).load_initial();
            coach::ask_once(&config, &options.config, text)
        }
        Mode::Transcribe(file) => {
            let config = ConfigWatcher::new(options.config.clone()).load_initial();
            dictate::transcribe_file(&config, &options.config, file).map(|text| println!("{text}"))
        }
    };
    done.map_or_else(failed, |()| ExitCode::SUCCESS)
}

fn failed(error: anyhow::Error) -> ExitCode {
    log::error!("{error:#}");
    ExitCode::FAILURE
}
