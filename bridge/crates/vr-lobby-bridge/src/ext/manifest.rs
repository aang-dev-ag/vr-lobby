//! `extensions/extensions.toml`, which lists the extensions in use, and each one's
//! `extension.toml`.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use super::Seen;
use super::trust::Origin;

pub const DIR: &str = "extensions";
pub const MANIFEST_FILE: &str = "extensions.toml";
pub const EXTENSION_FILE: &str = "extension.toml";
/// What this bridge can run. An extension made for a later one is left out. 2: scripts.
pub const API: u32 = 2;
/// The first that has scripts.
const API_SCRIPTS: u32 = 2;
const MAX_SCRIPTS: usize = 16;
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
    /// The files its `[[script]]` entries name: what conversation actions do.
    Scripts,
}

/// A `[[script]]` of `extension.toml`: a file beside it, and what it is called for.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScriptEntry {
    pub file: String,
    /// The language it is written in. Without it, the ending of the file's name says it.
    #[serde(default)]
    pub language: Option<String>,
    /// The actions it takes. For `conversation.archive_this` it has a function
    /// `conversation_archive_this`.
    pub actions: Vec<String>,
    /// Ask the agent for its list of conversations first.
    #[serde(default)]
    pub fresh_list: bool,
}

/// `extension.toml`. A key or a kind that this bridge does not know means that the extension was
/// made for another one: it is left out whole, never run in part.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ExtensionFile {
    api: u32,
    /// For the owner to read.
    #[serde(default)]
    #[expect(dead_code, reason = "a note for whoever reads the file")]
    about: String,
    provides: Vec<Kind>,
    #[serde(default)]
    script: Vec<ScriptEntry>,
}

pub struct Extension {
    pub name: String,
    pub dir: PathBuf,
    /// How its files reached this bridge, as whoever read them said. Never from the files.
    pub origin: Origin,
    provides: Vec<Kind>,
    pub scripts: Vec<ScriptEntry>,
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

fn extension(
    dir: &Path,
    name: &str,
    origin: &Origin,
    seen: &mut Seen,
) -> Result<Extension, String> {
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
        Some(0) | None => return Err(format!("it needs an api, such as api = {API}")),
        Some(_) => {}
    }
    let file: ExtensionFile = parse(&text)?;
    let scripts = file.provides.contains(&Kind::Scripts);
    if scripts && file.api < API_SCRIPTS {
        return Err(format!("scripts need api = {API_SCRIPTS}"));
    }
    if scripts == file.script.is_empty() {
        return Err("\"scripts\" in provides and [[script]] entries go together".into());
    }
    if file.script.len() > MAX_SCRIPTS {
        return Err(format!("at most {MAX_SCRIPTS} scripts"));
    }
    Ok(Extension {
        name: name.to_owned(),
        dir,
        origin: origin.clone(),
        provides: file.provides,
        scripts: file.script,
    })
}

/// The extensions in use, lowest layer first. What is wrong with the manifest or with one of
/// them is added to `wrong`.
///
/// `origin`: how the files below `dir` reached this bridge. Whoever calls this has to say it;
/// a source of files from outside says [`Origin::Elsewhere`], whatever the files claim.
pub fn read(
    dir: &Path,
    origin: &Origin,
    seen: &mut Seen,
    wrong: &mut Vec<String>,
) -> Vec<Extension> {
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
        match extension(dir, name, origin, seen) {
            Ok(extension) => extensions.push(extension),
            Err(why) => wrong.push(format!("{DIR}/{name}: skipped: {why}")),
        }
    }
    extensions
}
