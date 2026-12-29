//! Recent pictures of a conversation or agent, held in memory so an agent can retrieve a local
//! capability-tokenized download URL or raw bytes for uploading or sharing elsewhere.

use std::collections::VecDeque;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU16, Ordering};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};

use crate::hub::now_ms;
use crate::secrets::Secret;
use crate::security::{new_token, token_matches};

/// Loopback HTTP route prefix mounted on the node's tools router.
pub const PICTURES_PATH: &str = "/v2/pictures";

const MAX_PICTURES: usize = 16;
const MAX_TOTAL_BYTES: usize = 16 * 1024 * 1024;
const MAX_SINGLE_BYTES: usize = 4 * 1024 * 1024;
const PICTURE_TTL: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PictureOwner {
    /// A hosted agent's conversation, by its `key`.
    Convo(String),
    /// A pulling MCP agent, by its room id.
    Agent(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PictureSource {
    Player,
    Room,
    Panel,
}

impl PictureSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Player => "player",
            Self::Room => "room",
            Self::Panel => "panel",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PictureSummary {
    pub id: String,
    pub source: PictureSource,
    pub mime: String,
    pub size_bytes: usize,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub taken_at_ms: i64,
    token: String,
}

impl PictureSummary {
    pub fn to_json(&self, host: Option<&str>, bytes: Option<&[u8]>) -> Value {
        let mut out = json!({
            "id": self.id,
            "source": self.source.as_str(),
            "mime": self.mime,
            "size_bytes": self.size_bytes,
            "taken_at_ms": self.taken_at_ms,
        });
        if let Some(width) = self.width {
            out["width"] = json!(width);
        }
        if let Some(height) = self.height {
            out["height"] = json!(height);
        }
        if let Some(host) = host {
            out["url"] = json!(format!(
                "http://{host}{PICTURES_PATH}/{}?t={}",
                self.id, self.token
            ));
        }
        if let Some(bytes) = bytes {
            out["data_b64"] = json!(STANDARD.encode(bytes));
        }
        out
    }
}

struct StoredPicture {
    owner: PictureOwner,
    summary: PictureSummary,
    secret: Secret,
    bytes: Vec<u8>,
    stored_at: Instant,
}

#[derive(Default)]
struct Inner {
    next_id: u64,
    entries: VecDeque<StoredPicture>,
    total_bytes: usize,
}

impl Inner {
    fn purge_expired(&mut self, now: Instant) {
        let mut kept = VecDeque::with_capacity(self.entries.len());
        let mut total = 0;
        for entry in self.entries.drain(..) {
            if now.saturating_duration_since(entry.stored_at) < PICTURE_TTL {
                total += entry.bytes.len();
                kept.push_back(entry);
            }
        }
        self.entries = kept;
        self.total_bytes = total;
    }

    fn evict(&mut self) {
        while self.entries.len() > MAX_PICTURES || self.total_bytes > MAX_TOTAL_BYTES {
            let Some(removed) = self.entries.pop_front() else {
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(removed.bytes.len());
        }
    }
}

/// Bounded in-memory ring of recent pictures, scoped per agent or hosted conversation.
#[derive(Default)]
pub struct PictureStore {
    local_port: AtomicU16,
    inner: Mutex<Inner>,
}

impl PictureStore {
    pub fn set_local_port(&self, port: u16) {
        self.local_port.store(port, Ordering::Relaxed);
    }

    pub fn local_host(&self) -> Option<String> {
        let port = self.local_port.load(Ordering::Relaxed);
        (port != 0).then(|| format!("127.0.0.1:{port}"))
    }

    pub fn store_base64(
        &self,
        owner: PictureOwner,
        source: PictureSource,
        mime: &str,
        data_b64: &str,
        width: Option<u32>,
        height: Option<u32>,
    ) -> Option<PictureSummary> {
        if mime.is_empty() {
            return None;
        }
        let bytes = STANDARD.decode(data_b64).ok()?;
        if bytes.is_empty() || bytes.len() > MAX_SINGLE_BYTES {
            return None;
        }
        let secret = new_token().ok()?;
        let token = secret.expose().to_owned();
        let now = Instant::now();
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.purge_expired(now);
        inner.next_id += 1;
        let summary = PictureSummary {
            id: format!("pic-{}", inner.next_id),
            source,
            mime: mime.to_owned(),
            size_bytes: bytes.len(),
            width,
            height,
            taken_at_ms: now_ms(),
            token,
        };
        inner.total_bytes += bytes.len();
        inner.entries.push_back(StoredPicture {
            owner,
            summary: summary.clone(),
            secret,
            bytes,
            stored_at: now,
        });
        inner.evict();
        Some(summary)
    }

    pub fn list(&self, owner: &PictureOwner) -> Vec<PictureSummary> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.purge_expired(Instant::now());
        inner
            .entries
            .iter()
            .rev()
            .filter(|e| e.owner == *owner)
            .map(|e| e.summary.clone())
            .collect()
    }

    pub fn get(&self, owner: &PictureOwner, id: Option<&str>) -> Option<(PictureSummary, Vec<u8>)> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.purge_expired(Instant::now());
        let entry = match id {
            Some(id) => inner
                .entries
                .iter()
                .find(|e| e.owner == *owner && e.summary.id == id),
            None => inner.entries.iter().rev().find(|e| e.owner == *owner),
        }?;
        Some((entry.summary.clone(), entry.bytes.clone()))
    }

    pub fn fetch(&self, id: &str, token: Option<&str>) -> Option<(String, Vec<u8>)> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.purge_expired(Instant::now());
        let entry = inner
            .entries
            .iter()
            .find(|e| e.summary.id == id && token_matches(token, &e.secret))?;
        Some((entry.summary.mime.clone(), entry.bytes.clone()))
    }

    pub fn drop_owner(&self, owner: &PictureOwner) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut kept = VecDeque::with_capacity(inner.entries.len());
        let mut total = 0;
        for entry in inner.entries.drain(..) {
            if entry.owner != *owner {
                total += entry.bytes.len();
                kept.push_back(entry);
            }
        }
        inner.entries = kept;
        inner.total_bytes = total;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(id: &str) -> PictureOwner {
        PictureOwner::Agent(id.to_owned())
    }

    fn convo(key: &str) -> PictureOwner {
        PictureOwner::Convo(key.to_owned())
    }

    #[test]
    fn stores_lists_newest_first_and_isolates_owners() {
        let store = PictureStore::default();
        assert_eq!(store.local_host(), None);
        store.set_local_port(47810);
        assert_eq!(store.local_host().as_deref(), Some("127.0.0.1:47810"));

        let first = store
            .store_base64(
                agent("a1"),
                PictureSource::Player,
                "image/jpeg",
                "aGVsbG8=",
                None,
                None,
            )
            .unwrap();
        let second = store
            .store_base64(
                agent("a1"),
                PictureSource::Room,
                "image/png",
                "d29ybGQ=",
                Some(640),
                Some(480),
            )
            .unwrap();
        let other = store
            .store_base64(
                convo("c1"),
                PictureSource::Panel,
                "image/jpeg",
                "b3RoZXI=",
                Some(512),
                Some(384),
            )
            .unwrap();

        let listed = store.list(&agent("a1"));
        assert_eq!(
            listed.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec![second.id.as_str(), first.id.as_str()]
        );

        let (latest, bytes) = store.get(&agent("a1"), None).unwrap();
        assert_eq!(latest.id, second.id);
        assert_eq!(bytes, b"world");
        let (picked, bytes) = store.get(&agent("a1"), Some(&first.id)).unwrap();
        assert_eq!(picked.id, first.id);
        assert_eq!(bytes, b"hello");

        assert!(store.get(&agent("a1"), Some(&other.id)).is_none());
        assert!(store.get(&agent("a2"), None).is_none());
        assert_eq!(store.list(&convo("c1")).len(), 1);
    }

    #[test]
    fn fetch_requires_matching_capability_token() {
        let store = PictureStore::default();
        let pic = store
            .store_base64(
                agent("a1"),
                PictureSource::Player,
                "image/jpeg",
                "aGVsbG8=",
                None,
                None,
            )
            .unwrap();

        assert_eq!(
            store.fetch(&pic.id, Some(&pic.token)),
            Some(("image/jpeg".to_owned(), b"hello".to_vec()))
        );
        assert_eq!(store.fetch(&pic.id, Some("wrong")), None);
        assert_eq!(store.fetch(&pic.id, None), None);
        assert_eq!(store.fetch("pic-999", Some(&pic.token)), None);
    }

    #[test]
    fn evicts_by_count_and_total_bytes() {
        let store = PictureStore::default();
        for _ in 0..MAX_PICTURES + 3 {
            assert!(
                store
                    .store_base64(
                        agent("a1"),
                        PictureSource::Room,
                        "image/jpeg",
                        "YQ==",
                        None,
                        None
                    )
                    .is_some()
            );
        }
        let listed = store.list(&agent("a1"));
        assert_eq!(listed.len(), MAX_PICTURES);
        assert_eq!(listed.last().unwrap().id, "pic-4");

        let big = STANDARD.encode(vec![7u8; MAX_SINGLE_BYTES]);
        for _ in 0..5 {
            assert!(
                store
                    .store_base64(
                        agent("a2"),
                        PictureSource::Room,
                        "image/jpeg",
                        &big,
                        None,
                        None
                    )
                    .is_some()
            );
        }
        let inner = store.inner.lock().unwrap();
        assert!(inner.total_bytes <= MAX_TOTAL_BYTES);
        assert_eq!(inner.entries.len(), MAX_TOTAL_BYTES / MAX_SINGLE_BYTES);
    }

    #[test]
    fn drop_owner_removes_only_matching_entries() {
        let store = PictureStore::default();
        store
            .store_base64(
                agent("a1"),
                PictureSource::Player,
                "image/jpeg",
                "aGVsbG8=",
                None,
                None,
            )
            .unwrap();
        store
            .store_base64(
                convo("c1"),
                PictureSource::Panel,
                "image/jpeg",
                "d29ybGQ=",
                None,
                None,
            )
            .unwrap();
        store.drop_owner(&agent("a1"));
        assert!(store.list(&agent("a1")).is_empty());
        assert_eq!(store.list(&convo("c1")).len(), 1);
        assert_eq!(store.inner.lock().unwrap().total_bytes, 5);
    }

    #[test]
    fn rejects_invalid_empty_or_oversized_inputs() {
        let store = PictureStore::default();
        assert!(
            store
                .store_base64(agent("a1"), PictureSource::Player, "", "YQ==", None, None)
                .is_none()
        );
        assert!(
            store
                .store_base64(
                    agent("a1"),
                    PictureSource::Player,
                    "image/jpeg",
                    "",
                    None,
                    None
                )
                .is_none()
        );
        assert!(
            store
                .store_base64(
                    agent("a1"),
                    PictureSource::Player,
                    "image/jpeg",
                    "!!!not-base64!!!",
                    None,
                    None
                )
                .is_none()
        );
        let too_big = STANDARD.encode(vec![1u8; MAX_SINGLE_BYTES + 1]);
        assert!(
            store
                .store_base64(
                    agent("a1"),
                    PictureSource::Player,
                    "image/jpeg",
                    &too_big,
                    None,
                    None
                )
                .is_none()
        );
    }

    #[test]
    fn to_json_includes_optional_fields_only_when_present() {
        let store = PictureStore::default();
        let pic = store
            .store_base64(
                agent("a1"),
                PictureSource::Room,
                "image/jpeg",
                "aGVsbG8=",
                Some(800),
                Some(600),
            )
            .unwrap();
        let bare = pic.to_json(None, None);
        assert_eq!(bare["id"], pic.id);
        assert_eq!(bare["source"], "room");
        assert_eq!(bare["mime"], "image/jpeg");
        assert_eq!(bare["size_bytes"], 5);
        assert_eq!(bare["width"], 800);
        assert_eq!(bare["height"], 600);
        assert!(bare.get("url").is_none());
        assert!(bare.get("data_b64").is_none());

        let full = pic.to_json(Some("127.0.0.1:47810"), Some(b"hello"));
        assert_eq!(
            full["url"],
            format!(
                "http://127.0.0.1:47810{PICTURES_PATH}/{}?t={}",
                pic.id, pic.token
            )
        );
        assert_eq!(full["data_b64"], "aGVsbG8=");
    }
}
