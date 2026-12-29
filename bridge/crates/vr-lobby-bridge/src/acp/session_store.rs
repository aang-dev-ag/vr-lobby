//! Remembers the hosted agent's session, so that the same conversation goes on after a restart.
//! One small JSON file at the top of the workspace, written by the bridge only; there are no words
//! of anybody in it.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::config_store::write_atomic;

const MAX_ID_CHARS: usize = 512;
const MAX_FILE_BYTES: u64 = 4096;
const MAX_OPEN_FILE_BYTES: u64 = 16 * 1024;

/// Where a host finds the session to go on with, and writes down the one it opened.
/// Called while the host holds its own lock: an implementation takes no lock that is held
/// around calls into a host.
pub trait SessionMemory: Send + Sync {
    fn load(&self) -> Option<String>;
    fn save(&self, session_id: Option<&str>);
}

impl SessionMemory for SessionStore {
    fn load(&self) -> Option<String> {
        SessionStore::load(self)
    }

    fn save(&self, session_id: Option<&str>) {
        SessionStore::save(self, session_id);
    }
}

#[derive(Debug, Clone)]
pub struct SessionStore {
    file: PathBuf,
    /// The conversations that are open, beside the one to go on with.
    open_file: PathBuf,
    agent: String,
}

impl SessionStore {
    /// `command` is the launch command or endpoint of the provider: another agent's session is not
    /// this one's. Only a hash of it is written.
    pub fn new(dir: &Path, command: &str, provider_id: Option<&str>) -> Self {
        let name = match provider_id {
            Some(id) => format!(".session.{id}.json"),
            None => ".session.json".into(),
        };
        let digest = Sha256::digest(format!("{command}\n{}", dir.display()).as_bytes());
        Self {
            open_file: dir.join(name.replacen(".session", ".open", 1)),
            file: dir.join(name),
            agent: digest.iter().map(|b| format!("{b:02x}")).collect(),
        }
    }

    /// `None` when there is none yet, or it is not usable: a fresh session it is then.
    pub fn load(&self) -> Option<String> {
        let info = std::fs::symlink_metadata(&self.file).ok()?;
        if !info.is_file() || info.len() > MAX_FILE_BYTES {
            return None;
        }
        let kept: Value = serde_json::from_slice(&std::fs::read(&self.file).ok()?).ok()?;
        if kept["version"] != 1 || kept["agent"] != self.agent.as_str() {
            return None;
        }
        kept["session_id"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= MAX_ID_CHARS)
            .map(str::to_owned)
    }

    /// The sessions that were open, each with the folder it worked in. The agent can write here
    /// too, so the caller checks the folder.
    pub fn load_open(&self) -> Vec<(String, PathBuf)> {
        let usable = std::fs::symlink_metadata(&self.open_file)
            .is_ok_and(|info| info.is_file() && info.len() <= MAX_OPEN_FILE_BYTES);
        let kept: Option<Value> = usable
            .then(|| std::fs::read(&self.open_file).ok())
            .flatten()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok());
        let Some(kept) = kept.filter(|k| k["version"] == 1 && k["agent"] == self.agent.as_str())
        else {
            return Vec::new();
        };
        kept["open"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| {
                let id = row["session_id"].as_str()?;
                let dir = row["dir"].as_str()?;
                (!id.is_empty() && id.len() <= MAX_ID_CHARS)
                    .then(|| (id.to_owned(), PathBuf::from(dir)))
            })
            .collect()
    }

    pub fn save_open(&self, open: &[(String, PathBuf)]) {
        if self.load_open() == open {
            return;
        }
        let rows: Vec<Value> = open
            .iter()
            .filter_map(|(id, dir)| Some(json!({ "session_id": id, "dir": dir.to_str()? })))
            .collect();
        let kept = json!({ "version": 1, "agent": self.agent, "open": rows });
        if let Err(error) = write_atomic(&self.open_file, format!("{kept}\n").as_bytes()) {
            tracing::warn!(%error, "the open conversations could not be remembered");
        }
    }

    pub fn save(&self, session_id: Option<&str>) {
        let written = match session_id.filter(|id| id.len() <= MAX_ID_CHARS) {
            None => match std::fs::remove_file(&self.file) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            },
            Some(id) => {
                let kept = json!({ "version": 1, "agent": self.agent, "session_id": id });
                write_atomic(&self.file, format!("{kept}\n").as_bytes())
            }
        };
        if let Err(error) = written {
            tracing::warn!(%error, "the agent's session could not be remembered");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_is_of_one_agent_in_one_folder() {
        let dir = tempfile::tempdir().unwrap();
        let store = SessionStore::new(dir.path(), "claude", Some("p"));
        assert_eq!(store.load(), None);
        store.save(Some("s-1"));
        assert_eq!(store.load().as_deref(), Some("s-1"));
        assert_eq!(
            SessionStore::new(dir.path(), "codex", Some("p")).load(),
            None
        );
        assert_eq!(
            SessionStore::new(dir.path(), "claude", Some("q")).load(),
            None
        );
        store.save(None);
        store.save(None);
        assert_eq!(store.load(), None);
    }
}
