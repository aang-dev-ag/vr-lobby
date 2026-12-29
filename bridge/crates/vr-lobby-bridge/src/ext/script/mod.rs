//! The scripts of extensions: what a conversation action does, written in a file.
//!
//! A script is a set of handlers, one per action it takes, in a language this bridge has built in
//! ([`runtime`]; Rhai for now). A handler gets what is known as data, and can do one thing only:
//! ask the bridge for some of a short list of things ([`Asked`]). It has no files, no network, no
//! processes and no environment, and what it asks for is carried out afterwards by the bridge,
//! which checks each of them ([`crate::hosted`]).
//!
//! Scripts never run on the threads that serve the page, the agents and the tools: they have a
//! thread of their own ([`Scripts`]), which is given one call at a time through a short queue.
//! Whoever calls waits a bounded time and does what is compiled in when no answer comes. A call
//! is stopped from outside through its [`Ctl`], which the language looks at on every step.

mod host;
mod rhai_lang;

use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::strings::Strings;

pub use host::{Script, Scripts};
pub use rhai_lang::limits;

/// How long a handler may run, by the clock.
pub const CALL_LIMIT: Duration = Duration::from_millis(100);
/// How long whoever called waits for the answer, the time in the queue included.
pub const WAIT_LIMIT: Duration = Duration::from_millis(400);
/// Calls that wait for the thread. One more is not taken: its action does what is compiled in.
pub const QUEUE: usize = 16;
/// After so many calls in a row that had to be stopped, a script is not called again until the
/// files are read anew.
pub const STRIKES: u32 = 3;
/// What one call may ask for.
pub const MAX_ASKED: usize = 16;
/// The longest text a script hands over, in characters.
pub const MAX_TEXT: usize = 400;
pub const MAX_SOURCE_BYTES: usize = 64 * 1024;

/// Why a call was stopped from outside.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Why {
    /// It ran longer than [`CALL_LIMIT`], or nobody waited for it any more.
    Timeout = 1,
    /// The files were read anew.
    Reload = 2,
    /// The conversation it was called for is closed.
    ConversationEnded = 3,
    /// The bridge is stopping.
    Shutdown = 4,
}

impl Why {
    fn of(code: u8) -> Option<Self> {
        Some(match code {
            1 => Self::Timeout,
            2 => Self::Reload,
            3 => Self::ConversationEnded,
            4 => Self::Shutdown,
            _ => return None,
        })
    }
}

impl std::fmt::Display for Why {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Timeout => "it took too long",
            Self::Reload => "the files were read anew",
            Self::ConversationEnded => "its conversation was closed",
            Self::Shutdown => "the bridge is stopping",
        })
    }
}

/// How a call ended without a result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    /// Stopped from outside.
    Stopped(Why),
    /// Stopped by a limit of the sandbox: steps, depth of calls, size of a value.
    Limit(String),
    /// The script's own error.
    Error(String),
    /// Too many calls wait already.
    Busy,
    /// It was stopped [`STRIKES`] times in a row.
    Disabled,
    /// No script takes this action.
    Missing,
}

impl Failure {
    /// Whether the script had to be stopped, which counts against it.
    fn killed(&self) -> bool {
        matches!(self, Self::Stopped(Why::Timeout) | Self::Limit(_))
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Stopped(why) => write!(f, "stopped: {why}"),
            Self::Limit(what) => write!(f, "stopped by a limit: {what}"),
            Self::Error(what) => write!(f, "error: {what}"),
            Self::Busy => f.write_str("too many calls wait already"),
            Self::Disabled => f.write_str("it was stopped too often and is off until a reload"),
            Self::Missing => f.write_str("no script takes this"),
        }
    }
}

/// The switch that stops one call. The language looks at it on every step.
pub struct Ctl {
    own: AtomicU8,
    /// Of all calls of the same [`Scripts`].
    all: Arc<AtomicU8>,
    /// Set when the call starts to run: the time in the queue does not count.
    deadline: OnceLock<Instant>,
    /// The conversation it was called for.
    convo: Option<String>,
}

impl Ctl {
    fn new(all: Arc<AtomicU8>, convo: Option<String>) -> Self {
        Self {
            own: AtomicU8::new(0),
            all,
            deadline: OnceLock::new(),
            convo,
        }
    }

    /// Stops the call. The first reason given stays.
    pub fn stop(&self, why: Why) {
        let _ = self
            .own
            .compare_exchange(0, why as u8, Ordering::Relaxed, Ordering::Relaxed);
    }

    fn start(&self, limit: Duration) {
        let _ = self.deadline.set(Instant::now() + limit);
    }

    /// Whether it was told to stop. Two loads; for every step.
    pub fn told(&self) -> Option<Why> {
        Why::of(self.own.load(Ordering::Relaxed))
            .or_else(|| Why::of(self.all.load(Ordering::Relaxed)))
    }

    /// The same, and whether its time is up.
    pub fn stopped(&self) -> Option<Why> {
        self.told().or_else(|| {
            let late = self.deadline.get().is_some_and(|at| Instant::now() >= *at);
            late.then_some(Why::Timeout)
        })
    }
}

/// What a script can ask the bridge for. `which` names a conversation by its key (`c2`) or by
/// its id; the bridge decides whether it is one this player may do that to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Asked {
    /// Start a new conversation and bring it to the front.
    New,
    /// Bring a conversation to the front, opening it if it is an earlier one.
    Open(String),
    /// Once the conversation just asked for is ready, say `ready`; if it does not come up,
    /// `failed`.
    Then {
        ready: String,
        failed: String,
    },
    /// End the process of one that is idle and not in front, until it is chosen again.
    Park(String),
    Archive(String),
    Unarchive(String),
    Rename {
        which: String,
        title: String,
    },
    /// Hand it to the Claude desktop app.
    Desktop(String),
    /// A word of the lobby, in the conversation the action was said in or in `convo`.
    Note {
        text: String,
        convo: Option<String>,
    },
    /// The conversations, by id, that the numbers the player says next count in.
    Numbered(Vec<String>),
    /// A line for the bridge's log.
    Log(String),
}

/// What a call gave.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Returned {
    pub asked: Vec<Asked>,
    /// What the handler returned, if a text: the lobby's answer to what was said.
    pub said: Option<String>,
}

/// What a call is made with, beside its data.
pub struct Within {
    pub ctl: Arc<Ctl>,
    /// What the lobby says, for a script to take its words from.
    pub strings: Arc<Strings>,
}

/// A script that was read and found usable.
pub trait Program: Send + Sync {
    /// Whether it has this handler.
    fn has(&self, handler: &str) -> bool;

    /// Runs a handler. It must return soon after `within.ctl` says to stop, and must leave
    /// nothing behind: the next call starts from nothing.
    fn call(&self, handler: &str, input: &Value, within: Within) -> Result<Returned, Failure>;
}

/// Whether a runtime confines the scripts it runs. Every [`Runtime`] has to say; there is no
/// default, so that adding one forces the answer.
///
/// A runtime may say [`Confinement::Sandboxed`] only when all of this holds for every script it
/// can be given, whatever the script contains:
///
/// 1. **Nothing reaches outside.** The script has no way to files, the network, processes, the
///    environment or the clock, and none to load more code (`import`, `eval`, native libraries).
/// 2. **Effects go through the host API only.** All a script can cause is what it asks the
///    bridge for ([`Asked`]), which the bridge checks and carries out itself, and its answer.
/// 3. **It is bounded.** Steps, depth of calls and the size of every value are limited, and a
///    call keeps nothing for the next.
/// 4. **It can be stopped.** The runtime looks at the call's [`Ctl`] often enough that a call
///    ends soon after it is told to, with no step that waits (no `sleep`, no blocking input).
///
/// A runtime that cannot show all four says [`Confinement::Unsandboxed`], and its scripts pass
/// the gate of [`crate::ext::trust`]. For a runtime that claims the sandbox, a test pins what
/// the claim rests on (`script/tests/sandbox.rs`) and fails when its set-up is loosened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Confinement {
    Sandboxed,
    Unsandboxed,
}

/// A language that scripts can be written in. Adding one means building it into the bridge
/// behind this, with the same things to ask for, and saying whether it has the sandbox.
pub trait Runtime: Send + Sync {
    fn language(&self) -> &'static str;

    /// Whether scripts of this runtime are confined, as [`Confinement`] defines it. A runtime
    /// that is not sure says [`Confinement::Unsandboxed`].
    fn confinement(&self) -> Confinement;

    /// Reads a script. `Err`: why it cannot be used.
    fn load(&self, source: &str) -> Result<Box<dyn Program>, String>;
}

/// Finds the runtime of a language. The bridge's own is [`runtime`].
pub type Runtimes<'a> = &'a dyn Fn(&str) -> Option<&'static dyn Runtime>;

/// The languages this bridge has.
pub fn languages() -> Vec<&'static str> {
    vec![rhai_lang::LANGUAGE]
}

pub fn runtime(language: &str) -> Option<&'static dyn Runtime> {
    (language == rhai_lang::LANGUAGE).then(|| rhai_lang::runtime() as &dyn Runtime)
}

/// The language of a file with this name, when its ending says it.
pub fn language_of(file: &str) -> Option<&'static str> {
    file.ends_with(".rhai").then_some(rhai_lang::LANGUAGE)
}

/// The handler that takes an action or an event: its name with `_` for each `.`.
pub fn handler_of(action: &str) -> String {
    action.replace('.', "_")
}

/// Whether this can be the name of an action: words of a-z, 0-9 and `_`, with dots between.
pub fn is_action(name: &str) -> bool {
    let word = |w: &str| {
        w.starts_with(|c: char| c.is_ascii_lowercase())
            && w.chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
    };
    name.len() <= 64 && name.contains('.') && name.split('.').all(word)
}

#[cfg(test)]
mod tests;
