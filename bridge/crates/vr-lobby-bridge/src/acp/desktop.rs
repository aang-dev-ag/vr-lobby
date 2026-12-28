//! The Claude desktop app and a conversation of the hosted agent: who has it open, and how it gets
//! there. Off unless `features.claude_desktop_handoff` is set.
//!
//! A conversation of Claude Code is one file, whoever started it, and the desktop app goes on with
//! one that the adapter made (`claude --desktop --resume <id>`: the same id, the same file). Two
//! processes that have it open at once do not see each other's turns, so one side has it at a time.
//! Claude Code keeps a list of the sessions that have a process (`~/.claude/sessions/<pid>.json`),
//! which is how the bridge knows that the app has one; nothing outside the app can close a session
//! of it. All of this was seen with Claude Code 2.1.358 on Windows 11 on 2026-12-27, and none of it
//! is a documented interface except the command.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::Value;

const DESKTOP_ENTRYPOINT: &str = "claude-desktop";
const MAX_SESSION_FILES: usize = 256;
const MAX_SESSION_FILE_BYTES: u64 = 64 * 1024;
const OPEN_TIMEOUT: Duration = Duration::from_secs(30);
const NOT_HANDABLE: &str = "Only a conversation of Claude Code in which something was said can be opened in the desktop app.";

pub trait Desktop: Send + Sync {
    /// Whether this is a conversation of Claude Code that is on this computer.
    fn has(&self, id: &str) -> bool;
    /// Whether the desktop app has a process for it now.
    fn holds(&self, id: &str) -> bool;
    /// Opens it in the desktop app. Nothing else may have it open. The error is for the player.
    fn open(&self, id: &str, cwd: &Path) -> BoxFuture<'static, Result<(), String>>;
}

/// What a session id of Claude Code looks like. Nothing else is ever put on a command line.
fn is_session_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

#[cfg(unix)]
fn alive(pid: i64) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    if pid <= 0 {
        return false;
    }
    // SAFETY: signal 0 only asks whether the process is there.
    let answered = unsafe { libc::kill(pid, 0) } == 0;
    answered || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(windows)]
fn alive(pid: i64) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let Ok(pid) = u32::try_from(pid) else {
        return false;
    };
    // SAFETY: the handle is checked and closed; `code` is a valid place for one u32.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return false;
        }
        let mut code = 0;
        let asked = GetExitCodeProcess(process, &mut code) != 0;
        CloseHandle(process);
        asked && code == STILL_ACTIVE as u32
    }
}

pub struct ClaudeDesktop {
    home: PathBuf,
}

impl ClaudeDesktop {
    /// Claude Code's own folder: `CLAUDE_CONFIG_DIR`, or `~/.claude`.
    pub fn new() -> Option<Self> {
        let home = std::env::var_os("CLAUDE_CONFIG_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| Some(crate::paths::home_dir()?.join(".claude")))?;
        Some(Self { home })
    }

    pub fn at(home: PathBuf) -> Self {
        Self { home }
    }
}

impl Desktop for ClaudeDesktop {
    fn has(&self, id: &str) -> bool {
        if !is_session_id(id) {
            return false;
        }
        let Ok(projects) = std::fs::read_dir(self.home.join("projects")) else {
            return false;
        };
        let file = format!("{id}.jsonl");
        projects.flatten().any(|p| p.path().join(&file).is_file())
    }

    fn holds(&self, id: &str) -> bool {
        if !is_session_id(id) {
            return false;
        }
        let Ok(sessions) = std::fs::read_dir(self.home.join("sessions")) else {
            return false; // No Claude Code here, or none running.
        };
        sessions
            .flatten()
            .filter(|e| {
                e.file_name().to_str().is_some_and(|n| {
                    n.strip_suffix(".json").is_some_and(|pid| {
                        !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit())
                    })
                })
            })
            .take(MAX_SESSION_FILES)
            .filter(|e| {
                e.metadata()
                    .is_ok_and(|m| m.is_file() && m.len() <= MAX_SESSION_FILE_BYTES)
            })
            .filter_map(|e| serde_json::from_slice::<Value>(&std::fs::read(e.path()).ok()?).ok())
            .any(|entry| {
                entry["sessionId"] == id
                    && entry["entrypoint"] == DESKTOP_ENTRYPOINT
                    && entry["pid"].as_i64().is_some_and(alive)
            })
    }

    fn open(&self, id: &str, cwd: &Path) -> BoxFuture<'static, Result<(), String>> {
        let there = self.has(id);
        let held = self.holds(id);
        let (id, cwd) = (id.to_owned(), cwd.to_owned());
        Box::pin(async move {
            if !there {
                return Err(NOT_HANDABLE.into());
            }
            if held {
                return Ok(());
            }
            match tokio::time::timeout(OPEN_TIMEOUT, run_in_console(&id, &cwd)).await {
                Ok(Some(0)) => Ok(()),
                Ok(Some(_)) => Err(
                    "The Claude desktop app did not take the conversation. Something else may have it open."
                        .into(),
                ),
                Ok(None) | Err(_) => Err(
                    "The Claude desktop app could not be asked: the \"claude\" command (2.1.285 or newer) did not run."
                        .into(),
                ),
            }
        })
    }
}

/// Runs the command in a console of its own, which it insists on, and gives its exit code.
/// `id` has passed [`is_session_id`].
#[cfg(windows)]
async fn run_in_console(id: &str, cwd: &Path) -> Option<i32> {
    // `start` gives it a window, minimised, and does not hand its exit code on: a wrapper writes
    // that to a file.
    let scratch = tempfile::tempdir().ok()?;
    let wrapper = scratch.path().join("open.cmd");
    let out = scratch.path().join("exit.txt");
    let script = format!(
        "@echo off\r\nclaude --desktop --resume {id}\r\n>\"%~dp0exit.txt\" echo %errorlevel%\r\n"
    );
    std::fs::write(&wrapper, script).ok()?;
    let mut command = tokio::process::Command::new("cmd.exe");
    command
        .args([
            "/d", "/c", "start", "", "/min", "/wait", "cmd.exe", "/d", "/c",
        ])
        .arg(&wrapper)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command.status().await.ok()?;
    std::fs::read_to_string(out).ok()?.trim().parse().ok()
}

/// Not verified on these systems: `script` lends it a terminal. macOS takes the command as
/// arguments, Linux as one string.
#[cfg(unix)]
async fn run_in_console(id: &str, cwd: &Path) -> Option<i32> {
    let mut command = tokio::process::Command::new("script");
    if cfg!(target_os = "macos") {
        command.args(["-q", "/dev/null", "claude", "--desktop", "--resume", id]);
    } else {
        command.args([
            "-qec",
            &format!("claude --desktop --resume {id}"),
            "/dev/null",
        ]);
    }
    command
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command.status().await.ok()?.code()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "01234567-89ab-cdef-0123-456789abcdef";

    #[test]
    fn a_conversation_is_found_and_who_holds_it() {
        let home = tempfile::tempdir().unwrap();
        let desktop = ClaudeDesktop::at(home.path().into());
        assert!(!desktop.has(ID) && !desktop.holds(ID));
        let project = home.path().join("projects").join("-tmp-x");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join(format!("{ID}.jsonl")), "{}").unwrap();
        assert!(desktop.has(ID));
        assert!(!desktop.has("../x"));

        let sessions = home.path().join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        let pid = std::process::id();
        let entry = |entrypoint: &str| {
            serde_json::json!({ "sessionId": ID, "entrypoint": entrypoint, "pid": pid }).to_string()
        };
        std::fs::write(sessions.join(format!("{pid}.json")), entry("cli")).unwrap();
        assert!(!desktop.holds(ID), "only the desktop app's own");
        std::fs::write(
            sessions.join(format!("{pid}.json")),
            entry("claude-desktop"),
        )
        .unwrap();
        assert!(desktop.holds(ID));
    }
}
