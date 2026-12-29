//! What the owner adds to the bridge with files, so that changing it needs no rebuild.
//!
//! ```text
//! <config dir>/
//!   overrides/            the owner's own word on what is built in ([`crate::overrides`])
//!   extensions/
//!     extensions.toml     which of the folders beside it are in use, lowest first
//!     <name>/
//!       extension.toml    its `api`, what it provides, and its scripts
//!       tools.toml        tools that the page carries out
//!       strings.toml      what the lobby says
//!       commands.toml     what the player can say to the lobby
//!       prompt.md, guide.md, recipes/, behaviors/
//!       <name>.rhai       what a conversation action does ([`script`])
//! ```
//!
//! All of it is read into one [`Loaded`], which takes the place of the one before as a whole. A
//! file that cannot be used is reported and left out; everything else is taken. Nothing here is
//! read again while its files stay as they are: [`Extensions::fresh`] looks at their dates.
//!
//! Layers, lowest first: what is compiled in, the shared pack that is published with the lobby
//! page ([`pack`]), the extensions in the order the manifest lists them, `overrides/`. Only
//! `overrides/tools.toml` says what a hosted agent uses without asking: an extension cannot, and
//! a tool of the pack is asked about whatever that file says.

pub mod approve;
pub mod ask;
pub mod commands;
mod manifest;
pub mod pack;
pub mod phrases;
pub mod script;
mod scripts;
pub mod strings;
mod tools;
pub mod trust;

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::SystemTime;

use self::commands::Commands;
use self::manifest::{Extension, Kind};
use self::script::Scripts;
use self::strings::Strings;
use self::trust::{Approvals, Blocked, Origin};
use crate::host_commands;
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

    /// What was read and was there.
    fn found(&self) -> impl Iterator<Item = &Path> {
        let there = self.0.iter().filter(|(_, stamp)| stamp.is_some());
        there.map(|(path, _)| path.as_path())
    }
}

/// Everything the files say, as it was last read.
pub struct Loaded {
    pub tools: Arc<ToolSet>,
    /// What the lobby says.
    pub strings: Arc<Strings>,
    /// What conversation actions do, where a file says it.
    pub scripts: Scripts,
    /// What the player can say to the lobby.
    pub commands: Commands,
    /// The prompt, the panel guide and the recipes.
    pub texts: overrides::Files,
    /// The folders of the extensions that provide behaviors, the highest first.
    pub behavior_dirs: Vec<PathBuf>,
    /// For `config check`: what is in use, and what is wrong with the rest.
    pub used: Vec<String>,
    pub wrong: Vec<String>,
    /// Scripts that do not run until the owner approves them ([`trust`]).
    pub blocked: Vec<Blocked>,
    /// Scripts that run without a sandbox, each with why it may.
    pub unsandboxed: Vec<String>,
    /// For the owner to know, and nothing wrong with their files: what of the shared pack is
    /// for a later bridge, and what of their own lists does not reach the pack.
    pub notes: Vec<String>,
    /// The shared pack that is in use, if one is.
    pub pack: Option<pack::InUse>,
    seen: Seen,
}

impl Loaded {
    fn as_built() -> Self {
        Self {
            tools: ToolSet::as_built(),
            strings: Arc::default(),
            scripts: Scripts::default(),
            commands: Commands::built_in(),
            texts: overrides::Files::default(),
            behavior_dirs: Vec::new(),
            used: Vec::new(),
            wrong: Vec::new(),
            blocked: Vec::new(),
            unsandboxed: Vec::new(),
            notes: Vec::new(),
            pack: None,
            seen: Seen::default(),
        }
    }
}

/// An action a command of a file may name: one the bridge carries out, but for the one that
/// only its own words reach.
fn for_files(action: &str) -> bool {
    host_commands::ACTIONS.contains(&action) && action != host_commands::NOT_FOR_FILES
}

/// What the extensions give, lowest layer first.
#[derive(Default)]
struct Gathered {
    tools: Vec<crate::mcp::FileTool>,
    strings: Vec<std::collections::HashMap<String, String>>,
    commands: Vec<commands::Layer>,
    texts: Vec<overrides::Layer>,
    behavior_dirs: Vec<PathBuf>,
}

impl Gathered {
    /// Reads what one extension says it provides. `Ok`: what there is of each kind, for
    /// `config check`. A kind that cannot be used is left out and named in `wrong`.
    fn take(
        &mut self,
        extension: &Extension,
        seen: &mut Seen,
        wrong: &mut Vec<String>,
        action: &dyn Fn(&str) -> bool,
    ) -> Vec<String> {
        let name = extension.shown();
        let dir = &extension.dir;
        let mut provided = Vec::new();
        let mut fail = |file: &str, why: String| wrong.push(format!("{name}/{file}: {why}"));
        let needed = |text: Option<String>| {
            text.ok_or_else(|| "it is said to be there, and is not".to_owned())
        };
        if extension.provides(Kind::Tools) {
            match tools::read(dir, seen) {
                Ok(tools) => {
                    provided.push(format!("{} tools", tools.len()));
                    // Said here, by where the folder came from: never by the file.
                    let elsewhere = extension.is_from_elsewhere();
                    self.tools.extend(tools.into_iter().map(|tool| {
                        if elsewhere {
                            tool.as_from_elsewhere()
                        } else {
                            tool
                        }
                    }));
                }
                Err(why) => fail(tools::FILE, why),
            }
        }
        if extension.provides(Kind::Strings) {
            let read = seen.read(&dir.join(strings::FILE)).and_then(needed);
            match read.and_then(|text| strings::parse(&text)) {
                Ok(own) => {
                    provided.push(format!("{} strings", own.len()));
                    self.strings.push(own);
                }
                Err(why) => fail(strings::FILE, why),
            }
        }
        if extension.provides(Kind::Commands) {
            let read = seen.read(&dir.join(commands::FILE)).and_then(needed);
            match read.and_then(|text| commands::parse(&text, action)) {
                Ok(layer) => {
                    provided.push(format!("{} commands", layer.len()));
                    self.commands.push(layer);
                }
                Err(why) => fail(commands::FILE, why),
            }
        }
        let mut texts = overrides::Layer {
            dir: dir.clone(),
            prompt: false,
            guide: false,
            recipes: false,
        };
        if extension.provides(Kind::Prompt) {
            let file = overrides::PROMPT_FILE;
            match seen.read(&dir.join(file)).and_then(needed) {
                // The bridge finds the player's own words by where its prompt ends.
                Ok(text) if text.contains(crate::hosted::FIRST_PROMPT_END) => fail(
                    file,
                    format!("may not contain \"{}\"", crate::hosted::FIRST_PROMPT_END),
                ),
                Ok(_) => texts.prompt = true,
                Err(why) => fail(file, why),
            }
        }
        if extension.provides(Kind::Guide) {
            let file = overrides::GUIDE_FILE;
            match seen.read(&dir.join(file)).and_then(needed) {
                Ok(_) => texts.guide = true,
                Err(why) => fail(file, why),
            }
        }
        if extension.provides(Kind::Recipes) {
            texts.recipes = true;
        }
        let named: Vec<&str> = [
            (texts.prompt, "prompt"),
            (texts.guide, "guide"),
            (texts.recipes, "recipes"),
        ]
        .iter()
        .filter_map(|(has, kind)| has.then_some(*kind))
        .collect();
        if !named.is_empty() {
            provided.extend(named.iter().map(|kind| (*kind).to_owned()));
            self.texts.push(texts);
        }
        if extension.provides(Kind::Behaviors) {
            provided.push("behaviors".into());
            self.behavior_dirs.push(dir.join("behaviors"));
        }
        provided
    }
}

/// The scripts the owner approved. A file that cannot be read approves nothing.
fn approvals(paths: &Paths, seen: &mut Seen, wrong: &mut Vec<String>) -> Approvals {
    let read = seen
        .read(&paths.approved_scripts())
        .and_then(|text| text.map_or(Ok(Approvals::default()), |t| Approvals::parse(&t)));
    read.unwrap_or_else(|why| {
        wrong.push(format!(
            "{}: {why}; no script counts as approved",
            trust::APPROVALS_FILE
        ));
        Approvals::default()
    })
}

/// What the files of a shared pack come to, read by themselves: for whoever has to decide
/// whether the pack may be used at all ([`pack::validate`]).
pub(crate) struct PackCheck {
    /// What it gives, extension by extension.
    pub used: Vec<String>,
    /// What of it is made for a later bridge, and left out by this one.
    pub later: Vec<String>,
    pub wrong: Vec<String>,
    /// The files that were read.
    pub read: Vec<PathBuf>,
    /// The extensions that provide recipes, and those that provide behaviors: files of those
    /// folders are read when they are asked for.
    pub recipes: Vec<String>,
    pub behaviors: Vec<String>,
}

/// Reads the pack in `dir` as the bridge would use it, and uses nothing of it.
pub(crate) fn check_pack(dir: &Path, runtimes: script::Runtimes) -> PackCheck {
    let mut seen = Seen::default();
    let (mut used, mut wrong, mut later) = (Vec::new(), Vec::new(), Vec::new());
    let origin = pack::origin();
    let extensions = manifest::read(dir, pack::DIR, &origin, &mut seen, &mut wrong, &mut later);
    // No approval of this computer is looked at: whether the pack is sound is the same
    // everywhere.
    let none = Approvals::default();
    let read = scripts::read(&extensions, runtimes, &none, &mut seen, &mut wrong);
    let scripts = Scripts::of(read.scripts);
    let action = |name: &str| for_files(name) || scripts.takes(name);
    let mut gathered = Gathered::default();
    for (extension, scripts) in extensions.iter().zip(read.counts) {
        let mut provided = gathered.take(extension, &mut seen, &mut wrong, &action);
        if extension.provides(Kind::Scripts) {
            provided.push(format!("{scripts} scripts"));
        }
        used.push(format!("{}: {}", extension.shown(), provided.join(", ")));
    }
    scripts.stop(script::Why::Reload);
    let providing = |kind: Kind| -> Vec<String> {
        let with = extensions.iter().filter(|e| e.provides(kind));
        with.map(|e| e.name.clone()).collect()
    };
    PackCheck {
        used,
        later,
        wrong,
        read: seen.found().map(Path::to_owned).collect(),
        recipes: providing(Kind::Recipes),
        behaviors: providing(Kind::Behaviors),
    }
}

/// Reads all of it. Never fails: what cannot be used is in [`Loaded::wrong`].
///
/// Two places are read. The configuration directory of this computer is [`Origin::ThisPc`]. The
/// shared pack that `pack` allows ([`pack::in_use`]) is [`Origin::Elsewhere`], whatever its
/// signature says: that proves where it was published from, not who wrote it. Any other source
/// of extensions from outside (files delivered through the page) reads through [`load_as`] and
/// says [`Origin::Elsewhere`] too; there is no way to read an extension without saying one.
pub fn load(paths: &Paths, pack: &pack::Setting) -> Loaded {
    load_as(paths, pack, &Origin::ThisPc, &script::runtime)
}

/// [`load`], for files of the configuration directory that reached this bridge as `origin`
/// says, with these runtimes.
fn load_as(
    paths: &Paths,
    pack: &pack::Setting,
    origin: &Origin,
    runtimes: script::Runtimes,
) -> Loaded {
    let mut seen = Seen::default();
    let (mut used, mut wrong, mut notes) = (Vec::new(), Vec::new(), Vec::new());
    let mut gathered = Gathered::default();
    // The lowest layer of files: the shared pack. A swap to another pack changes this file.
    seen.folder(&pack::current_file(paths));
    let mut extensions = Vec::new();
    let pack = match pack::in_use(paths, pack) {
        Ok(Some(in_use)) => {
            // Left out and said, not wrong: a pack is published for bridges of several ages.
            extensions = manifest::read(
                &in_use.dir,
                pack::DIR,
                &pack::origin(),
                &mut seen,
                &mut wrong,
                &mut notes,
            );
            Some(in_use)
        }
        Ok(None) => None,
        Err(why) => {
            wrong.push(format!("{}: {why}; no shared pack is used", pack::DIR));
            None
        }
    };
    // Above it, the owner's own. What is too new among those is theirs to put right.
    let mut later = Vec::new();
    extensions.extend(manifest::read(
        &paths.extensions(),
        DIR,
        origin,
        &mut seen,
        &mut wrong,
        &mut later,
    ));
    wrong.extend(later);
    let approvals = approvals(paths, &mut seen, &mut wrong);
    // The scripts first: a command may name an action that a script of any of them takes.
    let read = scripts::read(&extensions, runtimes, &approvals, &mut seen, &mut wrong);
    let (blocked, unsandboxed) = (read.blocked, read.unsandboxed);
    let scripts = Scripts::of(read.scripts);
    let action = |name: &str| for_files(name) || scripts.takes(name);
    for (extension, scripts) in extensions.iter().zip(read.counts) {
        let mut provided = gathered.take(extension, &mut seen, &mut wrong, &action);
        if extension.provides(Kind::Scripts) {
            provided.push(format!("{scripts} scripts"));
        }
        used.push(format!("{}: {}", extension.shown(), provided.join(", ")));
    }
    let Gathered {
        tools: file_tools,
        strings,
        commands,
        mut texts,
        mut behavior_dirs,
    } = gathered;
    // The highest first, below the owner's own folder.
    texts.push(overrides::Layer::all(paths.overrides()));
    texts.reverse();
    behavior_dirs.reverse();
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
    let unasked: Vec<String> = own.iter().flat_map(|own| own.unasked.clone()).collect();
    let tools = ToolSet::build(file_tools, own);
    for name in unasked.iter().filter(|n| tools.elsewhere().contains(n)) {
        notes.push(format!(
            "{}/{}: \"{name}\" is a tool of the shared pack, and those are always asked about: \
             what it does can change with the next pack. To use it unasked, copy it into an \
             extension of your own",
            overrides::DIR,
            overrides::TOOLS_FILE
        ));
    }
    if let Some(unknown) = named.iter().find(|n| !tools.exists(n)) {
        wrong.push(format!(
            "{}/{}: there is no tool \"{unknown}\"",
            overrides::DIR,
            overrides::TOOLS_FILE
        ));
    }
    Loaded {
        tools: Arc::new(tools),
        strings: Arc::new(Strings::with(strings)),
        scripts,
        commands: Commands::with(commands),
        texts: overrides::Files::with(texts),
        behavior_dirs,
        used,
        wrong,
        blocked,
        unsandboxed,
        notes,
        pack,
        seen,
    }
}

/// The runtimes of a test, as a plain function: it is kept where every thread can reach it.
#[cfg(test)]
pub(crate) type TestRuntimes = fn(&str) -> Option<&'static dyn script::Runtime>;

/// Told of every set as it comes into use.
type Watcher = Box<dyn Fn(&Loaded) + Send + Sync>;

/// The set in use, which a change to the files replaces.
pub struct Extensions {
    /// Without it there is only what is built in.
    paths: OnceLock<Paths>,
    now: RwLock<Arc<Loaded>>,
    /// Whether a shared pack is used, and which: the owner's setting. Off until it is said.
    pack: RwLock<pack::Setting>,
    /// Who asks the owner about the scripts a set holds back ([`ask`]).
    watcher: OnceLock<Watcher>,
    /// The tests' stand-in for files that came from elsewhere and a runtime without a sandbox.
    /// The bridge itself has neither, and this field is not in a build of it.
    #[cfg(test)]
    source: OnceLock<(Origin, TestRuntimes)>,
}

impl Default for Extensions {
    fn default() -> Self {
        Self {
            paths: OnceLock::new(),
            now: RwLock::new(Arc::new(Loaded::as_built())),
            pack: RwLock::new(pack::Setting::off()),
            watcher: OnceLock::new(),
            #[cfg(test)]
            source: OnceLock::new(),
        }
    }
}

impl Extensions {
    pub fn keep_in(&self, paths: Paths) {
        if self.paths.set(paths).is_ok() {
            self.reload();
        }
    }

    /// Says whether a shared pack is used, and which. It counts from the next time the files
    /// are read.
    pub fn set_pack(&self, setting: pack::Setting) {
        *self.pack.write().unwrap_or_else(|e| e.into_inner()) = setting;
    }

    pub fn pack_setting(&self) -> pack::Setting {
        self.pack.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Where the files are, once [`Extensions::keep_in`] said so.
    pub fn paths(&self) -> Option<&Paths> {
        self.paths.get()
    }

    /// Has `watcher` told of every set from now on. Set once, before the files are first read.
    pub fn watch(&self, watcher: impl Fn(&Loaded) + Send + Sync + 'static) {
        let _ = self.watcher.set(Box::new(watcher));
    }

    /// Has the files read as ones that reached this bridge as `origin` says, with these
    /// runtimes.
    #[cfg(test)]
    pub(crate) fn read_as(&self, origin: Origin, runtimes: TestRuntimes) {
        let _ = self.source.set((origin, runtimes));
    }

    /// Reads the files as they are now, without putting what they say into use: for whoever has
    /// to know what is there at this moment.
    pub fn read_now(&self) -> Option<Loaded> {
        let paths = self.paths.get()?;
        let pack = self.pack_setting();
        #[cfg(test)]
        if let Some((origin, runtimes)) = self.source.get() {
            return Some(load_as(paths, &pack, origin, runtimes));
        }
        Some(load(paths, &pack))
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
        let Some(loaded) = self.read_now() else {
            return self.current();
        };
        let loaded = Arc::new(loaded);
        for why in &loaded.wrong {
            tracing::warn!("{why}; it is left out");
        }
        for blocked in &loaded.blocked {
            tracing::warn!("{}", blocked.line());
        }
        for note in &loaded.unsandboxed {
            tracing::warn!("{note}");
        }
        for note in &loaded.notes {
            tracing::info!("{note}");
        }
        if !loaded.tools.from_files().is_empty() {
            tracing::info!("tools from files: {}", loaded.tools.from_files().join(", "));
        }
        let before = {
            let mut now = self.now.write().unwrap_or_else(|e| e.into_inner());
            std::mem::replace(&mut *now, loaded.clone())
        };
        // Whoever is in the middle of something still holds the old set: its scripts are
        // stopped here, not when the last of them lets go.
        before.scripts.stop(script::Why::Reload);
        if let Some(watcher) = self.watcher.get() {
            watcher(&loaded);
        }
        loaded
    }

    /// Stops every script, for good: the bridge is stopping.
    pub fn shut(&self) {
        self.current().scripts.stop(script::Why::Shutdown);
    }
}

#[cfg(test)]
mod tests;
