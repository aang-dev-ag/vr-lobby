//! Splits a configured command into its program and arguments, so that it starts without a shell,
//! and fills its `{name}` places. Nothing else is expanded: no variables, no globs, no `~`.
//!
//! - Blanks separate arguments.
//! - `'…'` takes everything as it is.
//! - `"…"` takes everything as it is, except that `\"` is a quote and `\\` a backslash.
//! - Outside quotes a backslash escapes a blank, a quote or a backslash. Before anything else it
//!   is an ordinary character, so that `C:\Tools\agent.exe` stays whole.
//! - An argument that starts with exactly two backslashes keeps both: it is a Windows network path.

use std::collections::BTreeMap;
use std::iter::Peekable;
use std::str::Chars;

/// The place that stands for the temporary file of an `exec.run`.
pub const FILE_PLACEHOLDER: &str = "file";
const MAX_VALUE_LEN: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ArgvError {
    #[error("the command has a {0} that is never closed")]
    Unclosed(char),
    #[error("the command is empty")]
    Empty,
    #[error("the placeholder {{{0}}} is not allowed")]
    NotAllowed(String),
    #[error("the value of {{{0}}} is not 1 to 64 of A-Z, a-z, 0-9, _ and -")]
    BadValue(String),
    #[error("no value was given for {{{0}}}")]
    Missing(String),
}

/// At least the program.
pub fn split(line: &str) -> Result<Vec<String>, ArgvError> {
    let mut argv = Vec::new();
    let mut word = String::new();
    let mut in_word = false;
    let mut quote = None;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if quote == Some('\'') {
            if c == '\'' {
                quote = None;
            } else {
                word.push(c);
            }
        } else if c == '\\' && word.is_empty() && starts_network_path(&chars) {
            word.push(c);
            word.extend(chars.next());
            in_word = true;
        } else if c == '\\' {
            let escapes = chars.peek().is_some_and(|&next| match quote {
                Some(_) => matches!(next, '"' | '\\'),
                None => next.is_whitespace() || matches!(next, '"' | '\'' | '\\'),
            });
            let taken = if escapes { chars.next() } else { Some(c) };
            word.extend(taken);
            in_word = true;
        } else if quote == Some(c) {
            quote = None;
        } else if quote.is_some() {
            word.push(c);
        } else if c == '"' || c == '\'' {
            quote = Some(c);
            in_word = true;
        } else if c.is_whitespace() {
            if in_word {
                argv.push(std::mem::take(&mut word));
            }
            in_word = false;
        } else {
            word.push(c);
            in_word = true;
        }
    }
    if let Some(quote) = quote {
        return Err(ArgvError::Unclosed(quote));
    }
    if in_word {
        argv.push(word);
    }
    if argv.first().is_none_or(String::is_empty) {
        return Err(ArgvError::Empty);
    }
    Ok(argv)
}

/// After a first backslash: one more, and then something else.
fn starts_network_path(rest: &Peekable<Chars<'_>>) -> bool {
    let mut ahead = rest.clone();
    ahead.next() == Some('\\') && ahead.next().is_some_and(|c| c != '\\')
}

/// Whether an argument after the program names the temporary file.
pub fn names_file(argv: &[String]) -> bool {
    argv.iter().skip(1).any(|arg| arg.contains("{file}"))
}

/// Fills `{file}` and the `allowed` places of every argument but the program, which the page never
/// chooses. Other braces are ordinary text. The values the page gave are all checked, used or not.
pub fn expand(
    argv: &[String],
    allowed: &[String],
    values: &BTreeMap<String, String>,
    file: &str,
) -> Result<Vec<String>, ArgvError> {
    for (name, value) in values {
        if name == FILE_PLACEHOLDER || !allowed.contains(name) {
            return Err(ArgvError::NotAllowed(name.clone()));
        }
        let slug = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
        if value.is_empty() || value.len() > MAX_VALUE_LEN || !value.bytes().all(slug) {
            return Err(ArgvError::BadValue(name.clone()));
        }
    }
    let mut filled = Vec::with_capacity(argv.len());
    for (index, arg) in argv.iter().enumerate() {
        if index == 0 {
            filled.push(arg.clone());
        } else {
            filled.push(fill(arg, allowed, values, file)?);
        }
    }
    Ok(filled)
}

/// One pass: what is put in is not looked at again.
fn fill(
    arg: &str,
    allowed: &[String],
    values: &BTreeMap<String, String>,
    file: &str,
) -> Result<String, ArgvError> {
    let mut out = String::new();
    let mut rest = arg;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let name = after.find('}').map(|close| &after[..close]);
        let known = |name: &&str| *name == FILE_PLACEHOLDER || allowed.iter().any(|a| a == name);
        let Some(name) = name.filter(known) else {
            out.push('{');
            rest = after;
            continue;
        };
        if name == FILE_PLACEHOLDER {
            out.push_str(file);
        } else {
            let value = values.get(name);
            out.push_str(value.ok_or_else(|| ArgvError::Missing(name.to_owned()))?);
        }
        rest = &after[name.len() + 1..];
    }
    out.push_str(rest);
    Ok(out)
}
