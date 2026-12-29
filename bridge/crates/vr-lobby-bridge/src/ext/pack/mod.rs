//! The shared pack: extensions that are kept in the repository (`pack/`), published with the
//! lobby page on every push to `main`, and fetched by each player's bridge, so that both players
//! have them without a bridge release.
//!
//! ```text
//! <site>/bridge-pack/v1/
//!   SHA256SUMS        "vr-lobby-pack v1", then `<sha256>  <path>` for every file
//!   SHA256SUMS.sig    Ed25519 over SHA256SUMS, base64, by the pack key
//!   files/<path>      the files, laid out as `extensions/` is: extensions.toml, <name>/…
//!
//! <config dir>/pack/
//!   current           the fingerprint of the pack in use
//!   <fingerprint>/    SHA256SUMS, SHA256SUMS.sig, files/…  as they were published
//!   status.toml       when the site was last asked, and what was wrong
//! ```
//!
//! The fingerprint of a pack is the SHA-256 of its `SHA256SUMS`.
//!
//! **What the signature says.** That these files were published from the repository's `main` and
//! were not changed on the way. It does not say who wrote them: the other player and both
//! players' coding agents push to `main`. So everything of a pack is
//! [`Origin::Elsewhere`](super::trust::Origin), and what a pack may do is decided by that, here
//! and in the reader ([`super::load`]), never by the signature:
//!
//! - It is the lowest layer of files: every extension of this computer and `overrides/` come
//!   above it, so nothing of a pack takes the place of a file of the owner's.
//! - A tool of it is always asked about. No file of a pack is read for who uses what unasked,
//!   and the owner's own `unasked` list does not reach a tool whose definition is the pack's.
//! - Its files are those of an extension and nothing else: a tool names an op of the page, a
//!   script is in a language that is compiled into the bridge, and any file that no reader of
//!   extensions takes makes the whole pack unusable ([`validate`]). There is no kind of file for
//!   the agent catalog, for a runtime or a program, for approvals or for the configuration.
//! - Its scripts pass the same gate as any other ([`super::trust`]).
//!
//! **Before anything is used**: the signature over `SHA256SUMS` with the key that is compiled
//! into this program, the hash of every file, the size limits, and the whole pack read as the
//! bridge would use it. One fault anywhere and the pack that was in use stays. The pack on disk
//! is checked again, signature and hashes, every time it is read.
//!
//! The key is not the release key: one that leaks cannot sign a program.

pub mod check;
pub mod fetch;

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use vr_lobby_updater::{parse_public_key, verify_signature};

use super::trust::Origin;
use super::{manifest, script};
use crate::config::{Config, PackSection, PackSource};
use crate::config_store::{create_private_dir, write_atomic};
use crate::paths::Paths;

/// The folder in the configuration directory, and how the layer is named to the owner.
pub const DIR: &str = "pack";
pub const INDEX: &str = "SHA256SUMS";
pub const SIGNATURE: &str = "SHA256SUMS.sig";
/// The first line of the index. Another format gets another line and another address.
pub const HEADER: &str = "vr-lobby-pack v1";
pub const FILES_DIR: &str = "files";
const CURRENT: &str = "current";
const STATUS: &str = "status.toml";
const INCOMING: &str = ".incoming-";

pub const MAX_INDEX_BYTES: usize = 64 * 1024;
pub const MAX_SIGNATURE_BYTES: usize = 1024;
/// As for a file of an extension of this computer.
pub const MAX_FILE_BYTES: usize = 256 * 1024;
pub const MAX_TOTAL_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_FILES: usize = 256;

/// Where the page of this repository is published. Not taken from the page that connects: a
/// page does not choose where the bridge fetches from.
const DEFAULT_URL: &str = "https://aang-dev-ag.github.io/vr-lobby/bridge-pack/v1/";
/// The key packs are signed with, set by the release build. A build without it has no pack.
const PUBLIC_KEY: Option<&str> = option_env!("VR_LOBBY_PACK_PUBKEY");

/// How the files of a pack reached this bridge, whatever its signature.
pub fn origin() -> Origin {
    Origin::Elsewhere("the shared pack published with the lobby page".into())
}

/// Whether a shared pack is used, and which.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Setting {
    /// `[pack] source`: `false` for `"builtin"`.
    pub enabled: bool,
    /// Only a pack whose fingerprint begins like this.
    pub pin: Option<String>,
    /// Where it is published, ending in `/`.
    pub url: String,
    /// Without it nothing is fetched and nothing cached is used.
    pub key: Option<[u8; 32]>,
}

impl Setting {
    /// No pack at all.
    pub fn off() -> Self {
        Self {
            enabled: false,
            pin: None,
            url: DEFAULT_URL.to_owned(),
            key: None,
        }
    }

    /// What `[pack]` of the configuration says, with the key this program was built with.
    pub fn of(section: &PackSection) -> Self {
        let key = PUBLIC_KEY
            .filter(|k| !k.trim().is_empty())
            .and_then(|k| parse_public_key(k).ok());
        Self {
            enabled: section.source == PackSource::Site,
            pin: (!section.pin.is_empty()).then(|| section.pin.to_ascii_lowercase()),
            url: if section.url.is_empty() {
                DEFAULT_URL.to_owned()
            } else {
                section.url.clone()
            },
            key,
        }
    }

    /// The same, read from the configuration in `paths`; one that cannot be read is as none.
    pub fn configured(paths: &Paths) -> Self {
        let section = Config::load(paths).map(|c| c.pack).unwrap_or_default();
        Self::of(&section)
    }

    /// Why no pack is used, if none can be.
    pub fn why_not(&self) -> Option<&'static str> {
        if !self.enabled {
            Some("turned off: [pack] source = \"builtin\"")
        } else if self.key.is_none() {
            Some("this build has no key for packs, as a build that is not a release")
        } else {
            None
        }
    }

    fn allows(&self, fingerprint: &str) -> Result<(), String> {
        match &self.pin {
            Some(pin) if !fingerprint.starts_with(pin.as_str()) => Err(format!(
                "[pack] pin allows only {pin}…, and this is {}",
                short(fingerprint)
            )),
            _ => Ok(()),
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn sha256(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn is_hash(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The first eight characters of a fingerprint, as the owner compares them.
pub fn short(fingerprint: &str) -> String {
    super::ask::fingerprint(fingerprint)
}

/// A name that is a file on every system: letters, digits, `-`, `_` and `.`, not beginning or
/// ending with a dot, and none of the names Windows keeps for devices.
fn is_plain(name: &str) -> bool {
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.';
    let stem = name.split('.').next().unwrap_or_default();
    let stem = stem.to_ascii_lowercase();
    let device = matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4
            && (stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.ends_with(|c: char| c.is_ascii_digit()));
    (1..=64).contains(&name.len())
        && name.chars().all(plain)
        && !name.starts_with('.')
        && !name.ends_with('.')
        && !device
}

/// The path of a file of a pack: `extensions.toml`, `<extension>/<file>`, or
/// `<extension>/recipes/<file>` and `<extension>/behaviors/<file>`. Nothing leads out.
pub fn is_path(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    if !parts.iter().all(|part| is_plain(part)) {
        return false;
    }
    match parts.as_slice() {
        [file] => *file == manifest::MANIFEST_FILE,
        [extension, _file] => manifest::is_name(extension),
        [extension, folder, _file] => {
            manifest::is_name(extension)
                && matches!(*folder, crate::overrides::RECIPES_DIR | "behaviors")
        }
        _ => false,
    }
}

/// `SHA256SUMS`, read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Index {
    /// Each file's path and SHA-256, in the order of the index.
    pub files: Vec<(String, String)>,
    /// The SHA-256 of the index itself.
    pub fingerprint: String,
}

impl Index {
    /// Reads the index. It says nothing of who made it: see [`signed_index`].
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() > MAX_INDEX_BYTES {
            return Err(format!("{INDEX} is larger than {MAX_INDEX_BYTES} bytes"));
        }
        let text = std::str::from_utf8(bytes).map_err(|_| format!("{INDEX} is not text"))?;
        let mut lines = text.strip_suffix('\n').unwrap_or(text).split('\n');
        if lines.next() != Some(HEADER) {
            return Err(format!(
                "{INDEX} does not begin with \"{HEADER}\": it is not a pack this bridge reads"
            ));
        }
        let mut files: Vec<(String, String)> = Vec::new();
        let mut names = BTreeSet::new();
        for line in lines {
            let listed = line.split_once("  ");
            let Some((hash, path)) = listed.filter(|(hash, _)| is_hash(hash)) else {
                return Err(format!("{INDEX} has a line that is not `<sha256>  <path>`"));
            };
            if !is_path(path) {
                return Err(format!(
                    "{INDEX} lists \"{}\", which is no place for a file of a pack",
                    crate::text::clip(path, 80)
                ));
            }
            // Two names that differ only in case are one file on Windows.
            if !names.insert(path.to_ascii_lowercase()) {
                return Err(format!("{INDEX} lists {path} twice"));
            }
            files.push((path.to_owned(), hash.to_owned()));
        }
        if files.len() > MAX_FILES {
            return Err(format!("a pack has at most {MAX_FILES} files"));
        }
        Ok(Self {
            files,
            fingerprint: sha256(bytes),
        })
    }
}

/// The index, if `signature` is the one `key` made over exactly these bytes.
pub fn signed_index(key: &[u8; 32], index: &[u8], signature: &str) -> Result<Index, String> {
    if index.len() > MAX_INDEX_BYTES || signature.len() > MAX_SIGNATURE_BYTES {
        return Err(format!("{INDEX} or its signature is too large"));
    }
    verify_signature(key, index, signature)
        .map_err(|_| "the pack is not signed with this program's key for packs".to_owned())?;
    Index::parse(index)
}

/// A pack as it was downloaded, before anything of it is believed.
#[derive(Debug, Clone)]
pub struct Fetched {
    pub index: Vec<u8>,
    pub signature: String,
    /// The files, by their path in the index.
    pub files: Vec<(String, Vec<u8>)>,
}

impl Fetched {
    /// The index, if the signature is `key`'s and every file is the one it lists, no more and
    /// no fewer, within the limits.
    pub fn verified(&self, key: &[u8; 32]) -> Result<Index, String> {
        let index = signed_index(key, &self.index, &self.signature)?;
        self.holds(&index)?;
        Ok(index)
    }

    /// Whether the files are those `index` lists, each with its hash, within the limits.
    fn holds(&self, index: &Index) -> Result<(), String> {
        if self.files.len() != index.files.len() {
            return Err("the files are not those the pack lists".into());
        }
        let mut total = 0usize;
        for (path, hash) in &index.files {
            let Some((_, data)) = self.files.iter().find(|(name, _)| name == path) else {
                return Err(format!("{path} is missing"));
            };
            total += data.len();
            if data.len() > MAX_FILE_BYTES {
                return Err(format!("{path} is larger than {MAX_FILE_BYTES} bytes"));
            }
            if total > MAX_TOTAL_BYTES {
                return Err(format!("the pack is larger than {MAX_TOTAL_BYTES} bytes"));
            }
            if sha256(data) != *hash {
                return Err(format!(
                    "{path} is not the file that was signed: its checksum differs"
                ));
            }
        }
        Ok(())
    }
}

fn root(paths: &Paths) -> PathBuf {
    paths.dir.join(DIR)
}

/// The file that names the pack in use.
pub fn current_file(paths: &Paths) -> PathBuf {
    root(paths).join(CURRENT)
}

fn read_capped(file: &Path, cap: usize) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    // A link could lead anywhere.
    if !std::fs::symlink_metadata(file).is_ok_and(|info| info.is_file()) {
        return Err(format!("{name} is missing"));
    }
    let mut data = Vec::new();
    std::fs::File::open(file)
        .and_then(|opened| opened.take(cap as u64 + 1).read_to_end(&mut data))
        .map_err(|e| format!("{name} cannot be read: {e}"))?;
    if data.len() > cap {
        return Err(format!("{name} is larger than {cap} bytes"));
    }
    Ok(data)
}

/// Every file below `dir`, as paths with `/`. Anything that is neither a file nor a folder, or
/// deeper than a pack goes, is an error.
fn files_below(
    dir: &Path,
    prefix: &str,
    depth: usize,
    out: &mut Vec<String>,
) -> Result<(), String> {
    let entries = std::fs::read_dir(dir).map_err(|e| format!("the pack cannot be read: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("the pack cannot be read: {e}"))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = format!("{prefix}{name}");
        let info = std::fs::symlink_metadata(entry.path()).map_err(|e| e.to_string())?;
        if info.is_file() {
            out.push(path);
        } else if info.is_dir() && depth < 2 {
            files_below(&entry.path(), &format!("{path}/"), depth + 1, out)?;
        } else {
            return Err(format!("{path} is not a file of a pack"));
        }
        if out.len() > MAX_FILES {
            return Err(format!("a pack has at most {MAX_FILES} files"));
        }
    }
    Ok(())
}

/// Checks a pack on disk as one that was just downloaded: `dir` holds what `fingerprint` names,
/// signed by `key`, every file as listed and no other.
fn verify_dir(dir: &Path, key: &[u8; 32], fingerprint: &str) -> Result<Index, String> {
    let index = read_capped(&dir.join(INDEX), MAX_INDEX_BYTES)?;
    let signature = read_capped(&dir.join(SIGNATURE), MAX_SIGNATURE_BYTES)?;
    let signature = String::from_utf8(signature).map_err(|_| "the signature is not text")?;
    let mut names = Vec::new();
    let files = dir.join(FILES_DIR);
    if files.is_dir() {
        files_below(&files, "", 0, &mut names)?;
    }
    let mut fetched = Fetched {
        index,
        signature,
        files: Vec::new(),
    };
    for name in names {
        let data = read_capped(&files.join(&name), MAX_FILE_BYTES)?;
        fetched.files.push((name, data));
    }
    let index = fetched.verified(key)?;
    if index.fingerprint != fingerprint {
        return Err("it is not the pack its folder is named for".into());
    }
    Ok(index)
}

/// The pack in use on this computer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InUse {
    /// Where its files are: read like `extensions/`.
    pub dir: PathBuf,
    pub fingerprint: String,
    /// When it came into use here.
    pub since: Option<SystemTime>,
    pub files: usize,
}

/// The pack to read, if `setting` allows one and one that is sound is kept. `Err`: one is kept
/// and it cannot be used.
///
/// The signature and every hash are checked here again, each time: a pack on disk is believed
/// no more than one from the network.
pub fn in_use(paths: &Paths, setting: &Setting) -> Result<Option<InUse>, String> {
    let (true, Some(key)) = (setting.enabled, setting.key) else {
        return Ok(None);
    };
    let current = current_file(paths);
    let Ok(text) = std::fs::read_to_string(&current) else {
        return Ok(None);
    };
    let fingerprint = text.trim();
    if !is_hash(fingerprint) {
        return Err(format!("{DIR}/{CURRENT} does not name a pack"));
    }
    setting.allows(fingerprint)?;
    let dir = root(paths).join(fingerprint);
    let index = verify_dir(&dir, &key, fingerprint)
        .map_err(|why| format!("the pack kept on this computer does not check out: {why}"))?;
    Ok(Some(InUse {
        dir: dir.join(FILES_DIR),
        fingerprint: fingerprint.to_owned(),
        since: std::fs::metadata(&current).and_then(|m| m.modified()).ok(),
        files: index.files.len(),
    }))
}

/// Reads the pack in `files` as the bridge would use it. `Ok`: what it gives, and what of it is
/// for a later bridge. `Err`: it is not used, and why.
///
/// Stricter than the reader of the owner's own files, which leaves a broken file out and takes
/// the rest: a pack is used whole or not at all, so that both players have the same one. The
/// one thing that is left out without fault is an extension made for a later bridge.
pub fn validate(
    files: &Path,
    index: &Index,
    runtimes: script::Runtimes,
) -> Result<(Vec<String>, Vec<String>), String> {
    let mut check = super::check_pack(files, runtimes);
    // Every file has to be one that a reader of extensions takes. A file that nothing reads is
    // not harmless: it is something this bridge does not know, or something a pack has no
    // business carrying (an agent catalog, approvals, a configuration, a program).
    let read: BTreeSet<String> = check
        .read
        .iter()
        .filter_map(|path| path.strip_prefix(files).ok())
        .map(|path| path.to_string_lossy().replace('\\', "/"))
        .collect();
    for (path, _) in &index.files {
        let parts: Vec<&str> = path.split('/').collect();
        let asked_for_later = match parts.as_slice() {
            [extension, "recipes", file] => {
                check.recipes.iter().any(|e| e == extension)
                    && file
                        .strip_suffix(".md")
                        .is_some_and(crate::overrides::is_recipe_file)
            }
            [extension, "behaviors", file] => {
                check.behaviors.iter().any(|e| e == extension)
                    && file
                        .strip_suffix(".js")
                        .is_some_and(crate::behaviors::is_name)
            }
            _ => false,
        };
        // A folder that is left out for being too new is not looked into.
        let of_later = check
            .later
            .iter()
            .any(|note| note.starts_with(&format!("{DIR}/{}:", parts[0])))
            || check
                .later
                .iter()
                .any(|note| note.starts_with(&format!("{DIR}/{}:", manifest::MANIFEST_FILE)));
        if !read.contains(path) && !asked_for_later && !of_later {
            check.wrong.push(format!(
                "{DIR}/{path}: no extension reads it; a pack carries the files of its extensions \
                 and nothing else"
            ));
        }
    }
    if check.wrong.is_empty() {
        Ok((check.used, check.later))
    } else {
        Err(check.wrong.join("; "))
    }
}

/// Removes what earlier packs left, but for the one in use: whoever reads at this moment reads
/// that one.
fn prune(root: &Path, keep: Option<&str>) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let old = (is_hash(&name) && Some(name.as_str()) != keep) || name.starts_with(INCOMING);
        if old && entry.path().is_dir() {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Renames a folder. A virus scanner may hold a file that was just written for a moment.
fn rename(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut tries = 0;
    loop {
        match std::fs::rename(from, to) {
            Err(_) if tries < 5 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(60));
            }
            done => return done,
        }
    }
}

/// Takes a downloaded pack into use: checks all of it, writes it beside the one in use, and
/// only then names it as the current one. `Ok`: its fingerprint. On any `Err` the pack that was
/// in use is untouched. Blocks; the caller reads the files anew afterwards.
pub fn store(paths: &Paths, fetched: &Fetched, setting: &Setting) -> Result<String, String> {
    let key = setting
        .key
        .ok_or("this build has no key for packs, so it takes none")?;
    let index = fetched.verified(&key)?;
    setting.allows(&index.fingerprint)?;
    let root = root(paths);
    let io = |e: std::io::Error| format!("the pack cannot be kept on this computer: {e}");
    create_private_dir(&root).map_err(io)?;
    let now = std::fs::read_to_string(root.join(CURRENT)).ok();
    prune(&root, now.as_deref().map(str::trim));
    // Beside where it will be, so that the rename stays on one volume. Removed if anything
    // below fails.
    let incoming = tempfile::Builder::new()
        .prefix(INCOMING)
        .tempdir_in(&root)
        .map_err(io)?;
    std::fs::write(incoming.path().join(INDEX), &fetched.index).map_err(io)?;
    std::fs::write(incoming.path().join(SIGNATURE), &fetched.signature).map_err(io)?;
    let files = incoming.path().join(FILES_DIR);
    std::fs::create_dir(&files).map_err(io)?;
    for (path, data) in &fetched.files {
        let file = files.join(path);
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(io)?;
        }
        std::fs::write(file, data).map_err(io)?;
    }
    validate(&files, &index, &script::runtime)?;
    let target = root.join(&index.fingerprint);
    if target.exists() {
        // One that was kept under this name and did not check out, or was left half-way.
        std::fs::remove_dir_all(&target).map_err(io)?;
    }
    let incoming = incoming.keep();
    if let Err(error) = rename(&incoming, &target) {
        let _ = std::fs::remove_dir_all(&incoming);
        return Err(io(error));
    }
    // The swap: a reader sees the old pack or the new one, whole.
    write_atomic(
        &root.join(CURRENT),
        format!("{}\n", index.fingerprint).as_bytes(),
    )
    .map_err(io)?;
    Ok(index.fingerprint)
}

/// What became of the last look at the site, for `config check`: the bridge that runs writes
/// it, another process reads it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Status {
    /// When the site was last asked and answered with a pack that is in use now, in seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked: Option<u64>,
    /// Why the pack the site has now is not in use, or why the site could not be asked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem_at: Option<u64>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

impl Status {
    pub fn read(paths: &Paths) -> Self {
        let text = std::fs::read_to_string(root(paths).join(STATUS)).unwrap_or_default();
        toml::from_str(&text).unwrap_or_default()
    }

    fn write(&self, paths: &Paths) {
        if let Ok(text) = toml::to_string(self) {
            let _ = write_atomic(&root(paths).join(STATUS), text.as_bytes());
        }
    }
}

/// "40 s", "3 min", "2 h", "5 days".
fn span(seconds: u64) -> String {
    match seconds {
        0..120 => format!("{seconds} s"),
        120..7200 => format!("{} min", seconds / 60),
        7200..172_800 => format!("{} h", seconds / 3600),
        _ => format!("{} days", seconds / 86_400),
    }
}

/// What `config check` says of the shared pack: whether one is used, which, how old, and what
/// was wrong the last time the site was asked.
pub fn report(setting: &Setting, in_use: Option<&InUse>, status: &Status) -> Vec<String> {
    if let Some(why) = setting.why_not() {
        return vec![format!("shared pack: none ({why})")];
    }
    let ago = |at: u64| span(now().saturating_sub(at));
    let mut lines = Vec::new();
    match in_use {
        Some(pack) => {
            let since = pack
                .since
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or_else(String::new, |d| {
                    format!(", in use for {}", ago(d.as_secs()))
                });
            let checked = status.checked.map_or_else(String::new, |at| {
                format!(", the site last had the same {} ago", ago(at))
            });
            lines.push(format!(
                "shared pack: {} ({} files{since}{checked}; sha256 {}) from {}",
                short(&pack.fingerprint),
                pack.files,
                pack.fingerprint,
                setting.url
            ));
        }
        None => lines.push(format!(
            "shared pack: none yet; it is fetched from {} while the bridge runs",
            setting.url
        )),
    }
    if let Some(pin) = &setting.pin {
        lines.push(format!("shared pack: pinned to {pin}… ([pack] pin)"));
    }
    if let Some(problem) = &status.problem {
        let at = status
            .problem_at
            .map_or_else(String::new, |at| format!(" ({} ago)", ago(at)));
        let kept = if in_use.is_some() {
            "the one above stays in use"
        } else {
            "none is in use"
        };
        lines.push(format!("shared pack: not updated{at}: {problem}; {kept}"));
    }
    lines
}

/// The same in a few words, for the settings the lobby shows.
pub fn fact(paths: &Paths, setting: &Setting) -> String {
    if !setting.enabled {
        return "off".into();
    }
    if setting.key.is_none() {
        return "none: this build cannot check one".into();
    }
    match in_use(paths, setting) {
        Ok(Some(pack)) => {
            let since = pack.since.and_then(|t| t.duration_since(UNIX_EPOCH).ok());
            let age = since.map_or_else(String::new, |d| {
                format!(", in use for {}", span(now().saturating_sub(d.as_secs())))
            });
            format!("{}{age}", short(&pack.fingerprint))
        }
        Ok(None) => "none yet".into(),
        Err(_) => "the one kept here does not check out".into(),
    }
}

#[cfg(test)]
mod tests;
