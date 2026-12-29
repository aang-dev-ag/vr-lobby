//! The owner's yes for a persona, kept in `approvals.json` until revoked, or in memory for the
//! session.

use std::path::PathBuf;

use vr_lobby_bridge_proto::persona::Grant;

use crate::config_store::write_atomic;

/// The person key of the owner themself, in a grant.
pub const SELF: &str = "self";
const MAX_GRANTS: usize = 200;
const MAX_FILE: u64 = 256 * 1024;

#[derive(Default)]
pub struct Approvals {
    file: Option<PathBuf>,
    grants: Vec<Grant>,
}

impl Approvals {
    /// Reads what was allowed before. A file that cannot be read allows nothing.
    pub fn open(file: PathBuf) -> Self {
        let grants = std::fs::metadata(&file)
            .ok()
            .filter(|m| m.is_file() && m.len() <= MAX_FILE)
            .and_then(|_| std::fs::read(&file).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            file: Some(file),
            grants,
        }
    }

    pub fn all(&self) -> &[Grant] {
        &self.grants
    }

    pub fn allows(&self, persona_id: &str, digest: &str, peer: &str) -> bool {
        self.grants
            .iter()
            .any(|g| g.persona_id == persona_id && g.digest == digest && g.peer == peer)
    }

    pub fn grant(&mut self, grant: Grant) {
        self.grants.retain(|g| {
            !(g.persona_id == grant.persona_id && g.digest == grant.digest && g.peer == grant.peer)
        });
        self.grants.push(grant);
        let over = self.grants.len().saturating_sub(MAX_GRANTS);
        self.grants.drain(..over);
        self.save();
    }

    pub fn revoke(&mut self, persona_id: &str, digest: &str, peer: &str) {
        self.grants
            .retain(|g| !(g.persona_id == persona_id && g.digest == digest && g.peer == peer));
        self.save();
    }

    pub fn end_session(&mut self) {
        self.grants.retain(|g| !g.session);
    }

    fn save(&self) {
        let Some(file) = &self.file else { return };
        let kept: Vec<&Grant> = self.grants.iter().filter(|g| !g.session).collect();
        let written = serde_json::to_vec_pretty(&kept)
            .map_err(std::io::Error::from)
            .and_then(|text| write_atomic(file, &text));
        if let Err(error) = written {
            tracing::warn!(%error, "the approvals could not be written");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(peer: &str, session: bool) -> Grant {
        Grant {
            persona_id: "p".into(),
            persona_name: "P".into(),
            rev: 1,
            digest: "d".into(),
            peer: peer.into(),
            peer_name: peer.into(),
            session,
        }
    }

    #[test]
    fn kept_until_revoked_and_the_session_ones_are_not_written() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("approvals.json");
        let mut approvals = Approvals::open(file.clone());
        approvals.grant(grant("ann", false));
        approvals.grant(grant("bo", true));
        assert!(approvals.allows("p", "d", "ann") && approvals.allows("p", "d", "bo"));
        assert!(!approvals.allows("p", "other", "ann"));
        let mut again = Approvals::open(file.clone());
        assert!(again.allows("p", "d", "ann") && !again.allows("p", "d", "bo"));
        again.revoke("p", "d", "ann");
        assert!(!Approvals::open(file).allows("p", "d", "ann"));
    }
}
