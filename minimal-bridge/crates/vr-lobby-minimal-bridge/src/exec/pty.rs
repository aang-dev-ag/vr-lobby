//! A `pty` program: run in a terminal of its own, so that it behaves as for a person. What it
//! writes and is written to passes as bytes; its record and its end are a [`Process`]'s.

use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use tokio::process::Command;
use tokio::runtime::Handle;
use vr_lobby_minimal_bridge_proto::TerminalSize;

use super::Refusal;
use super::stdio::Process;
use crate::contracts::locked;
use crate::process::Tree;

const CHUNK: usize = 32 * 1024;
const DEFAULT: TerminalSize = TerminalSize { cols: 80, rows: 24 };
/// How long a program that was asked to end may take.
const END_GRACE: Duration = Duration::from_secs(2);
/// How long output is still read after the program ended.
const DRAIN: Duration = Duration::from_secs(1);

/// The bridge's end of the terminal, until it hangs up.
pub struct Terminal(Mutex<Option<Box<dyn MasterPty + Send>>>);

fn size(size: TerminalSize) -> PtySize {
    PtySize {
        rows: size.rows.clamp(1, 1000),
        cols: size.cols.clamp(1, 1000),
        pixel_width: 0,
        pixel_height: 0,
    }
}

impl Terminal {
    pub fn resize(&self, to: TerminalSize) -> Result<(), Refusal> {
        let master = locked(&self.0);
        let master = master.as_ref();
        master
            .ok_or_else(|| Refusal::new("not_found", "the program has ended"))?
            .resize(size(to))
            .map_err(|_| Refusal::new("failed", "the terminal cannot be resized"))
    }

    pub fn close(&self) {
        locked(&self.0).take();
    }
}

fn failed<E>(_: E) -> Refusal {
    Refusal::new("failed", "no terminal can be made for the program")
}

/// The same program, arguments, folder and variables, for a terminal. `clean` is `clean_env`.
fn builder(command: &Command, clean: bool) -> CommandBuilder {
    let command = command.as_std();
    let mut builder = CommandBuilder::new(command.get_program());
    builder.args(command.get_args());
    if let Some(cwd) = command.get_current_dir() {
        builder.cwd(cwd);
    }
    if clean {
        builder.env_clear();
    }
    builder.env("TERM", "xterm-256color");
    for (name, value) in command.get_envs() {
        match value {
            Some(value) => builder.env(name, value),
            None => builder.env_remove(name),
        }
    }
    builder
}

fn tree(child: &(dyn Child + Send + Sync)) -> Tree {
    // In a terminal it leads a session, and so a group, of its own.
    #[cfg(unix)]
    {
        Tree::of_group(child.process_id())
    }
    #[cfg(windows)]
    {
        Tree::of_handle(child.as_raw_handle())
    }
}

/// Starts `command`, which [`super::launch::command`] made.
pub fn start(
    command: &Command,
    clean: bool,
    terminal: Option<TerminalSize>,
    names: [String; 3],
) -> Result<Arc<Process>, Refusal> {
    let pair = native_pty_system()
        .openpty(size(terminal.unwrap_or(DEFAULT)))
        .map_err(failed)?;
    let child = pair
        .slave
        .spawn_command(builder(command, clean))
        .map_err(|e| Refusal::new("failed", format!("could not start the program: {e}")))?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(failed)?;
    let mut writer = pair.master.take_writer().map_err(failed)?;
    let tree = tree(child.as_ref());
    let master = Terminal(Mutex::new(Some(pair.master)));
    let (process, mut input) = Process::new(names, tree, true, Some(master));

    let writing = process.clone();
    std::thread::spawn(move || {
        while let Some(data) = input.blocking_recv() {
            if writer
                .write_all(&data)
                .and_then(|()| writer.flush())
                .is_err()
            {
                return;
            }
            writing.written(data.len());
        }
    });
    let (reading, runtime) = (process.clone(), Handle::current());
    let read = tokio::task::spawn_blocking(move || {
        let mut chunk = vec![0u8; CHUNK];
        while let Ok(length @ 1..) = reader.read(&mut chunk) {
            runtime.block_on(reading.keep_stdout(STANDARD.encode(&chunk[..length])));
        }
    });
    tokio::spawn(supervise(process.clone(), child, read));
    Ok(process)
}

async fn supervise(
    process: Arc<Process>,
    mut child: Box<dyn Child + Send + Sync>,
    read: tokio::task::JoinHandle<()>,
) {
    let mut closing = process.closing();
    let mut killer = child.clone_killer();
    let mut waiting = tokio::task::spawn_blocking(move || child.wait());
    let own = tokio::select! {
        status = &mut waiting => Some(status),
        _ = closing.wait_for(|closing| *closing) => None,
    };
    let status = match own {
        Some(status) => status,
        None => {
            process.stop_input();
            process.tree().terminate();
            match tokio::time::timeout(END_GRACE, &mut waiting).await {
                Ok(status) => status,
                Err(_) => {
                    process.tree().kill();
                    let _ = killer.kill();
                    waiting.await
                }
            }
        }
    };
    process.tree().finish();
    process.stop_input();
    tokio::time::sleep(DRAIN).await;
    process.hang_up();
    let _ = tokio::time::timeout(END_GRACE, read).await;
    let code = status.ok().and_then(Result::ok);
    process.exited(code.map(|status| status.exit_code() as i32), None);
}
