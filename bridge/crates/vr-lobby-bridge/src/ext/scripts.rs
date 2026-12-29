//! Reads the scripts that extensions name in their `[[script]]` entries.

use super::Seen;
use super::manifest::Extension;
use super::script::{self, Runtimes, Script};
use super::trust::{self, Approvals, Blocked, Why};
use crate::host_commands;

/// Why a script is not in use.
enum Skipped {
    /// It cannot be used as it is.
    Wrong(String),
    /// The gate holds it back until the owner approves it.
    Blocked(Box<Blocked>),
}

impl<T: Into<String>> From<T> for Skipped {
    fn from(why: T) -> Self {
        Self::Wrong(why.into())
    }
}

/// What the scripts of the extensions came to.
#[derive(Default)]
pub struct Read {
    /// Each script in use with the actions it takes, lowest layer first.
    pub scripts: Vec<(Script, Vec<String>)>,
    /// Per extension: how many it gave.
    pub counts: Vec<usize>,
    /// Those that wait for the owner's approval.
    pub blocked: Vec<Blocked>,
    /// Those that run without a sandbox, each with why it may.
    pub unsandboxed: Vec<String>,
}

/// A script's file is a plain name beside `extension.toml`: nothing leads out of the folder.
fn is_file_name(name: &str) -> bool {
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.';
    name.len() <= 64 && !name.starts_with('.') && name.chars().all(plain)
}

/// One entry, as a script and the actions it takes.
fn one(
    extension: &Extension,
    entry: &super::manifest::ScriptEntry,
    runtimes: Runtimes,
    approvals: &Approvals,
    seen: &mut Seen,
) -> Result<(Script, Vec<String>), Skipped> {
    if !is_file_name(&entry.file) {
        return Err("a script is a file beside extension.toml, named by its name alone".into());
    }
    let language = entry
        .language
        .as_deref()
        .or_else(|| script::language_of(&entry.file))
        .ok_or("say which language it is in, such as language = \"rhai\"")?;
    let Some(runtime) = runtimes(language) else {
        return Err(format!(
            "this bridge has no language \"{language}\" (it has: {}); a later bridge may",
            script::languages().join(", ")
        )
        .into());
    };
    let file = extension.dir.join(&entry.file);
    // A link could lead anywhere.
    if std::fs::symlink_metadata(&file).is_ok_and(|info| !info.is_file()) {
        return Err("it is not a file".into());
    }
    let source = seen
        .read(&file)?
        .ok_or("it is said to be there, and is not")?;
    let name = format!("{}/{}", extension.shown(), entry.file);
    // The gate, before the runtime sees a byte of it: reading a script may already run it in a
    // runtime that is not confined. The origin is the one the extension was read with, and the
    // approval is of this very text.
    let hash = trust::hash_of(&source);
    let approved = approvals.has(&hash, language);
    let cleared = trust::clear(runtime.confinement(), &extension.origin, approved).map_err(
        |trust::Held| {
            Skipped::Blocked(Box::new(Blocked {
                name: name.clone(),
                extension: extension.name.clone(),
                origin: extension.origin.clone(),
                language: language.to_owned(),
                refused: approvals.is_refused(&hash, language),
                hash,
            }))
        },
    )?;
    let program = runtime.load(&source)?;
    if entry.actions.is_empty() {
        return Err("it takes no action".into());
    }
    for action in &entry.actions {
        if !script::is_action(action) {
            return Err(format!(
                "\"{action}\" is no name for an action: words of a-z, 0-9 and _, with dots between"
            )
            .into());
        }
        // Whether the agent's tools are approved unasked is the player's word alone.
        if host_commands::OWN_ONLY.iter().any(|own| own == action) {
            return Err(format!("\"{action}\" is not for a script").into());
        }
        let handler = script::handler_of(action);
        if !program.has(&handler) {
            return Err(format!("it has no function {handler}(ctx) for \"{action}\"").into());
        }
    }
    Ok((
        Script::new(name, program, entry.fresh_list, cleared),
        entry.actions.clone(),
    ))
}

/// What `config check` and the log say of a script that runs without a sandbox.
fn unsandboxed(script: &Script) -> Option<String> {
    let why = match script.cleared.why() {
        Why::Sandboxed => return None,
        Why::OwnUnsandboxed => "it is from this PC",
        Why::Approved => "it came from elsewhere and you approved it",
    };
    Some(format!("{}: runs NOT sandboxed: {why}", script.name))
}

/// The scripts of these extensions, lowest layer first. One that cannot be used is named in
/// `wrong` and left out, one the gate holds back is in [`Read::blocked`]; the others are taken.
pub fn read(
    extensions: &[Extension],
    runtimes: Runtimes,
    approvals: &Approvals,
    seen: &mut Seen,
    wrong: &mut Vec<String>,
) -> Read {
    let mut read = Read::default();
    for extension in extensions {
        let before = read.scripts.len();
        for entry in &extension.scripts {
            match one(extension, entry, runtimes, approvals, seen) {
                Ok(script) => {
                    read.unsandboxed.extend(unsandboxed(&script.0));
                    read.scripts.push(script);
                }
                Err(Skipped::Blocked(blocked)) => read.blocked.push(*blocked),
                Err(Skipped::Wrong(why)) => wrong.push(format!(
                    "{}/{}: skipped: {why}",
                    extension.shown(),
                    entry.file
                )),
            }
        }
        read.counts.push(read.scripts.len() - before);
    }
    read
}
