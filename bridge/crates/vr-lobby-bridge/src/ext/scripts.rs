//! Reads the scripts that extensions name in their `[[script]]` entries.

use super::Seen;
use super::manifest::{DIR, Extension};
use super::script::{self, Script};
use crate::host_commands;

/// A script's file is a plain name beside `extension.toml`: nothing leads out of the folder.
fn is_file_name(name: &str) -> bool {
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.';
    name.len() <= 64 && !name.starts_with('.') && name.chars().all(plain)
}

/// One entry, as a script and the actions it takes.
fn one(
    extension: &Extension,
    entry: &super::manifest::ScriptEntry,
    seen: &mut Seen,
) -> Result<(Script, Vec<String>), String> {
    if !is_file_name(&entry.file) {
        return Err("a script is a file beside extension.toml, named by its name alone".into());
    }
    let language = entry
        .language
        .as_deref()
        .or_else(|| script::language_of(&entry.file))
        .ok_or("say which language it is in, such as language = \"rhai\"")?;
    let Some(runtime) = script::runtime(language) else {
        return Err(format!(
            "this bridge has no language \"{language}\" (it has: {}); a later bridge may",
            script::languages().join(", ")
        ));
    };
    let file = extension.dir.join(&entry.file);
    // A link could lead anywhere.
    if std::fs::symlink_metadata(&file).is_ok_and(|info| !info.is_file()) {
        return Err("it is not a file".into());
    }
    let source = seen
        .read(&file)?
        .ok_or("it is said to be there, and is not")?;
    let program = runtime.load(&source)?;
    if entry.actions.is_empty() {
        return Err("it takes no action".into());
    }
    for action in &entry.actions {
        if !script::is_action(action) {
            return Err(format!(
                "\"{action}\" is no name for an action: words of a-z, 0-9 and _, with dots between"
            ));
        }
        // Whether the agent's tools are approved unasked is the player's word alone.
        if host_commands::OWN_ONLY.iter().any(|own| own == action) {
            return Err(format!("\"{action}\" is not for a script"));
        }
        let handler = script::handler_of(action);
        if !program.has(&handler) {
            return Err(format!(
                "it has no function {handler}(ctx) for \"{action}\""
            ));
        }
    }
    let name = format!("{DIR}/{}/{}", extension.name, entry.file);
    Ok((
        Script::new(name, program, entry.fresh_list),
        entry.actions.clone(),
    ))
}

/// The scripts of these extensions, lowest layer first. One that cannot be used is named in
/// `wrong` and left out; the others are taken. `Ok` per extension: how many it gave.
pub fn read(
    extensions: &[Extension],
    seen: &mut Seen,
    wrong: &mut Vec<String>,
) -> (Vec<(Script, Vec<String>)>, Vec<usize>) {
    let mut scripts = Vec::new();
    let mut counts = Vec::new();
    for extension in extensions {
        let before = scripts.len();
        for entry in &extension.scripts {
            match one(extension, entry, seen) {
                Ok(script) => scripts.push(script),
                Err(why) => wrong.push(format!(
                    "{DIR}/{}/{}: skipped: {why}",
                    extension.name, entry.file
                )),
            }
        }
        counts.push(scripts.len() - before);
    }
    (scripts, counts)
}
