//! Layout profiles: named copies of the layout, one file each in `profiles/` next to config.json. Placement and app
//! settings are not part of them. Files are read at start and written on a button press.

use comm_core::atomic;
use comm_core::layout::{matching_preset, Layout};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

pub const MAX_PROFILES: u32 = 8;
/// A longer name is cut, on a character boundary.
pub const MAX_NAME_BYTES: usize = 31;
const PREFIX: &str = "profile-";

#[derive(Clone, Debug)]
pub struct Profile {
    /// `profile-3`: the file name, the same through renames.
    pub id: String,
    pub name: String,
    /// Its version means nothing: using it gives the live layout a new one.
    pub layout: Layout,
}

/// Trimmed, control characters as spaces, cut to [`MAX_NAME_BYTES`].
pub fn clean_name(name: &str) -> String {
    let mut out: String = name.trim().chars().map(|c| if c.is_ascii_control() { ' ' } else { c }).collect();
    let mut cut = out.len().min(MAX_NAME_BYTES);
    while !out.is_char_boundary(cut) {
        cut -= 1;
    }
    out.truncate(cut);
    out
}

pub fn to_json(profile: &Profile) -> String {
    let name = Value::from(profile.name.as_str());
    format!("{{\n  \"name\": {name},\n  \"layout\": {}\n}}\n", profile.layout.to_json(2))
}

/// The name (possibly empty) and layout of a profile file.
fn from_json(text: &str, warnings: &mut Vec<String>) -> Result<(String, Layout), String> {
    let root: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let layout = root.get("layout").ok_or("no \"layout\"")?;
    let layout = Layout::from_json(layout, warnings)?;
    let name = root.get("name").and_then(Value::as_str).map(clean_name).unwrap_or_default();
    Ok((name, layout))
}

pub struct ProfileStore {
    dir: PathBuf,
    profiles: Vec<Profile>,
    revision: u64,
}

impl ProfileStore {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir, profiles: Vec::new(), revision: 0 }
    }

    fn path_of(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    /// Reads `profile-1.json` to `profile-8.json`; one that cannot be read is skipped with a warning.
    pub fn load(&mut self, warnings: &mut Vec<String>) {
        self.profiles.clear();
        for n in 1..=MAX_PROFILES {
            let id = format!("{PREFIX}{n}");
            let path = self.path_of(&id);
            let Ok(text) = fs::read_to_string(&path) else { continue };
            let mut notes = Vec::new();
            match from_json(&text, &mut notes) {
                Ok((name, layout)) => {
                    let name = if name.is_empty() { format!("Profile {n}") } else { name };
                    self.profiles.push(Profile { id, name, layout });
                }
                Err(error) => notes.push(format!("{error} (skipped)")),
            }
            warnings.extend(notes.into_iter().map(|note| format!("{}: {note}", path.display())));
        }
        self.revision += 1;
    }

    pub fn profiles(&self) -> &[Profile] {
        &self.profiles
    }

    pub fn find(&self, id: &str) -> Option<&Profile> {
        self.profiles.iter().find(|p| p.id == id)
    }

    pub fn can_create(&self) -> bool {
        self.profiles.len() < MAX_PROFILES as usize
    }

    /// Bumps on every change, so the page is drawn again.
    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// Whether using another layout would lose the live one: it differs from the active profile, or without one it is
    /// neither saved in a profile nor built in.
    pub fn unsaved(&self, live: &Layout, active_id: &str) -> bool {
        if let Some(active) = self.find(active_id) {
            return !live.same_widgets(&active.layout);
        }
        matching_preset(live).is_none() && !self.profiles.iter().any(|p| live.same_widgets(&p.layout))
    }

    /// The built-in layout the live one is (its key), if no profile is active.
    pub fn built_in(&self, live: &Layout, active_id: &str) -> Option<&'static str> {
        if self.find(active_id).is_some() {
            return None;
        }
        matching_preset(live).map(|p| p.key)
    }

    fn write(&self, profile: &Profile) -> Result<(), String> {
        atomic::write_file(&self.path_of(&profile.id), to_json(profile).as_bytes()).map_err(|e| e.to_string())
    }

    /// Saves the layout as `Profile N`, N the lowest free number, and returns its id.
    pub fn create(&mut self, layout: &Layout) -> Result<String, String> {
        let free = (1..=MAX_PROFILES).find(|n| self.find(&format!("{PREFIX}{n}")).is_none());
        let Some(n) = free else { return Err(format!("all {MAX_PROFILES} profiles are used")) };
        let profile = Profile { id: format!("{PREFIX}{n}"), name: format!("Profile {n}"), layout: layout.clone() };
        self.write(&profile)?;
        let id = profile.id.clone();
        // Ids are one digit, so their text order is their number order.
        let at = self.profiles.partition_point(|p| p.id < id);
        self.profiles.insert(at, profile);
        self.revision += 1;
        Ok(id)
    }

    fn change(&mut self, id: &str, change: impl FnOnce(&mut Profile)) -> Result<(), String> {
        let at = self.profiles.iter().position(|p| p.id == id).ok_or_else(|| format!("no profile {id}"))?;
        let mut next = self.profiles[at].clone();
        change(&mut next);
        self.write(&next)?;
        self.profiles[at] = next;
        self.revision += 1;
        Ok(())
    }

    /// Overwrites a profile's layout.
    pub fn save(&mut self, id: &str, layout: &Layout) -> Result<(), String> {
        self.change(id, |p| p.layout = layout.clone())
    }

    /// An empty name changes nothing.
    pub fn rename(&mut self, id: &str, name: &str) -> Result<(), String> {
        let name = clean_name(name);
        match self.find(id) {
            Some(p) if name.is_empty() || p.name == name => Ok(()),
            _ => self.change(id, |p| p.name = name),
        }
    }

    pub fn remove(&mut self, id: &str) -> Result<(), String> {
        let at = self.profiles.iter().position(|p| p.id == id).ok_or_else(|| format!("no profile {id}"))?;
        match fs::remove_file(self.path_of(id)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
        self.profiles.remove(at);
        self.revision += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use comm_core::layout::{default_layout, redux_layout};

    #[test]
    fn create_rename_reload_remove() {
        let dir = std::env::temp_dir().join(format!("comm-panel-profiles-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut store = ProfileStore::new(dir.clone());
        let mut custom = default_layout();
        custom.columns[0].reverse();
        custom.columns.truncate(1);
        assert!(store.unsaved(&custom, ""));
        assert_eq!(store.built_in(&redux_layout(), ""), Some("redux"));
        let first = store.create(&custom).unwrap();
        let second = store.create(&redux_layout()).unwrap();
        assert!(!store.unsaved(&custom, ""));
        assert!(store.unsaved(&custom, &second));
        store.rename(&first, "  Überholspur Überholspur Überholspur ").unwrap();
        assert!(store.find(&first).unwrap().name.len() <= MAX_NAME_BYTES);
        store.remove(&first).unwrap();
        assert_eq!(store.create(&custom).unwrap(), first);
        assert_eq!(store.profiles()[0].id, first);
        fs::write(dir.join("profile-7.json"), "nope").unwrap();
        let mut warnings = Vec::new();
        let mut reread = ProfileStore::new(dir.clone());
        reread.load(&mut warnings);
        assert_eq!(reread.profiles().len(), 2);
        assert_eq!(warnings.len(), 1);
        assert!(store.save("profile-5", &custom).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }
}
