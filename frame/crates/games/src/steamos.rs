//! Native SteamOS library scanner, pure-Rust Valve KeyValues (VDF) parser, fail-closed hidden-app
//! privacy filter, cover art JPEG encoder, approval choices persistence, and launch command builder.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Cursor;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::{env, fs};

use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageReader};
use log::{debug, warn};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use vr_lobby_proto::GAME_ART_MAX_B64_LENGTH;

use crate::desk::{LABEL_H, LABEL_W};
use crate::library::{
    clamp_game_name, is_program_id, is_valid_app_id, parse_choices, serialize_choices,
    FIRST_PROGRAM_ID, GameEntry, ShelfChoices, MAX_LIBRARY_GAMES,
};

const MAX_VDF_DEPTH: usize = 64;
const MAX_VR_SCAN_DEPTH: usize = 5;
const MAX_ART_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_PROGRAMS: usize = 50;
const COVER_QUALITIES: [u8; 3] = [74, 50, 30];

const COVER_FILENAMES: &[&str] = &[
    "library_600x900.jpg",
    "library_capsule.jpg",
    "library_header.jpg",
    "header.jpg",
];

const VR_RUNTIME_FILES: &[&str] = &[
    "openvr_api.dll",
    "openxr_loader.dll",
    "OVRPlugin.dll",
    "LibOVRRT64_1.dll",
    "libopenvr_api.so",
    "libopenxr_loader.so",
    "libopenxr_loader.so.1",
];

// --- Pure-Rust Valve KeyValues (VDF) parser ---

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum VdfValue {
    String(String),
    Section(VdfSection),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct VdfSection {
    pub entries: Vec<(String, VdfValue)>,
}

impl VdfSection {
    /// Case-insensitive lookup for the first entry matching `key`.
    pub fn get(&self, key: &str) -> Option<&VdfValue> {
        self.entries
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .map(|(_, v)| v)
    }

    pub fn get_str(&self, key: &str) -> Option<&str> {
        match self.get(key) {
            Some(VdfValue::String(s)) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn get_section(&self, key: &str) -> Option<&VdfSection> {
        match self.get(key) {
            Some(VdfValue::Section(sec)) => Some(sec),
            _ => None,
        }
    }

    pub fn get_path(&self, path: &[&str]) -> Option<&VdfValue> {
        let (&first, rest) = path.split_first()?;
        let mut cur = self.get(first)?;
        for &part in rest {
            match cur {
                VdfValue::Section(sec) => cur = sec.get(part)?,
                VdfValue::String(_) => return None,
            }
        }
        Some(cur)
    }

    pub fn get_section_path(&self, path: &[&str]) -> Option<&VdfSection> {
        match self.get_path(path) {
            Some(VdfValue::Section(sec)) => Some(sec),
            _ => None,
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &VdfValue)> {
        self.entries.iter().map(|(k, v)| (k.as_str(), v))
    }
}

struct VdfParser<'a> {
    src: &'a [u8],
    pos: usize,
}

impl<'a> VdfParser<'a> {
    fn new(input: &'a str) -> Self {
        let stripped = input.strip_prefix('\u{feff}').unwrap_or(input);
        Self {
            src: stripped.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws_and_comments(&mut self) {
        while self.pos < self.src.len() {
            let b = self.src[self.pos];
            if b.is_ascii_whitespace() {
                self.pos += 1;
            } else if b == b'/' && self.pos + 1 < self.src.len() && self.src[self.pos + 1] == b'/' {
                self.pos += 2;
                while self.pos < self.src.len() && self.src[self.pos] != b'\n' {
                    self.pos += 1;
                }
            } else {
                break;
            }
        }
    }

    fn peek(&mut self) -> Option<u8> {
        self.skip_ws_and_comments();
        self.src.get(self.pos).copied()
    }

    fn parse_quoted(&mut self) -> Result<String> {
        if self.src.get(self.pos) != Some(&b'"') {
            bail!("expected '\"' at byte {}", self.pos);
        }
        self.pos += 1;
        let mut buf = Vec::new();
        while self.pos < self.src.len() {
            let b = self.src[self.pos];
            self.pos += 1;
            match b {
                b'"' => {
                    return String::from_utf8(buf).context("VDF string is not valid UTF-8");
                }
                b'\\' => {
                    let Some(&esc) = self.src.get(self.pos) else {
                        bail!("unterminated escape sequence in VDF string");
                    };
                    self.pos += 1;
                    match esc {
                        b'"' => buf.push(b'"'),
                        b'\\' => buf.push(b'\\'),
                        b'n' => buf.push(b'\n'),
                        b't' => buf.push(b'\t'),
                        b'r' => buf.push(b'\r'),
                        other => buf.push(other),
                    }
                }
                other => buf.push(other),
            }
        }
        bail!("unterminated VDF quoted string");
    }

    fn parse_unquoted(&mut self) -> Result<String> {
        let start = self.pos;
        while self.pos < self.src.len() {
            let b = self.src[self.pos];
            if b.is_ascii_whitespace() || matches!(b, b'{' | b'}' | b'"') {
                break;
            }
            if b == b'/' && self.pos + 1 < self.src.len() && self.src[self.pos + 1] == b'/' {
                break;
            }
            self.pos += 1;
        }
        if self.pos == start {
            bail!("unexpected character {:?} at byte {}", self.src[start] as char, start);
        }
        std::str::from_utf8(&self.src[start..self.pos])
            .map(ToOwned::to_owned)
            .context("VDF token is not valid UTF-8")
    }

    fn parse_token(&mut self) -> Result<String> {
        self.skip_ws_and_comments();
        match self.src.get(self.pos) {
            Some(b'"') => self.parse_quoted(),
            Some(_) => self.parse_unquoted(),
            None => bail!("unexpected end of VDF input"),
        }
    }

    fn skip_optional_conditional(&mut self) -> Result<()> {
        if self.peek() == Some(b'[') {
            self.pos += 1;
            while self.pos < self.src.len() {
                if self.src[self.pos] == b']' {
                    self.pos += 1;
                    return Ok(());
                }
                self.pos += 1;
            }
            bail!("unterminated VDF conditional bracket");
        }
        Ok(())
    }

    fn parse_section(&mut self, nested: bool, depth: usize) -> Result<VdfSection> {
        if depth > MAX_VDF_DEPTH {
            bail!("VDF nesting depth exceeded limit ({MAX_VDF_DEPTH})");
        }
        let mut entries = Vec::new();
        loop {
            match self.peek() {
                None => {
                    if nested {
                        bail!("unterminated VDF section (missing '}}')");
                    }
                    break;
                }
                Some(b'}') => {
                    if !nested {
                        bail!("unexpected '}}' at byte {}", self.pos);
                    }
                    self.pos += 1;
                    break;
                }
                Some(b'{') => {
                    bail!("unexpected '{{' without key at byte {}", self.pos);
                }
                Some(_) => {
                    let key = self.parse_token()?;
                    let next = self.peek().context("missing value for VDF key")?;
                    let value = if next == b'{' {
                        self.pos += 1;
                        VdfValue::Section(self.parse_section(true, depth + 1)?)
                    } else if next == b'}' {
                        bail!("missing value for VDF key {key:?}");
                    } else {
                        let s = self.parse_token()?;
                        self.skip_optional_conditional()?;
                        VdfValue::String(s)
                    };
                    entries.push((key, value));
                }
            }
        }
        Ok(VdfSection { entries })
    }
}

/// Parses Valve KeyValues (VDF/ACF) text into a section tree supporting nested sections, escaped
/// quotes/backslashes, line comments (`//`), and case-insensitive lookups.
pub fn parse_vdf(input: &str) -> Result<VdfSection> {
    let mut parser = VdfParser::new(input);
    parser.parse_section(false, 0)
}

// --- Pure-Rust FIPS 180-4 SHA-256 (for deterministic cross-platform program IDs) ---

const SHA256_K: [u32; 64] = [
    0x428a_2f98, 0x7137_4491, 0xb5c0_fbcf, 0xe9b5_dba5, 0x3956_c25b, 0x59f1_11f1, 0x923f_82a4,
    0xab1c_5ed5, 0xd807_aa98, 0x1283_5b01, 0x2431_85be, 0x550c_7dc3, 0x72be_5d74, 0x80de_b1fe,
    0x9bdc_06a7, 0xc19b_f174, 0xe49b_69c1, 0xefbe_4786, 0x0fc1_9dc6, 0x240c_a1cc, 0x2de9_2c6f,
    0x4a74_84aa, 0x5cb0_a9dc, 0x76f9_88da, 0x983e_5152, 0xa831_c66d, 0xb003_27c8, 0xbf59_7fc7,
    0xc6e0_0bf3, 0xd5a7_9147, 0x06ca_6351, 0x1429_2967, 0x27b7_0a85, 0x2e1b_2138, 0x4d2c_6dfc,
    0x5338_0d13, 0x650a_7354, 0x766a_0abb, 0x81c2_c92e, 0x9272_2c85, 0xa2bf_e8a1, 0xa81a_664b,
    0xc24b_8b70, 0xc76c_51a3, 0xd192_e819, 0xd699_0624, 0xf40e_3585, 0x106a_a070, 0x19a4_c116,
    0x1e37_6c08, 0x2748_774c, 0x34b0_bcb5, 0x391c_0cb3, 0x4ed8_aa4a, 0x5b9c_ca4f, 0x682e_6ff3,
    0x748f_82ee, 0x78a5_636f, 0x84c8_7814, 0x8cc7_0208, 0x90be_fffa, 0xa450_6ceb, 0xbef9_a3f7,
    0xc671_78f2,
];

pub(crate) fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09_e667, 0xbb67_ae85, 0x3c6e_f372, 0xa54f_f53a, 0x510e_527f, 0x9b05_688c, 0x1f83_d9ab,
        0x5be0_cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 64];
    for chunk in padded.as_chunks::<64>().0 {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

// --- User-added local programs ---

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalProgram {
    pub app_id: u32,
    pub name: String,
    pub path: PathBuf,
}

/// Derives a deterministic ID in `FIRST_PROGRAM_ID..=u32::MAX` from the lowercased program name,
/// matching `tools/desktop-agent/desktop-agent.ps1` (`SHA-256` first 4 bytes LE mod `FIRST_PROGRAM_ID`).
pub fn derive_program_id(name: &str, existing_ids: &[u32]) -> u32 {
    let digest = sha256(name.to_lowercase().as_bytes());
    let mut offset = u32::from_le_bytes([digest[0], digest[1], digest[2], digest[3]])
        % FIRST_PROGRAM_ID;
    while existing_ids.contains(&(FIRST_PROGRAM_ID + offset)) {
        offset = (offset + 1) % FIRST_PROGRAM_ID;
    }
    FIRST_PROGRAM_ID + offset
}

pub fn normalize_program_name(name: &str) -> String {
    let stripped = name.trim().strip_suffix(" - Shortcut").unwrap_or(name.trim());
    clamp_game_name(stripped)
}

pub fn add_local_program(
    programs: &mut Vec<LocalProgram>,
    name: Option<&str>,
    path: PathBuf,
) -> Result<u32> {
    if path.as_os_str().is_empty() {
        bail!("program path cannot be empty");
    }
    if let Some(existing) = programs.iter().find(|p| p.path == path) {
        return Ok(existing.app_id);
    }
    if programs.len() >= MAX_PROGRAMS {
        bail!("no more than {MAX_PROGRAMS} programs fit; remove one first");
    }
    let raw_name = match name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(n) => n.to_string(),
        None => path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default(),
    };
    let clean_name = normalize_program_name(&raw_name);
    if clean_name.is_empty() {
        bail!("program name cannot be empty");
    }
    let existing_ids: Vec<u32> = programs.iter().map(|p| p.app_id).collect();
    let app_id = derive_program_id(&clean_name, &existing_ids);
    programs.push(LocalProgram {
        app_id,
        name: clean_name,
        path,
    });
    Ok(app_id)
}

// --- Paths & choices persistence ---

pub fn default_steam_root() -> PathBuf {
    if let Some(home) = env::var_os("HOME") {
        let primary = PathBuf::from(&home).join(".local/share/Steam");
        if primary.exists() {
            return primary;
        }
        let symlink = PathBuf::from(&home).join(".steam/steam");
        if symlink.exists() {
            return symlink;
        }
        return primary;
    }
    PathBuf::from(".local/share/Steam")
}

pub fn default_choices_path() -> PathBuf {
    if let Some(xdg) = env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(xdg).join("vr-lobby/game-shelf-choices.json");
    }
    if let Some(home) = env::var_os("HOME") {
        return PathBuf::from(home).join(".config/vr-lobby/game-shelf-choices.json");
    }
    PathBuf::from(".config/vr-lobby/game-shelf-choices.json")
}

/// Loads saved per-game approval choices. Missing or unreadable files return an empty map so
/// every game starts undecided (fail-closed).
pub fn load_choices(path: &Path) -> ShelfChoices {
    match fs::read_to_string(path) {
        Ok(text) => parse_choices(&text),
        Err(err) => {
            if err.kind() != std::io::ErrorKind::NotFound {
                warn!("game shelf choices unreadable at {}: {err}", path.display());
            }
            ShelfChoices::new()
        }
    }
}

/// Persists per-game approval choices atomically via a temporary file and rename.
pub fn save_choices(path: &Path, choices: &ShelfChoices) -> Result<()> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)
            .with_context(|| format!("creating choices directory {}", parent.display()))?;
    }
    let staged = path.with_extension("json.new");
    let json = serialize_choices(choices);
    fs::write(&staged, json.as_bytes())
        .with_context(|| format!("writing staged choices file {}", staged.display()))?;
    fs::rename(&staged, path)
        .with_context(|| format!("renaming choices file into {}", path.display()))?;
    Ok(())
}

// --- Steam library discovery & fail-closed hidden-app privacy ---

#[derive(Clone, Debug)]
pub struct SteamScanConfig {
    pub steam_root: PathBuf,
    pub programs: Vec<LocalProgram>,
}

impl Default for SteamScanConfig {
    fn default() -> Self {
        Self {
            steam_root: default_steam_root(),
            programs: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SteamScanResult {
    pub steam_found: bool,
    /// Installed VR Steam games that are not hidden (always empty when `hidden_unknown` is true).
    pub games: Vec<GameEntry>,
    /// True when the Steam hidden-games list could not be read reliably (fail-closed).
    pub hidden_unknown: bool,
    /// Number of installed VR games filtered out because they are hidden in Steam.
    pub hidden_count: usize,
    /// Public summaries of user-added local programs (paths are never included).
    pub programs: Vec<GameEntry>,
}

impl SteamScanResult {
    /// Combined list of non-hidden VR Steam games and user-added programs, capped at
    /// `MAX_LIBRARY_GAMES`.
    pub fn all_entries(&self) -> Vec<GameEntry> {
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        for g in self.games.iter().chain(self.programs.iter()) {
            if seen.insert(g.app_id) {
                out.push(g.clone());
                if out.len() >= MAX_LIBRARY_GAMES {
                    break;
                }
            }
        }
        out
    }
}

#[derive(Debug)]
struct HiddenIdsResult {
    ok: bool,
    ids: BTreeSet<u32>,
}

fn canonical_dir_key(path: &Path) -> String {
    let s = path.to_string_lossy();
    s.trim_end_matches(['/', '\\']).to_ascii_lowercase()
}

/// Returns the root Steam directory plus any additional library folders listed in
/// `steamapps/libraryfolders.vdf`.
pub fn steam_library_dirs(steam_root: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![steam_root.to_path_buf()];
    let mut seen = BTreeSet::new();
    seen.insert(canonical_dir_key(steam_root));

    let vdf_path = steam_root.join("steamapps/libraryfolders.vdf");
    let Ok(text) = fs::read_to_string(&vdf_path) else {
        return dirs;
    };
    let Ok(root) = parse_vdf(&text) else {
        warn!("could not parse {}", vdf_path.display());
        return dirs;
    };
    let Some(folders) = root.get_section("libraryfolders") else {
        return dirs;
    };
    for (_, val) in folders.iter() {
        let raw_path = match val {
            VdfValue::Section(sec) => sec.get_str("path"),
            VdfValue::String(s) => Some(s.as_str()),
        };
        let Some(p_str) = raw_path else {
            continue;
        };
        let candidate = PathBuf::from(p_str);
        let key = canonical_dir_key(&candidate);
        if candidate.is_dir() && seen.insert(key) {
            dirs.push(candidate);
        }
    }
    dirs
}

fn parse_cloud_hidden_ids(text: &str, out: &mut BTreeSet<u32>) -> Result<()> {
    let entries: Value = serde_json::from_str(text).context("parsing Steam cloudstorage JSON")?;
    let Some(arr) = entries.as_array() else {
        bail!("cloudstorage JSON root is not an array");
    };
    for entry in arr {
        let rec = match entry {
            Value::Array(parts) => parts.iter().find(|p| p.is_object() && p.get("key").is_some()),
            Value::Object(_) if entry.get("key").is_some() => Some(entry),
            _ => None,
        };
        let Some(rec) = rec.and_then(Value::as_object) else {
            continue;
        };
        if rec.get("key").and_then(Value::as_str) != Some("user-collections.hidden") {
            continue;
        }
        if rec.get("is_deleted").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(value_str) = rec.get("value").and_then(Value::as_str).filter(|s| !s.is_empty())
        else {
            continue;
        };
        let coll: Value =
            serde_json::from_str(value_str).context("parsing user-collections.hidden JSON")?;
        if let Some(added) = coll.get("added").and_then(Value::as_array) {
            for item in added {
                if let Some(id) = item.as_u64().filter(|&n| is_valid_app_id(n)) {
                    out.insert(id as u32);
                }
            }
        }
    }
    Ok(())
}

fn collect_hidden_from_apps_section(apps: &VdfSection, out: &mut BTreeSet<u32>) {
    for (app_key, app_val) in apps.iter() {
        let Ok(app_id) = app_key.parse::<u64>() else {
            continue;
        };
        if !is_valid_app_id(app_id) {
            continue;
        }
        let VdfValue::Section(sec) = app_val else {
            continue;
        };
        let flag_hidden = sec.get_str("hidden") == Some("1");
        let tag_hidden = sec.get_section("tags").is_some_and(|tags| {
            tags.iter().any(|(_, v)| match v {
                VdfValue::String(s) => s.eq_ignore_ascii_case("hidden"),
                VdfValue::Section(_) => false,
            })
        });
        if flag_hidden || tag_hidden {
            out.insert(app_id as u32);
        }
    }
}

fn parse_vdf_hidden_ids(text: &str, out: &mut BTreeSet<u32>) -> Result<()> {
    let root = parse_vdf(text)?;
    let paths: &[&[&str]] = &[
        &["UserRoamingConfigStore", "Software", "Valve", "Steam", "apps"],
        &["UserLocalConfigStore", "Software", "Valve", "Steam", "apps"],
    ];
    for path in paths {
        if let Some(apps) = root.get_section_path(path) {
            collect_hidden_from_apps_section(apps, out);
        }
    }
    Ok(())
}

fn read_hidden_ids(steam_root: &Path) -> HiddenIdsResult {
    let mut ids = BTreeSet::new();
    let mut readable = 0usize;
    let mut failed = false;

    let userdata = steam_root.join("userdata");
    let Ok(dir_entries) = fs::read_dir(&userdata) else {
        return HiddenIdsResult { ok: false, ids };
    };

    let mut accounts = Vec::new();
    for entry in dir_entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.is_empty() && name != "0" && name.bytes().all(|b| b.is_ascii_digit()) {
            accounts.push(path);
        }
    }
    accounts.sort();

    for acct in accounts {
        let cloud = acct.join("config/cloudstorage/cloud-storage-namespace-1.json");
        if cloud.exists() {
            match fs::read_to_string(&cloud)
                .with_context(|| format!("reading {}", cloud.display()))
                .and_then(|s| parse_cloud_hidden_ids(&s, &mut ids))
            {
                Ok(()) => readable += 1,
                Err(err) => {
                    warn!("failed reading Steam cloud hidden list: {err}");
                    failed = true;
                }
            }
        }

        for rel in ["7/remote/sharedconfig.vdf", "config/localconfig.vdf"] {
            let vdf_path = acct.join(rel);
            if vdf_path.exists() {
                match fs::read_to_string(&vdf_path)
                    .with_context(|| format!("reading {}", vdf_path.display()))
                    .and_then(|s| parse_vdf_hidden_ids(&s, &mut ids))
                {
                    Ok(()) => readable += 1,
                    Err(err) => {
                        warn!("failed reading Steam VDF hidden list: {err}");
                        failed = true;
                    }
                }
            }
        }
    }

    HiddenIdsResult {
        ok: !failed && readable > 0,
        ids,
    }
}

fn dir_contains_vr_runtime(dir: &Path, depth: usize) -> bool {
    if depth > MAX_VR_SCAN_DEPTH {
        return false;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if file_type.is_file() {
            if VR_RUNTIME_FILES
                .iter()
                .any(|cand| cand.eq_ignore_ascii_case(&name))
            {
                return true;
            }
        } else if file_type.is_dir() && dir_contains_vr_runtime(&entry.path(), depth + 1) {
            return true;
        }
    }
    false
}

fn read_steam_vr_ids(steam_root: &Path, install_dirs: &BTreeMap<u32, PathBuf>) -> BTreeSet<u32> {
    let mut ids = BTreeSet::new();
    let manifest_path = steam_root.join("config/steamapps.vrmanifest");
    if let Ok(text) = fs::read_to_string(&manifest_path) {
        match serde_json::from_str::<Value>(&text) {
            Ok(doc) => {
                if let Some(apps) = doc.get("applications").and_then(Value::as_array) {
                    for app in apps {
                        let Some(key) = app.get("app_key").and_then(Value::as_str) else {
                            continue;
                        };
                        if let Some(raw_id) = key.strip_prefix("steam.app.") {
                            if raw_id.bytes().all(|b| b.is_ascii_digit()) {
                                if let Ok(n) = raw_id.parse::<u64>() {
                                    if is_valid_app_id(n) {
                                        ids.insert(n as u32);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Err(err) => {
                debug!("could not parse {}: {err}", manifest_path.display());
            }
        }
    }
    if !ids.is_empty() {
        return ids;
    }
    for (&app_id, dir) in install_dirs {
        if dir.is_dir() && dir_contains_vr_runtime(dir, 0) {
            ids.insert(app_id);
        }
    }
    ids
}

fn is_steam_runtime_or_tool(app_id: u32, name: &str) -> bool {
    if app_id == 228980 || app_id == 250820 {
        return true;
    }
    if name.starts_with("Steamworks Common") || name.starts_with("Steam Linux Runtime") {
        return true;
    }
    for prefix in ["Proton", "SteamVR"] {
        if let Some(rest) = name.strip_prefix(prefix) {
            if rest.is_empty() || !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
            {
                return true;
            }
        }
    }
    false
}

fn is_safe_relative_dir(rel: &str) -> bool {
    let p = Path::new(rel);
    !p.as_os_str().is_empty()
        && p.components()
            .all(|c| matches!(c, Component::Normal(_)))
}

fn sanitize_programs(programs: &[LocalProgram]) -> Vec<GameEntry> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for p in programs {
        if !is_program_id(p.app_id) || !seen.insert(p.app_id) {
            continue;
        }
        let name = clamp_game_name(&p.name);
        out.push(GameEntry {
            app_id: p.app_id,
            name: if name.is_empty() {
                format!("App {}", p.app_id)
            } else {
                name
            },
        });
    }
    out
}

/// Scans a SteamOS/Steam library root for installed VR-capable apps that are not hidden.
///
/// Privacy invariant (fail-closed): if the user's hidden-app list cannot be located or parsed
/// reliably across all Steam accounts, returns 0 Steam games with `hidden_unknown = true`.
pub fn scan_steam_library(config: &SteamScanConfig) -> SteamScanResult {
    let programs = sanitize_programs(&config.programs);
    if !config.steam_root.is_dir() {
        return SteamScanResult {
            steam_found: false,
            games: Vec::new(),
            hidden_unknown: false,
            hidden_count: 0,
            programs,
        };
    }

    let hidden = read_hidden_ids(&config.steam_root);
    if !hidden.ok {
        warn!(
            "game shelf: could not verify Steam hidden-games list under {}; sharing 0 Steam games (fail-closed)",
            config.steam_root.display()
        );
        return SteamScanResult {
            steam_found: true,
            games: Vec::new(),
            hidden_unknown: true,
            hidden_count: 0,
            programs,
        };
    }

    let mut by_id: BTreeMap<u32, String> = BTreeMap::new();
    let mut install_dirs: BTreeMap<u32, PathBuf> = BTreeMap::new();

    for lib_dir in steam_library_dirs(&config.steam_root) {
        let apps_dir = lib_dir.join("steamapps");
        let Ok(entries) = fs::read_dir(&apps_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let file_name = file_name.to_string_lossy();
            if !(file_name.starts_with("appmanifest_") && file_name.ends_with(".acf")) {
                continue;
            }
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Ok(text) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(vdf) = parse_vdf(&text) else {
                debug!("skipping unparseable manifest {}", path.display());
                continue;
            };
            let Some(app_state) = vdf.get_section("AppState") else {
                continue;
            };
            let Some(app_id) = app_state
                .get_str("appid")
                .and_then(|s| s.parse::<u64>().ok())
                .filter(|&n| is_valid_app_id(n))
                .map(|n| n as u32)
            else {
                continue;
            };
            let Some(name) = app_state
                .get_str("name")
                .map(clamp_game_name)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if let Some(flags_str) = app_state.get_str("StateFlags") {
                if let Ok(flags) = flags_str.parse::<u64>() {
                    if (flags & 4) == 0 {
                        continue;
                    }
                }
            }
            if is_steam_runtime_or_tool(app_id, &name) {
                continue;
            }
            by_id.insert(app_id, name);
            if let Some(rel_dir) = app_state.get_str("installdir") {
                if is_safe_relative_dir(rel_dir) {
                    install_dirs.insert(app_id, apps_dir.join("common").join(rel_dir));
                }
            }
        }
    }

    let vr_ids = read_steam_vr_ids(&config.steam_root, &install_dirs);
    let mut hidden_count = 0usize;
    let mut games = Vec::new();
    for (app_id, name) in by_id {
        if !vr_ids.contains(&app_id) {
            continue;
        }
        if hidden.ids.contains(&app_id) {
            hidden_count += 1;
            continue;
        }
        games.push(GameEntry { app_id, name });
    }
    games.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.app_id.cmp(&b.app_id))
    });
    games.truncate(MAX_LIBRARY_GAMES);

    SteamScanResult {
        steam_found: true,
        games,
        hidden_unknown: false,
        hidden_count,
        programs,
    }
}

// --- Cover art loader & JPEG encoder ---

fn find_named_file_recursive(dir: &Path, target: &str, depth: usize) -> Option<PathBuf> {
    if depth > 4 {
        return None;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return None;
    };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in &entries {
        if let Ok(ft) = entry.file_type() {
            if ft.is_file() && entry.file_name().to_string_lossy() == target {
                return Some(entry.path());
            }
        }
    }
    for entry in &entries {
        if let Ok(ft) = entry.file_type() {
            if ft.is_dir() && !ft.is_symlink() {
                if let Some(found) = find_named_file_recursive(&entry.path(), target, depth + 1) {
                    return Some(found);
                }
            }
        }
    }
    None
}

/// Finds a cached Steam cover image for `app_id`, preferring portrait capsules.
pub fn find_cover_art(steam_root: &Path, app_id: u32) -> Option<PathBuf> {
    let cache = steam_root.join("appcache/librarycache");
    let app_dir = cache.join(app_id.to_string());
    if app_dir.is_dir() {
        for name in COVER_FILENAMES {
            if let Some(hit) = find_named_file_recursive(&app_dir, name, 0) {
                return Some(hit);
            }
        }
    }
    for name in COVER_FILENAMES {
        let flat = cache.join(format!("{app_id}_{name}"));
        if flat.is_file() {
            return Some(flat);
        }
    }
    None
}

fn encode_jpeg_b64(img: &DynamicImage, quality: u8) -> Result<String> {
    let rgb = img.to_rgb8();
    let mut out = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut out, quality);
    encoder
        .encode_image(&rgb)
        .context("encoding cover thumbnail as JPEG")?;
    Ok(BASE64_STANDARD.encode(&out))
}

/// Resizes and JPEG-encodes a cover image so the resulting base64 string fits within
/// `max_b64_len` (no `data:` prefix). Returns `None` if it cannot fit.
pub fn encode_cover_thumbnail(img: &DynamicImage, max_b64_len: usize) -> Option<String> {
    let w = img.width();
    let h = img.height();
    if w == 0 || h == 0 || max_b64_len == 0 {
        return None;
    }
    let max_dim = w.max(h) as f64;
    let min_dim = w.min(h) as f64;
    let base_scale = 1.0_f64
        .min(LABEL_H as f64 / max_dim)
        .min(LABEL_W as f64 / min_dim);
    let mut target_w = ((w as f64 * base_scale).round() as u32).max(1);
    let mut target_h = ((h as f64 * base_scale).round() as u32).max(1);

    let first_resized = img.resize_exact(target_w, target_h, FilterType::Lanczos3);
    for quality in COVER_QUALITIES {
        if let Ok(b64) = encode_jpeg_b64(&first_resized, quality) {
            if !b64.is_empty() && b64.len() <= max_b64_len {
                return Some(b64);
            }
        }
    }

    // Fallback for extremely noisy covers or tight limits: step down dimensions at low quality.
    for _ in 0..8 {
        if target_w <= 16 && target_h <= 16 {
            break;
        }
        target_w = ((target_w as f64 * 0.75).round() as u32).max(1);
        target_h = ((target_h as f64 * 0.75).round() as u32).max(1);
        let resized = img.resize_exact(target_w, target_h, FilterType::Triangle);
        if let Ok(b64) = encode_jpeg_b64(&resized, 25) {
            if !b64.is_empty() && b64.len() <= max_b64_len {
                return Some(b64);
            }
        }
    }
    None
}

/// Decodes raw image bytes and encodes a thumbnail fitting within `max_b64_len`.
pub fn encode_cover_bytes_b64(bytes: &[u8], max_b64_len: usize) -> Result<Option<String>> {
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .context("guessing cover art image format")?;
    let img = reader.decode().context("decoding cover art image")?;
    Ok(encode_cover_thumbnail(&img, max_b64_len))
}

/// Loads a game's cover from Steam's local `appcache/librarycache` and encodes it to fit within
/// `vr_lobby_proto::GAME_ART_MAX_B64_LENGTH`.
pub fn load_cover_art_b64(steam_root: &Path, app_id: u32) -> Result<Option<String>> {
    let Some(path) = find_cover_art(steam_root, app_id) else {
        return Ok(None);
    };
    let meta = fs::metadata(&path)
        .with_context(|| format!("reading cover metadata {}", path.display()))?;
    if meta.len() > MAX_ART_FILE_BYTES {
        warn!(
            "skipping oversized cover art {} ({} bytes)",
            path.display(),
            meta.len()
        );
        return Ok(None);
    }
    let bytes =
        fs::read(&path).with_context(|| format!("reading cover art {}", path.display()))?;
    encode_cover_bytes_b64(&bytes, GAME_ART_MAX_B64_LENGTH)
}

// --- Launch command builder ---

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaunchCommand {
    pub program: String,
    pub args: Vec<String>,
}

impl LaunchCommand {
    pub fn to_std_command(&self) -> Command {
        let mut cmd = Command::new(&self.program);
        cmd.args(&self.args);
        cmd
    }
}

/// Builds a safe launch command for a previously approved/installed game or local program.
/// Never spawns a process on its own.
pub fn build_launch_command(
    app_id: u32,
    allowed_steam_ids: &BTreeSet<u32>,
    programs: &[LocalProgram],
) -> Result<LaunchCommand> {
    if !is_valid_app_id(app_id as u64) {
        bail!("invalid app_id {app_id}");
    }
    if is_program_id(app_id) {
        let Some(prog) = programs.iter().find(|p| p.app_id == app_id) else {
            bail!("refusing to launch unknown program {app_id}");
        };
        return Ok(LaunchCommand {
            program: prog.path.to_string_lossy().into_owned(),
            args: Vec::new(),
        });
    }
    if !allowed_steam_ids.contains(&app_id) {
        bail!("refusing to launch Steam app {app_id} (not in scanned visible VR library)");
    }
    Ok(LaunchCommand {
        program: "steam".to_string(),
        args: vec!["-applaunch".to_string(), app_id.to_string()],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageFormat, Rgb, RgbImage};
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = env::temp_dir().join(format!(
                "vr-lobby-games-test-{label}-{}-{id}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write_file(path: &Path, contents: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, contents).unwrap();
    }

    fn to_hex(bytes: &[u8]) -> String {
        let mut s = String::with_capacity(bytes.len() * 2);
        for b in bytes {
            s.push_str(&format!("{b:02x}"));
        }
        s
    }

    #[test]
    fn sha256_matches_fips_vectors() {
        assert_eq!(
            to_hex(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            to_hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn derive_program_id_is_deterministic_and_handles_collisions() {
        let id1 = derive_program_id("Beat Saber Mod", &[]);
        let id2 = derive_program_id("beat saber mod", &[]);
        assert_eq!(id1, id2);
        assert!(is_program_id(id1));
        let id3 = derive_program_id("beat saber mod", &[id1]);
        assert_ne!(id3, id1);
        assert!(is_program_id(id3));
        assert_eq!(normalize_program_name("My App - Shortcut "), "My App");
    }

    #[test]
    fn vdf_parser_handles_nesting_escapes_comments_and_errors() {
        let sample = "\u{feff}// leading comment\n\
            \"LibraryFolders\"\n\
            {\n\
              // inner comment\n\
              \"0\"\n\
              {\n\
                \"path\"\t\"/home/deck/.local/share/Steam\"\n\
                \"label\" \"Deck \\\"Main\\\" \\\\ SD\"\n\
              }\n\
              unquoted_key \"val\" [$LINUX]\n\
            }\n";
        let root = parse_vdf(sample).unwrap();
        let path = root
            .get_section_path(&["libraryfolders", "0"])
            .unwrap()
            .get_str("PATH");
        assert_eq!(path, Some("/home/deck/.local/share/Steam"));
        assert_eq!(
            root.get_section_path(&["LIBRARYFOLDERS", "0"])
                .unwrap()
                .get_str("label"),
            Some("Deck \"Main\" \\ SD")
        );
        assert_eq!(
            root.get_section("libraryfolders")
                .unwrap()
                .get_str("unquoted_key"),
            Some("val")
        );

        assert!(parse_vdf("\"a\" { \"b\" \"c\"").is_err());
        assert!(parse_vdf("\"a\" \"b\" }").is_err());
        assert!(parse_vdf("\"unterminated").is_err());
        assert!(parse_vdf("\"dangling\"").is_err());
        assert!(parse_vdf("{ \"a\" \"b\" }").is_err());
    }

    fn write_manifest(lib_root: &Path, app_id: u32, name: &str, state_flags: u32, installdir: &str) {
        let path = lib_root.join(format!("steamapps/appmanifest_{app_id}.acf"));
        let body = format!(
            "\"AppState\" {{\n  \"appid\" \"{app_id}\"\n  \"name\" \"{name}\"\n  \"StateFlags\" \"{state_flags}\"\n  \"installdir\" \"{installdir}\"\n}}\n"
        );
        write_file(&path, &body);
    }

    #[test]
    fn scanner_reads_libraries_filters_vr_and_respects_all_hidden_sources() {
        let steam = TempDir::new("scan-root");
        let extra = TempDir::new("scan-extra");
        let steam_root = steam.path();
        let extra_root = extra.path();

        write_file(
            &steam_root.join("steamapps/libraryfolders.vdf"),
            &format!(
                "\"libraryfolders\" {{\n  \"0\" {{ \"path\" \"{}\" }}\n  \"1\" {{ \"path\" \"{}\" }}\n}}\n",
                steam_root.display(),
                extra_root.display()
            ),
        );
        write_manifest(steam_root, 546560, "Half-Life: Alyx", 4, "Half-Life Alyx");
        write_manifest(steam_root, 620980, "Beat Saber", 4, "Beat Saber");
        write_manifest(steam_root, 440, "Team Fortress 2", 4, "TF2"); // non-VR
        write_manifest(steam_root, 250820, "SteamVR", 4, "SteamVR"); // tool
        write_manifest(steam_root, 123456, "Downloading VR", 1024, "DownVR"); // not fully installed
        write_manifest(extra_root, 611660, "Fallout 4 VR", 4, "Fallout4VR");
        write_manifest(extra_root, 999999, "Tagged Hidden VR", 4, "TagHidden");
        write_manifest(extra_root, 888888, "Cloud Hidden VR", 4, "CloudHidden");
        write_manifest(extra_root, 777777, "Proton 9.0", 4, "Proton");

        write_file(
            &steam_root.join("config/steamapps.vrmanifest"),
            r#"{"applications":[
                {"app_key":"steam.app.546560"},
                {"app_key":"steam.app.620980"},
                {"app_key":"steam.app.611660"},
                {"app_key":"steam.app.999999"},
                {"app_key":"steam.app.888888"},
                {"app_key":"steam.app.123456"},
                {"app_key":"steam.app.777777"},
                {"app_key":"steam.app.250820"}
            ]}"#,
        );

        // sharedconfig.vdf hides 620980 via Hidden="1" and 999999 via tags {"0" "hidden"}
        write_file(
            &steam_root.join("userdata/12345/7/remote/sharedconfig.vdf"),
            r#""UserRoamingConfigStore" {
                "Software" { "Valve" { "Steam" { "apps" {
                    "620980" { "Hidden" "1" }
                    "999999" { "tags" { "0" "hidden" } }
                } } } }
            }"#,
        );
        // localconfig.vdf hides 611660
        write_file(
            &steam_root.join("userdata/12345/config/localconfig.vdf"),
            r#""UserLocalConfigStore" {
                "Software" { "Valve" { "Steam" { "apps" {
                    "611660" { "hidden" "1" }
                } } } }
            }"#,
        );
        // cloudstorage hides 888888
        write_file(
            &steam_root.join("userdata/12345/config/cloudstorage/cloud-storage-namespace-1.json"),
            r#"[["user-collections.hidden",{"key":"user-collections.hidden","value":"{\"added\":[888888]}"}]]"#,
        );

        let mut programs = Vec::new();
        let prog_id = add_local_program(
            &mut programs,
            Some("Local Sim - Shortcut"),
            PathBuf::from("/opt/sim/run.sh"),
        )
        .unwrap();

        let res = scan_steam_library(&SteamScanConfig {
            steam_root: steam_root.to_path_buf(),
            programs,
        });
        assert!(res.steam_found);
        assert!(!res.hidden_unknown);
        assert_eq!(res.hidden_count, 4);
        assert_eq!(
            res.games,
            vec![GameEntry {
                app_id: 546560,
                name: "Half-Life: Alyx".to_string(),
            }]
        );
        assert_eq!(
            res.programs,
            vec![GameEntry {
                app_id: prog_id,
                name: "Local Sim".to_string(),
            }]
        );
        assert_eq!(res.all_entries().len(), 2);
    }

    #[test]
    fn scanner_falls_back_to_vr_runtime_library_detection() {
        let steam = TempDir::new("vr-fallback");
        let root = steam.path();
        write_manifest(root, 546560, "Half-Life: Alyx", 4, "Alyx");
        write_manifest(root, 100, "Flat Game", 4, "Flat");
        write_file(
            &root.join("steamapps/common/Alyx/bin/linux64/libopenvr_api.so"),
            "",
        );
        write_file(&root.join("steamapps/common/Flat/game"), "");
        write_file(
            &root.join("userdata/42/7/remote/sharedconfig.vdf"),
            r#""UserRoamingConfigStore" { "Software" { "Valve" { "Steam" { "apps" {} } } } }"#,
        );
        let res = scan_steam_library(&SteamScanConfig {
            steam_root: root.to_path_buf(),
            programs: Vec::new(),
        });
        assert!(!res.hidden_unknown);
        assert_eq!(res.games.len(), 1);
        assert_eq!(res.games[0].app_id, 546560);
    }

    #[test]
    fn scanner_fails_closed_when_hidden_list_missing_or_corrupt() {
        let missing_steam = TempDir::new("missing-steam");
        let _ = fs::remove_dir_all(missing_steam.path());
        let absent = scan_steam_library(&SteamScanConfig {
            steam_root: missing_steam.path().to_path_buf(),
            programs: Vec::new(),
        });
        assert!(!absent.steam_found);
        assert!(absent.games.is_empty());

        // Case 1: no userdata directory
        let no_ud = TempDir::new("failclosed-no-ud");
        write_manifest(no_ud.path(), 546560, "Half-Life: Alyx", 4, "Alyx");
        write_file(
            &no_ud.path().join("config/steamapps.vrmanifest"),
            r#"{"applications":[{"app_key":"steam.app.546560"}]}"#,
        );
        let r1 = scan_steam_library(&SteamScanConfig {
            steam_root: no_ud.path().to_path_buf(),
            programs: Vec::new(),
        });
        assert!(r1.steam_found);
        assert!(r1.hidden_unknown);
        assert!(r1.games.is_empty());

        // Case 2: corrupt sharedconfig.vdf
        write_file(
            &no_ud.path().join("userdata/99/7/remote/sharedconfig.vdf"),
            "\"UserRoamingConfigStore\" { broken",
        );
        let r2 = scan_steam_library(&SteamScanConfig {
            steam_root: no_ud.path().to_path_buf(),
            programs: Vec::new(),
        });
        assert!(r2.hidden_unknown);
        assert!(r2.games.is_empty());

        // Case 3: valid sharedconfig.vdf but corrupt localconfig.vdf -> still fails closed
        write_file(
            &no_ud.path().join("userdata/99/7/remote/sharedconfig.vdf"),
            r#""UserRoamingConfigStore" { "Software" { "Valve" { "Steam" { "apps" {} } } } }"#,
        );
        write_file(
            &no_ud.path().join("userdata/99/config/localconfig.vdf"),
            r#""UserLocalConfigStore" { "unterminated"#,
        );
        let r3 = scan_steam_library(&SteamScanConfig {
            steam_root: no_ud.path().to_path_buf(),
            programs: Vec::new(),
        });
        assert!(r3.hidden_unknown);
        assert!(r3.games.is_empty());

        // Case 4: valid VDFs but corrupt cloudstorage JSON -> still fails closed
        let _ = fs::remove_file(no_ud.path().join("userdata/99/config/localconfig.vdf"));
        write_file(
            &no_ud.path()
                .join("userdata/99/config/cloudstorage/cloud-storage-namespace-1.json"),
            "{not an array",
        );
        let r4 = scan_steam_library(&SteamScanConfig {
            steam_root: no_ud.path().to_path_buf(),
            programs: Vec::new(),
        });
        assert!(r4.hidden_unknown);
        assert!(r4.games.is_empty());
    }

    #[test]
    fn choices_persistence_roundtrips_and_fails_closed() {
        let dir = TempDir::new("choices");
        let path = dir.path().join("nested/game-shelf-choices.json");
        assert!(load_choices(&path).is_empty());

        let mut choices = ShelfChoices::new();
        choices.insert(546560, true);
        choices.insert(620, false);
        save_choices(&path, &choices).unwrap();
        assert_eq!(load_choices(&path), choices);

        fs::write(&path, "corrupt!").unwrap();
        assert!(load_choices(&path).is_empty());
    }

    #[test]
    fn cover_art_lookup_and_jpeg_base64_size_cap() {
        let steam = TempDir::new("art");
        let root = steam.path();

        // Build a large high-entropy 600x900 RGB image to stress JPEG compression limits.
        let mut img = RgbImage::new(600, 900);
        let mut state: u32 = 0x1234_5678;
        for px in img.pixels_mut() {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            let r = (state >> 24) as u8;
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            let g = (state >> 24) as u8;
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            let b = (state >> 24) as u8;
            *px = Rgb([r, g, b]);
        }

        let flat_header = root.join("appcache/librarycache/546560_header.jpg");
        fs::create_dir_all(flat_header.parent().unwrap()).unwrap();
        DynamicImage::ImageRgb8(img.clone())
            .save_with_format(&flat_header, ImageFormat::Jpeg)
            .unwrap();
        assert_eq!(find_cover_art(root, 546560), Some(flat_header));

        let nested_portrait = root.join("appcache/librarycache/546560/abc123/library_600x900.jpg");
        fs::create_dir_all(nested_portrait.parent().unwrap()).unwrap();
        DynamicImage::ImageRgb8(img)
            .save_with_format(&nested_portrait, ImageFormat::Jpeg)
            .unwrap();
        assert_eq!(find_cover_art(root, 546560), Some(nested_portrait.clone()));

        let b64 = load_cover_art_b64(root, 546560).unwrap().unwrap();
        assert!(!b64.is_empty());
        assert!(b64.len() <= GAME_ART_MAX_B64_LENGTH);
        let decoded_bytes = BASE64_STANDARD.decode(&b64).unwrap();
        let decoded_img = image::load_from_memory_with_format(&decoded_bytes, ImageFormat::Jpeg).unwrap();
        assert!(decoded_img.width() <= LABEL_W);
        assert!(decoded_img.height() <= LABEL_H);

        // Tight cap triggers progressive downscale fallback and still produces a valid JPEG.
        let raw = fs::read(&nested_portrait).unwrap();
        let tiny = encode_cover_bytes_b64(&raw, 2_500).unwrap().unwrap();
        assert!(tiny.len() <= 2_500);
        let tiny_bytes = BASE64_STANDARD.decode(&tiny).unwrap();
        assert!(image::load_from_memory_with_format(&tiny_bytes, ImageFormat::Jpeg).is_ok());
    }

    #[test]
    fn launch_command_builder_validates_allowlist() {
        let mut allowed = BTreeSet::new();
        allowed.insert(546560);
        let mut programs = Vec::new();
        let pid = add_local_program(&mut programs, Some("Tool"), PathBuf::from("/usr/bin/tool")).unwrap();

        let steam_cmd = build_launch_command(546560, &allowed, &programs).unwrap();
        assert_eq!(steam_cmd.program, "steam");
        assert_eq!(steam_cmd.args, vec!["-applaunch", "546560"]);
        let std_cmd = steam_cmd.to_std_command();
        assert_eq!(std_cmd.get_program(), "steam");

        let prog_cmd = build_launch_command(pid, &allowed, &programs).unwrap();
        assert_eq!(prog_cmd.program, "/usr/bin/tool");
        assert!(prog_cmd.args.is_empty());

        assert!(build_launch_command(620, &allowed, &programs).is_err());
        assert!(build_launch_command(FIRST_PROGRAM_ID + 1, &allowed, &programs).is_err());
        assert!(build_launch_command(0, &allowed, &programs).is_err());
    }
}
