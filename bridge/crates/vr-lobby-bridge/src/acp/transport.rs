//! What carries ACP to an agent: two byte streams, one message a line, and a way to end it. For a
//! program the bridge starts, those are its stdin and stdout.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::BoxFuture;
use indexmap::IndexMap;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite};
use tokio::process::Command;
use tokio::sync::watch;
use tokio::time::Instant;

use super::launch::{self, Search};
use crate::process::{self, Tree};
use crate::text::{clean_line, clip};

const STDERR_BYTES: usize = 8 * 1024;
/// How long a program has to end by itself.
pub const KILL_GRACE: Duration = Duration::from_secs(3);

/// The end of a connection, apart from its two streams.
pub trait Control: Send + Sync {
    /// Resolves once the program or the socket is gone.
    fn closed(&self) -> BoxFuture<'static, ()>;
    /// Why it ended, in one bounded line.
    fn last_error(&self) -> String;
    /// The end of what it wrote to stderr, for the player's own eyes.
    fn stderr(&self) -> String {
        String::new()
    }
    fn pid(&self) -> Option<u32> {
        None
    }
    /// Ends it, and everything it started. Resolves once it is gone. The caller drops `input`
    /// first: many agents end when it closes.
    fn close(&self) -> BoxFuture<'static, ()>;
}

/// Where an agent that is not started here finds the room's tools.
#[derive(Debug, Clone, Default, PartialEq)]
pub enum McpReach {
    /// At this node's own `/mcp`.
    #[default]
    Here,
    /// At an address on its computer, and through `shim`, a program there, for an agent that only
    /// takes servers on stdin and stdout.
    Tunnel { url: String, shim: String },
    /// Nowhere: it gets no tools of the room.
    Nowhere,
}

/// What is different about an agent that is not started here.
#[derive(Debug, Clone, Default)]
pub struct Peer {
    /// Its working directory, when that is not this computer's workspace.
    pub cwd: Option<PathBuf>,
    pub mcp: McpReach,
    pub ask_mode: Option<String>,
    pub auto_modes: Vec<String>,
    /// MCP servers of its own computer, which are added to the session's.
    pub extra_mcp: Vec<Value>,
    /// Its files are on another computer's disk, whose links this one cannot follow.
    pub remote_disk: bool,
}

pub struct Transport {
    /// To the agent.
    pub input: Box<dyn AsyncWrite + Send + Unpin>,
    /// From the agent.
    pub output: Box<dyn AsyncRead + Send + Unpin>,
    pub control: Arc<dyn Control>,
    /// None for an agent that runs here.
    pub peer: Option<Arc<Peer>>,
}

/// Why a connection could not be opened: `code` as in `HostError`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct TransportError {
    pub code: &'static str,
    pub message: String,
}

impl TransportError {
    pub fn spawn(message: impl Into<String>) -> Self {
        Self {
            code: "spawn_failed",
            message: message.into(),
        }
    }
}

/// A program to start.
#[derive(Debug, Clone)]
pub struct Launch<'a> {
    pub argv: &'a [String],
    pub cwd: &'a Path,
    /// All of its environment.
    pub env: &'a IndexMap<String, String>,
    /// Shown when the program is not there.
    pub install_hint: Option<&'a str>,
    /// Between asking it to end and killing it.
    pub kill_grace: Duration,
}

/// Looks a variable up as Windows would: without case.
pub fn variable<'a>(env: &'a IndexMap<String, String>, name: &str) -> Option<&'a str> {
    env.get(name)
        .or_else(|| {
            cfg!(windows)
                .then(|| env.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)))
                .flatten()
                .map(|(_, v)| v)
        })
        .map(String::as_str)
}

struct Child {
    tree: Arc<Tree>,
    pid: Option<u32>,
    exit: watch::Receiver<Option<String>>,
    stderr: Arc<Mutex<Vec<u8>>>,
    grace: Duration,
}

fn tail(stderr: &Mutex<Vec<u8>>) -> Vec<u8> {
    stderr.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

async fn exited(mut exit: watch::Receiver<Option<String>>) {
    let _ = exit.wait_for(Option::is_some).await;
}

impl Control for Child {
    fn closed(&self) -> BoxFuture<'static, ()> {
        Box::pin(exited(self.exit.clone()))
    }

    fn last_error(&self) -> String {
        let lines: Vec<String> = String::from_utf8_lossy(&tail(&self.stderr))
            .lines()
            .map(|l| clean_line(l, 200))
            .filter(|l| !l.is_empty())
            .collect();
        let last = clip(&lines[lines.len().saturating_sub(3)..].join(" | "), 240);
        let how = self
            .exit
            .borrow()
            .clone()
            .unwrap_or_else(|| "connection closed".into());
        if last.is_empty() {
            format!("({how}).")
        } else {
            format!("({how}). Its last words: {last}")
        }
    }

    fn stderr(&self) -> String {
        crate::text::clean_text(&String::from_utf8_lossy(&tail(&self.stderr)), 4000)
    }

    fn pid(&self) -> Option<u32> {
        self.exit.borrow().is_none().then_some(self.pid).flatten()
    }

    fn close(&self) -> BoxFuture<'static, ()> {
        let (tree, exit, grace) = (self.tree.clone(), self.exit.clone(), self.grace);
        Box::pin(async move {
            async fn gone(tree: &Tree, exit: &watch::Receiver<Option<String>>, within: Duration) {
                let until = Instant::now() + within;
                while (exit.borrow().is_none() || tree.lives()) && Instant::now() < until {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            }
            tree.terminate();
            gone(&tree, &exit, grace).await;
            // Also those it started, after it has ended itself.
            tree.kill();
            exited(exit.clone()).await;
            gone(&tree, &exit, Duration::from_millis(500)).await;
        })
    }
}

/// Starts the program, without a shell in between.
pub fn start(launch: &Launch<'_>) -> Result<Transport, TransportError> {
    let program = launch.argv.first().map_or("", String::as_str);
    let shown = clean_line(program, 80);
    let missing = || {
        let hint = launch
            .install_hint
            .map(|h| format!(" {h}"))
            .unwrap_or_default();
        TransportError::spawn(format!("\"{shown}\" was not found on this computer.{hint}"))
    };
    let search = Search {
        windows: cfg!(windows),
        path: variable(launch.env, "PATH").unwrap_or_default(),
        pathext: variable(launch.env, "PATHEXT").unwrap_or_default(),
        cwd: launch.cwd,
    };
    let file = launch::find_program(program, &search, launch::is_program).ok_or_else(missing)?;
    let mut command = Command::new(file);
    command
        .args(&launch.argv[1..])
        .current_dir(launch.cwd)
        .env_clear()
        .envs(launch.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    process::prepare(&mut command);
    let mut child = command.spawn().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => missing(),
        std::io::ErrorKind::InvalidInput => TransportError::spawn(format!(
            "\"{shown}\" is a .cmd or .bat file, and one of its arguments cannot be passed to it safely."
        )),
        kind => TransportError::spawn(format!("\"{shown}\" could not be started ({kind}).")),
    })?;
    let tree = Arc::new(Tree::of(&child));
    let pid = child.id();
    let (Some(stdin), Some(stdout), Some(mut errors)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        return Err(TransportError::spawn(
            "its input and output could not be opened",
        ));
    };
    let stderr = Arc::new(Mutex::new(Vec::new()));
    tokio::spawn({
        let stderr = stderr.clone();
        async move {
            let mut chunk = [0; 4096];
            while let Ok(read @ 1..) = errors.read(&mut chunk).await {
                let mut kept = stderr.lock().unwrap_or_else(|e| e.into_inner());
                kept.extend_from_slice(&chunk[..read]);
                let extra = kept.len().saturating_sub(STDERR_BYTES);
                kept.drain(..extra);
            }
        }
    });
    let (report, exit) = watch::channel(None);
    tokio::spawn(async move {
        let how = match child.wait().await {
            Ok(status) => match status.code() {
                Some(code) => format!("exit code {code}"),
                None => status.to_string(),
            },
            Err(e) => format!("lost: {e}"),
        };
        // What it said last should be read before anyone asks why it ended.
        tokio::time::sleep(Duration::from_millis(30)).await;
        let _ = report.send(Some(how));
    });
    Ok(Transport {
        input: Box::new(stdin),
        output: Box::new(stdout),
        peer: None,
        control: Arc::new(Child {
            tree,
            pid,
            exit,
            stderr,
            grace: launch.kill_grace,
        }),
    })
}
