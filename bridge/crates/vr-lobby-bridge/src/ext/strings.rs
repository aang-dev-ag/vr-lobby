//! What the lobby says to the player, as data: a text for each name, with `{placeholders}`. What
//! comes with the bridge is `assets/strings.toml`; an extension's `strings.toml` has the same
//! form and replaces the texts it names.

use std::collections::HashMap;
use std::sync::LazyLock;

pub const FILE: &str = "strings.toml";
const MAX_TEXT_CHARS: usize = 400;
const MAX_STRINGS: usize = 256;

/// `[note] now_in = "…"` as `note.now_in`.
fn flatten(
    prefix: &str,
    table: &toml::Table,
    out: &mut HashMap<String, String>,
) -> Result<(), String> {
    for (key, value) in table {
        let name = if prefix.is_empty() {
            key.clone()
        } else {
            format!("{prefix}.{key}")
        };
        match value {
            toml::Value::String(text) => {
                out.insert(name, text.clone());
            }
            toml::Value::Table(inner) => flatten(&name, inner, out)?,
            _ => return Err(format!("{name} has to be a text")),
        }
    }
    Ok(())
}

fn read(text: &str) -> Result<HashMap<String, String>, String> {
    let table: toml::Table = toml::from_str(text).map_err(|e| e.message().to_owned())?;
    let mut out = HashMap::new();
    flatten("", &table, &mut out)?;
    Ok(out)
}

static BUILT_IN: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
    // The asset is compiled in and the tests read all of it.
    read(include_str!("../../assets/strings.toml")).expect("assets/strings.toml")
});

/// The `{names}` in a text.
fn placeholders(text: &str) -> Vec<&str> {
    let mut found = Vec::new();
    let mut rest = text;
    while let Some((_, after)) = rest.split_once('{') {
        let Some((name, after)) = after.split_once('}') else {
            break;
        };
        if !name.is_empty() && name.chars().all(|c| c.is_ascii_lowercase() || c == '_') {
            found.push(name);
        }
        rest = after;
    }
    found
}

/// An extension's file: the texts it gives, checked. A file is taken whole or not at all.
pub fn parse(text: &str) -> Result<HashMap<String, String>, String> {
    let own = read(text)?;
    if own.len() > MAX_STRINGS {
        return Err(format!("at most {MAX_STRINGS} texts in a file"));
    }
    for (name, text) in &own {
        let named = name.len() <= 64
            && name
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '.');
        if !named {
            return Err(format!("\"{name}\" is not a name: a-z, 0-9, _ and ."));
        }
        if text.trim().is_empty() || text.chars().count() > MAX_TEXT_CHARS {
            return Err(format!("{name} has 1 to {MAX_TEXT_CHARS} characters"));
        }
        if text.chars().any(|c| c.is_control() && c != '\n') {
            return Err(format!("{name} has a control character"));
        }
        // What the bridge does not fill in would be read out as it stands.
        if let Some(built_in) = BUILT_IN.get(name) {
            let known = placeholders(built_in);
            if let Some(unknown) = placeholders(text).into_iter().find(|p| !known.contains(p)) {
                return Err(format!(
                    "{name} has {{{unknown}}}, which is not filled in there"
                ));
            }
        }
    }
    Ok(own)
}

/// The texts in use: those of the files over those that come with the bridge.
#[derive(Debug, Clone, Default)]
pub struct Strings {
    own: HashMap<String, String>,
}

impl Strings {
    /// `layers`: lowest first; a higher one's text wins.
    pub fn with(layers: Vec<HashMap<String, String>>) -> Self {
        let mut own = HashMap::new();
        for layer in layers {
            own.extend(layer);
        }
        Self { own }
    }

    /// The text of that name as it stands, or `None` when there is none.
    pub fn raw(&self, name: &str) -> Option<&str> {
        let text = self.own.get(name).or_else(|| BUILT_IN.get(name));
        text.map(String::as_str)
    }

    /// The text of that name with `vars` filled in. A name without a text gives the name, which
    /// a test of the built-in names keeps from happening.
    pub fn get(&self, name: &str, vars: &[(&str, &str)]) -> String {
        let mut text = self.raw(name).unwrap_or(name).to_owned();
        for (key, value) in vars {
            text = text.replace(&format!("{{{key}}}"), value);
        }
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_replaces_the_texts_it_names() {
        let own =
            parse("[note]\nnow_in = \"Welcome back to {title}!\"\n[mine]\nhello = \"Hi {who}\"")
                .unwrap();
        let strings = Strings::with(vec![own]);
        assert_eq!(
            strings.get("note.now_in", &[("title", "Boats")]),
            "Welcome back to Boats!"
        );
        assert_eq!(strings.get("mine.hello", &[("who", "you")]), "Hi you");
        assert_eq!(
            strings.get("note.new_started", &[]),
            "A new conversation has started."
        );
        assert_eq!(
            Strings::default().get("note.now_in", &[("title", "A")]),
            "Now in: A."
        );
    }

    #[test]
    fn a_text_that_cannot_be_said_is_refused() {
        for (text, why) in [
            ("[note]\nnow_in = \"In {name}\"", "{name}"),
            ("[note]\nnow_in = \" \"", "1 to 400"),
            ("[note]\nnow_in = 3", "has to be a text"),
            ("\"Note One\" = \"x\"", "not a name"),
            ("[note]\nnow_in = \"a\\u0007\"", "control"),
        ] {
            let refused = parse(text).unwrap_err();
            assert!(refused.contains(why), "{refused}");
        }
    }
}
