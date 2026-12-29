//! Behaviors: rule scripts kept by name, so that an agent loads "follow" or "keeper" instead of
//! writing it again (docs/EMBODIED-AGENTS.md §5). A behavior is one file, `<name>.js`: the script,
//! under a header of comment lines that say what it is for and which variables it takes.
//!
//! ```js
//! // about: A puppet follows a player.
//! // vars: {"puppet":"","distance":1.2}
//! world.on('tick', ...)
//! ```
//!
//! Some come with the bridge; those an agent saves are in `behaviors/` in the config directory,
//! and one of those takes the place of a built-in one of the same name. A player can read and edit
//! them as files.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde_json::{Map, Value, json};
use vr_lobby_agent_ui::{utf16_len, utf16_prefix};

use crate::config_store::write_atomic;
use crate::page_link::PageError;

const MAX_BEHAVIORS: usize = 64;
const MAX_SCRIPT_CHARS: usize = 65_536;
const MAX_ABOUT_CHARS: usize = 300;
const MAX_VARS: usize = 16;
const MAX_VAR_CHARS: usize = 200;
/// A file larger than any script that can be saved is not a behavior.
const MAX_FILE_BYTES: u64 = 512 * 1024;

const BUILT_IN: [(&str, &str); 2] = [
    ("follow", include_str!("../assets/behaviors/follow.js")),
    ("keeper", include_str!("../assets/behaviors/keeper.js")),
];

pub struct Behavior {
    pub name: String,
    pub about: String,
    pub vars: Map<String, Value>,
    pub built_in: bool,
    pub script: String,
}

impl Behavior {
    /// Without its script.
    fn info(&self) -> Value {
        json!({ "name": self.name, "about": self.about, "vars": self.vars, "built_in": self.built_in })
    }

    pub fn full(&self) -> Value {
        let mut out = self.info();
        out["script"] = json!(self.script);
        out
    }
}

/// Lower-case letters, digits, `-` and `_`, at most 48: a file's name and nothing else.
pub(crate) fn is_name(name: &str) -> bool {
    name.len() <= 48
        && name.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

fn check_name(name: &str) -> Result<&str, PageError> {
    if is_name(name) {
        Ok(name)
    } else {
        Err(PageError::invalid(
            "a behavior's name is lower-case letters, digits, - and _, at most 48",
        ))
    }
}

fn check_vars(vars: &Value) -> Result<Map<String, Value>, PageError> {
    let Some(vars) = vars.as_object() else {
        return Err(PageError::invalid(
            "vars has to be an object of names and first values",
        ));
    };
    if vars.len() > MAX_VARS {
        return Err(PageError::invalid(format!(
            "a behavior takes at most {MAX_VARS} variables"
        )));
    }
    for (name, value) in vars {
        let named = name.len() <= 32
            && name.starts_with(|c: char| c.is_ascii_alphabetic())
            && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if !named {
            return Err(PageError::invalid(format!(
                "\"{name}\" is not a name for a variable: letters, digits and _, starting with a letter"
            )));
        }
        let simple = match value {
            Value::Bool(_) | Value::Number(_) => true,
            Value::String(text) => utf16_len(text) <= MAX_VAR_CHARS,
            _ => false,
        };
        if !simple {
            return Err(PageError::invalid(format!(
                "the variable \"{name}\" has to be a number, true/false or text of at most {MAX_VAR_CHARS} characters"
            )));
        }
    }
    Ok(vars.clone())
}

fn header(line: &str) -> Option<(&str, &str)> {
    let rest = line.strip_prefix("// ")?;
    ["about", "vars"].into_iter().find_map(|key| {
        let value = rest.strip_prefix(key)?.strip_prefix(": ")?;
        Some((key, value))
    })
}

/// Takes a behavior's file apart. A file without a header is a script with nothing said about it.
fn parse(name: &str, built_in: bool, text: &str) -> Behavior {
    let (mut about, mut vars) = (String::new(), Map::new());
    let mut script = text;
    loop {
        let (line, rest) = script.split_once('\n').unwrap_or((script, ""));
        let Some((key, value)) = header(line.trim_end_matches('\r')) else {
            break;
        };
        if key == "about" {
            utf16_prefix(value.trim(), MAX_ABOUT_CHARS).clone_into(&mut about);
        } else {
            // Edited by hand into something else: the script still runs, with the variables it
            // is given.
            vars = serde_json::from_str(value)
                .ok()
                .and_then(|v| check_vars(&v).ok())
                .unwrap_or_default();
        }
        script = rest;
    }
    Behavior {
        name: name.to_owned(),
        about,
        vars,
        built_in,
        script: script.to_owned(),
    }
}

/// The names of the behaviors saved in `dir`.
fn saved_in(dir: &Path) -> BTreeSet<String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return BTreeSet::new();
    };
    entries
        .filter_map(|entry| {
            let file = entry.ok()?.file_name().into_string().ok()?;
            let name = file.strip_suffix(".js")?;
            is_name(name).then(|| name.to_owned())
        })
        .collect()
}

fn built_in(name: &str) -> Option<&'static str> {
    BUILT_IN.iter().find(|(n, _)| *n == name).map(|(_, t)| *t)
}

#[derive(Default)]
pub struct Behaviors {
    /// Where saved behaviors are kept. Without it there are only the built-in ones.
    dir: OnceLock<PathBuf>,
}

impl Behaviors {
    pub fn keep_in(&self, dir: PathBuf) {
        let _ = self.dir.set(dir);
    }

    /// `extra`: the folders of extensions that provide behaviors, the highest first. One saved
    /// here comes before theirs, and theirs before a built-in one.
    fn read(&self, name: &str, extra: &[PathBuf]) -> Option<Behavior> {
        let dirs = self.dir.get().into_iter().chain(extra);
        let saved = dirs.into_iter().find_map(|dir| {
            let file = dir.join(format!("{name}.js"));
            let small = std::fs::metadata(&file).is_ok_and(|f| f.len() <= MAX_FILE_BYTES);
            small.then(|| std::fs::read_to_string(file).ok()).flatten()
        });
        match saved {
            Some(text) => Some(parse(name, false, &text)),
            None => built_in(name).map(|text| parse(name, true, text)),
        }
    }

    /// Every behavior, without its script.
    pub fn list(&self, extra: &[PathBuf]) -> Vec<Value> {
        let mut names = self.dir.get().map(|d| saved_in(d)).unwrap_or_default();
        names.extend(extra.iter().flat_map(|dir| saved_in(dir)));
        names.extend(BUILT_IN.iter().map(|(n, _)| (*n).to_owned()));
        names
            .iter()
            .filter_map(|name| self.read(name, extra))
            .map(|b| b.info())
            .collect()
    }

    pub fn get(&self, name: &str, extra: &[PathBuf]) -> Result<Behavior, PageError> {
        self.read(check_name(name)?, extra).ok_or_else(|| {
            PageError::new(
                "not_found",
                format!("there is no behavior \"{name}\". behavior_list says which there are"),
            )
        })
    }

    /// Keeps a behavior, in place of one of that name.
    pub fn save(
        &self,
        name: &str,
        about: &str,
        script: &str,
        vars: Option<&Value>,
    ) -> Result<Value, PageError> {
        let name = check_name(name)?;
        let Some(dir) = self.dir.get() else {
            return Err(PageError::new(
                "unavailable",
                "this bridge has nowhere to keep behaviors",
            ));
        };
        let about_line = about.trim();
        if about_line.is_empty()
            || utf16_len(about) > MAX_ABOUT_CHARS
            || about.contains(['\r', '\n'])
        {
            return Err(PageError::invalid(format!(
                "about has to be one line of at most {MAX_ABOUT_CHARS} characters: what the behavior does and what its variables mean"
            )));
        }
        if script.trim().is_empty() {
            return Err(PageError::invalid("a behavior needs a script"));
        }
        if utf16_len(script) > MAX_SCRIPT_CHARS {
            return Err(PageError::new(
                "too_big",
                format!("a behavior's script is at most {MAX_SCRIPT_CHARS} characters"),
            ));
        }
        let vars = match vars {
            Some(vars) => check_vars(vars)?,
            None => Map::new(),
        };
        let saved = saved_in(dir);
        if !saved.contains(name) && saved.len() >= MAX_BEHAVIORS {
            return Err(PageError::new(
                "limit",
                format!(
                    "at most {MAX_BEHAVIORS} behaviors are kept: remove one with behavior_remove"
                ),
            ));
        }
        // A script that begins with header lines of its own would be read as the header.
        let gap = if header(script.lines().next().unwrap_or_default()).is_some() {
            "\n"
        } else {
            ""
        };
        let text = format!(
            "// about: {about_line}\n// vars: {}\n{gap}{script}",
            Value::Object(vars.clone())
        );
        std::fs::create_dir_all(dir)
            .and_then(|()| write_atomic(&dir.join(format!("{name}.js")), text.as_bytes()))
            .map_err(|e| {
                PageError::new("internal", format!("the behavior could not be kept: {e}"))
            })?;
        Ok(json!({ "name": name, "about": about_line, "vars": vars, "built_in": false }))
    }

    pub fn remove(&self, name: &str) -> Result<Value, PageError> {
        let name = check_name(name)?;
        let dir = self
            .dir
            .get()
            .filter(|dir| saved_in(dir).contains(name))
            .ok_or_else(|| {
                if built_in(name).is_some() {
                    PageError::invalid(format!(
                        "\"{name}\" comes with the bridge and cannot be removed. Save one of that name to use yours instead"
                    ))
                } else {
                    PageError::new("not_found", format!("there is no saved behavior \"{name}\""))
                }
            })?;
        std::fs::remove_file(dir.join(format!("{name}.js"))).map_err(|e| {
            PageError::new(
                "internal",
                format!("the behavior could not be removed: {e}"),
            )
        })?;
        Ok(json!({ "removed": name, "built_in_again": built_in(name).is_some() }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_ones_take_the_place_of_built_in_ones_until_removed() {
        let dir = tempfile::tempdir().unwrap();
        let behaviors = Behaviors::default();
        assert_eq!(
            behaviors.save("x", "y", "z", None).unwrap_err().code,
            "unavailable"
        );
        behaviors.keep_in(dir.path().join("behaviors"));
        let names = |b: &Behaviors| -> Vec<String> {
            b.list(&[])
                .iter()
                .map(|i| i["name"].as_str().unwrap().into())
                .collect()
        };
        assert_eq!(names(&behaviors), ["follow", "keeper"]);
        let follow = behaviors.get("follow", &[]).unwrap();
        assert!(follow.built_in && follow.vars.contains_key("distance"));
        assert!(
            follow.script.starts_with("const {"),
            "{}",
            &follow.script[..40]
        );
        assert!(!follow.about.is_empty());

        let vars = json!({ "speed": 2 });
        behaviors
            .save(
                "follow",
                " mine ",
                "// about: not the header\n1;",
                Some(&vars),
            )
            .unwrap();
        let mine = behaviors.get("follow", &[]).unwrap();
        assert!(!mine.built_in);
        assert_eq!(mine.about, "mine");
        assert_eq!(mine.script, "\n// about: not the header\n1;");
        assert_eq!(Value::Object(mine.vars), vars);

        assert_eq!(behaviors.remove("follow").unwrap()["built_in_again"], true);
        assert_eq!(behaviors.remove("follow").unwrap_err().code, "invalid");
        assert_eq!(behaviors.remove("gone").unwrap_err().code, "not_found");
        for bad in ["../up", "Up", ""] {
            assert_eq!(behaviors.get(bad, &[]).err().unwrap().code, "invalid");
        }
        for (about, script, vars) in [
            ("two\nlines", "1", json!({})),
            ("a", " ", json!({})),
            ("a", "1", json!({ "1st": 1 })),
            ("a", "1", json!({ "a": [1] })),
        ] {
            assert!(behaviors.save("n", about, script, Some(&vars)).is_err());
        }
    }
}
