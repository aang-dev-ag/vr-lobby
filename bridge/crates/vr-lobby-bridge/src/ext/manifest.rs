//! `extensions/extensions.toml`, which lists the extensions in use, and each one's
//! `extension.toml`.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use super::Seen;

pub const DIR: &str = "extensions";
pub const MANIFEST_FILE: &str = "extensions.toml";
pub const EXTENSION_FILE: &str = "extension.toml";
/// What this bridge can run. An extension made for a later one is left out.
pub const API: u32 = 1;
const MAX_EXTENSIONS: usize = 32;

/// `extensions.toml`. It is the owner's own and of this computer: nothing that arrives from
/// elsewhere takes its place.
#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Manifest {
    api: Option<u32>,
    /// Folders beside the manifest, lowest layer first.
    r#use: Vec<String>,
}

/// What an extension can provide.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// `tools.toml`: tools that the page carries out.
    Tools,
    /// `strings.toml`: what the lobby says.
    Strings,
    /// `commands.toml`: what the player can say to the lobby.
    Commands,
    /// `prompt.md`: what a hosted agent is told first.
    Prompt,
    /// `guide.md`: the panel guide.
    Guide,
    /// `recipes/<name>.md`.
    Recipes,
    /// `behaviors/<name>.js`.
    Behaviors,
}

/// `extension.toml`. A key or a kind that this bridge does not know means that the extension was
/// made for another one: it is left out whole, never run in part.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ExtensionFile {
    #[expect(dead_code, reason = "looked at before the rest is read")]
    api: u32,
    /// For the owner to read.
    #[serde(default)]
    #[expect(dead_code, reason = "a note for whoever reads the file")]
    about: String,
    provides: Vec<Kind>,
}

pub struct Extension {
    pub name: String,
    pub dir: PathBuf,
    provides: Vec<Kind>,
}

impl Extension {
    pub fn provides(&self, kind: Kind) -> bool {
        self.provides.contains(&kind)
    }
}

fn is_name(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= 48
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

fn parse<T: serde::de::DeserializeOwned>(text: &str) -> Result<T, String> {
    // The message alone: the full form quotes the line.
    toml::from_str(text).map_err(|e| e.message().to_owned())
}

fn extension(dir: &Path, name: &str, seen: &mut Seen) -> Result<Extension, String> {
    if !is_name(name) {
        return Err("a folder's name is of a-z, 0-9, - and _".into());
    }
    let dir = dir.join(name);
    // A link could lead anywhere.
    if !std::fs::symlink_metadata(&dir).is_ok_and(|info| info.is_dir()) {
        seen.folder(&dir);
        return Err("there is no such folder".into());
    }
    let text = seen
        .read(&dir.join(EXTENSION_FILE))?
        .ok_or_else(|| format!("it has no {EXTENSION_FILE}"))?;
    // The version first: a later one may have keys that are not known here.
    #[derive(Deserialize)]
    struct Version {
        api: Option<u32>,
    }
    match parse::<Version>(&text)?.api {
        Some(api) if api > API => {
            return Err(format!(
                "it is made for api {api}, and this bridge has {API}: update the bridge"
            ));
        }
        Some(0) | None => return Err("it needs api = 1".into()),
        Some(_) => {}
    }
    let file: ExtensionFile = parse(&text)?;
    Ok(Extension {
        name: name.to_owned(),
        dir,
        provides: file.provides,
    })
}

/// The extensions in use, lowest layer first. What is wrong with the manifest or with one of
/// them is added to `wrong`.
pub fn read(dir: &Path, seen: &mut Seen, wrong: &mut Vec<String>) -> Vec<Extension> {
    let manifest = seen
        .read(&dir.join(MANIFEST_FILE))
        .and_then(|text| text.map_or(Ok(Manifest::default()), |t| parse(&t)))
        .and_then(|manifest: Manifest| match manifest.api {
            Some(api) if api > API => Err(format!(
                "it is made for api {api}, and this bridge has {API}: update the bridge"
            )),
            _ if manifest.r#use.len() > MAX_EXTENSIONS => {
                Err(format!("at most {MAX_EXTENSIONS} extensions are used"))
            }
            _ => Ok(manifest),
        });
    let manifest = manifest.unwrap_or_else(|why| {
        wrong.push(format!(
            "{DIR}/{MANIFEST_FILE}: {why}; no extension is used"
        ));
        Manifest::default()
    });
    let mut extensions: Vec<Extension> = Vec::new();
    for name in &manifest.r#use {
        if extensions.iter().any(|e| &e.name == name) {
            continue;
        }
        match extension(dir, name, seen) {
            Ok(extension) => extensions.push(extension),
            Err(why) => wrong.push(format!("{DIR}/{name}: skipped: {why}")),
        }
    }
    extensions
}
