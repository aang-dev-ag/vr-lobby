//! What the owner adds to the bridge with files, so that changing it needs no rebuild.
//!
//! ```text
//! <config dir>/
//!   overrides/            the owner's own word on what is built in ([`crate::overrides`])
//!   extensions/
//!     extensions.toml     which of the folders beside it are in use, lowest first
//!     <name>/
//!       extension.toml    its `api` and what it provides
//!       tools.toml        tools that the page carries out
//! ```
//!
//! All of it is read into one [`Loaded`], which takes the place of the one before as a whole. A
//! file that cannot be used is reported and left out; everything else is taken. Nothing here is
//! read again while its files stay as they are: [`Extensions::fresh`] looks at their dates.
//!
//! Layers, lowest first: what is compiled in, the extensions in the order the manifest lists
//! them, `overrides/`. Only `overrides/tools.toml` says what a hosted agent uses without asking:
//! an extension cannot.

mod manifest;
mod tools;

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::SystemTime;

use crate::mcp::ToolSet;
use crate::overrides;
use crate::paths::Paths;

pub use manifest::{API, DIR, EXTENSION_FILE, MANIFEST_FILE};

/// A file's date and size; `None` when it is not there.
type Stamp = Option<(Option<SystemTime>, u64)>;

fn stamp(path: &Path) -> Stamp {
    let info = std::fs::metadata(path).ok()?;
    Some((info.modified().ok(), info.len()))
}

/// Reads files and remembers which, to tell later whether any has changed.
#[derive(Default)]
pub(crate) struct Seen(Vec<(PathBuf, Stamp)>);

impl Seen {
    /// The file's text; `None` when there is no such file.
    pub fn read(&mut self, file: &Path) -> Result<Option<String>, String> {
        self.0.push((file.to_owned(), stamp(file)));
        overrides::read(file)
    }

    /// Notes a folder: its date changes when a file is added to it or taken out.
    pub fn folder(&mut self, dir: &Path) {
        self.0.push((dir.to_owned(), stamp(dir)));
    }

    fn changed(&self) -> bool {
        self.0.iter().any(|(path, was)| stamp(path) != *was)
    }
}

/// Everything the files say, as it was last read.
pub struct Loaded {
    pub tools: Arc<ToolSet>,
    /// For `config check`: what is in use, and what is wrong with the rest.
    pub used: Vec<String>,
    pub wrong: Vec<String>,
    seen: Seen,
}

impl Loaded {
    fn as_built() -> Self {
        Self {
            tools: ToolSet::as_built(),
            used: Vec::new(),
            wrong: Vec::new(),
            seen: Seen::default(),
        }
    }
}

/// Reads all of it. Never fails: what cannot be used is in [`Loaded::wrong`].
pub fn load(paths: &Paths) -> Loaded {
    let mut seen = Seen::default();
    let (mut used, mut wrong) = (Vec::new(), Vec::new());
    let mut file_tools = Vec::new();
    for extension in manifest::read(&paths.extensions(), &mut seen, &mut wrong) {
        let name = &extension.name;
        let mut provided = Vec::new();
        if extension.provides(manifest::Kind::Tools) {
            match tools::read(&extension.dir, &mut seen) {
                Ok(tools) => {
                    provided.push(format!("{} tools", tools.len()));
                    file_tools.extend(tools);
                }
                Err(why) => wrong.push(format!("{DIR}/{name}/{}: {why}", tools::FILE)),
            }
        }
        used.push(format!("{DIR}/{name}: {}", provided.join(", ")));
    }
    let own_file = paths.overrides().join(overrides::TOOLS_FILE);
    let own = seen
        .read(&own_file)
        .and_then(|text| text.map_or(Ok(Default::default()), |t| overrides::parse_tools(&t)));
    if let Err(why) = &own {
        wrong.push(format!(
            "{}/{}: {why}",
            overrides::DIR,
            overrides::TOOLS_FILE
        ));
    }
    // What the owner's file names has to be there, counting what the extensions add.
    let named: Vec<String> = own
        .iter()
        .flat_map(|own| {
            let all = own.descriptions.keys().chain(&own.ask).chain(&own.unasked);
            all.cloned().collect::<Vec<_>>()
        })
        .collect();
    let tools = ToolSet::build(file_tools, own);
    if let Some(unknown) = named.iter().find(|n| !tools.exists(n)) {
        wrong.push(format!(
            "{}/{}: there is no tool \"{unknown}\"",
            overrides::DIR,
            overrides::TOOLS_FILE
        ));
    }
    Loaded {
        tools: Arc::new(tools),
        used,
        wrong,
        seen,
    }
}

/// The set in use, which a change to the files replaces.
pub struct Extensions {
    /// Without it there is only what is built in.
    paths: OnceLock<Paths>,
    now: RwLock<Arc<Loaded>>,
}

impl Default for Extensions {
    fn default() -> Self {
        Self {
            paths: OnceLock::new(),
            now: RwLock::new(Arc::new(Loaded::as_built())),
        }
    }
}

impl Extensions {
    pub fn keep_in(&self, paths: Paths) {
        if self.paths.set(paths).is_ok() {
            self.reload();
        }
    }

    /// What was last read. Costs nothing: for every call of a tool and every word of the player.
    pub fn current(&self) -> Arc<Loaded> {
        self.now.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// The same, read again first if a file has changed since: for a list of tools, a new
    /// conversation, and a look at the configuration.
    pub fn fresh(&self) -> Arc<Loaded> {
        let now = self.current();
        if now.seen.changed() {
            self.reload()
        } else {
            now
        }
    }

    /// Reads everything again, as a reload of the configuration does.
    pub fn reload(&self) -> Arc<Loaded> {
        let Some(paths) = self.paths.get() else {
            return self.current();
        };
        let loaded = Arc::new(load(paths));
        for why in &loaded.wrong {
            tracing::warn!("{why}; it is left out");
        }
        if !loaded.tools.from_files().is_empty() {
            tracing::info!("tools from files: {}", loaded.tools.from_files().join(", "));
        }
        *self.now.write().unwrap_or_else(|e| e.into_inner()) = loaded.clone();
        loaded
    }
}

#[cfg(test)]
mod tests;
