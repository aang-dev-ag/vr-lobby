//! SHA-256 content-addressed LRU disk cache matching `web/src/world/assets/assetCache.ts`.
//!
//! Stores blobs atomically under `<root>/<hash>` and metadata in `<root>/index.json`. Orphaned
//! `*.tmp` files are cleaned up on open. Entries named in `in_use` are never evicted; receivers
//! may pass `allowance = 2` so simultaneous uploads from both peers do not drop valid assets.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use vr_lobby_proto::world::{
    is_valid_world_asset_hash, WorldAssetMime, WORLD_ASSET_MAX_BYTES, WORLD_ASSET_MAX_COUNT,
    WORLD_ASSET_MAX_TOTAL_BYTES,
};

use crate::inspect::{hash_asset, inspect_asset, AssetDetails, AssetError};
use crate::sniff::WorldAssetKind;

pub const MAX_ASSETS: usize = WORLD_ASSET_MAX_COUNT;
pub const MAX_ASSETS_BYTES: usize = WORLD_ASSET_MAX_TOTAL_BYTES;
/// Writing the timestamp of every read would be a disk write per read.
pub const TOUCH_EVERY_MS: u64 = 60_000;

const INDEX_FILENAME: &str = "index.json";
static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AssetMeta {
    pub hash: String,
    pub size: usize,
    pub mime: WorldAssetMime,
    pub details: AssetDetails,
    /// Unix epoch or clock milliseconds of last use.
    pub used_at: u64,
}

fn is_valid_meta(meta: &AssetMeta) -> bool {
    is_valid_world_asset_hash(&meta.hash)
        && meta.size > 0
        && meta.size <= WORLD_ASSET_MAX_BYTES as usize
}

/// Default on-disk cache root: `$XDG_CACHE_HOME/vr-lobby/assets` or `~/.cache/vr-lobby/assets`.
pub fn default_asset_cache_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_CACHE_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("vr-lobby").join("assets");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join(".cache")
                .join("vr-lobby")
                .join("assets");
        }
    }
    std::env::temp_dir().join("vr-lobby").join("assets")
}

fn system_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn atomic_write(path: &Path, data: &[u8]) -> Result<()> {
    let parent = path
        .parent()
        .context("atomic write path has no parent directory")?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("asset");
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(".{name}.{}.{seq}.tmp", std::process::id()));
    let write_res = (|| -> Result<()> {
        let mut file = File::create(&tmp)
            .with_context(|| format!("creating temp file {}", tmp.display()))?;
        file.write_all(data)
            .with_context(|| format!("writing temp file {}", tmp.display()))?;
        file.sync_all()
            .with_context(|| format!("syncing temp file {}", tmp.display()))?;
        drop(file);
        fs::rename(&tmp, path)
            .with_context(|| format!("renaming {} to {}", tmp.display(), path.display()))?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_res
}

fn cleanup_orphaned_temps(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("tmp") {
            let _ = fs::remove_file(&path);
        }
    }
}

pub type ClockFn = Arc<dyn Fn() -> u64 + Send + Sync>;

pub struct AssetCache {
    root: PathBuf,
    index: BTreeMap<String, AssetMeta>,
    /// Hashes uploaded by this player's agent since this cache instance was opened.
    uploaded: HashSet<String>,
    clock: ClockFn,
}

impl AssetCache {
    pub fn open(root: impl Into<PathBuf>) -> Result<Self> {
        Self::open_with_clock(root, Arc::new(system_now_ms))
    }

    pub fn open_with_clock(root: impl Into<PathBuf>, clock: ClockFn) -> Result<Self> {
        let root = root.into();
        fs::create_dir_all(&root)
            .with_context(|| format!("creating asset cache dir {}", root.display()))?;
        cleanup_orphaned_temps(&root);

        let mut index = BTreeMap::new();
        let index_path = root.join(INDEX_FILENAME);
        if index_path.exists() {
            match fs::read(&index_path) {
                Ok(raw) => match serde_json::from_slice::<Vec<AssetMeta>>(&raw) {
                    Ok(items) => {
                        for meta in items {
                            if is_valid_meta(&meta) {
                                index.entry(meta.hash.clone()).or_insert(meta);
                            }
                        }
                    }
                    Err(err) => {
                        log::warn!(
                            "[world] Ignoring corrupt asset cache index {}: {err}",
                            index_path.display()
                        );
                    }
                },
                Err(err) => {
                    log::warn!(
                        "[world] Failed to read asset cache index {}: {err}",
                        index_path.display()
                    );
                }
            }
        }

        Ok(Self {
            root,
            index,
            uploaded: HashSet::new(),
            clock,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn metas(&self) -> impl Iterator<Item = &AssetMeta> {
        self.index.values()
    }

    pub fn len(&self) -> usize {
        self.index.len()
    }

    pub fn is_empty(&self) -> bool {
        self.index.is_empty()
    }

    pub fn total_bytes(&self) -> usize {
        self.index.values().map(|m| m.size).sum()
    }

    pub fn get(&self, hash: &str) -> Option<&AssetMeta> {
        self.index.get(hash)
    }

    pub fn mark_uploaded(&mut self, hash: impl Into<String>) {
        self.uploaded.insert(hash.into());
    }

    pub fn is_uploaded(&self, hash: &str) -> bool {
        self.uploaded.contains(hash)
    }

    pub fn uploaded(&self) -> &HashSet<String> {
        &self.uploaded
    }

    fn blob_path(&self, hash: &str) -> PathBuf {
        self.root.join(hash)
    }

    fn save_index(&self) {
        let items: Vec<&AssetMeta> = self.index.values().collect();
        let Ok(encoded) = serde_json::to_vec(&items) else {
            log::warn!("[world] Failed to serialize asset cache index");
            return;
        };
        if let Err(err) = atomic_write(&self.root.join(INDEX_FILENAME), &encoded) {
            log::warn!("[world] Failed to persist asset cache index: {err}");
        }
    }

    fn drop_entry(&mut self, hash: &str) {
        self.index.remove(hash);
        self.uploaded.remove(hash);
        let _ = fs::remove_file(self.blob_path(hash));
    }

    /// Reads an asset from disk. Drops and returns `None` if missing or truncated.
    pub fn read(&mut self, hash: &str) -> Option<Vec<u8>> {
        let expected_size = self.index.get(hash)?.size;
        let path = self.blob_path(hash);
        match fs::read(&path) {
            Ok(bytes) if bytes.len() == expected_size => {
                self.touch(hash);
                Some(bytes)
            }
            Ok(_) | Err(_) => {
                self.drop_entry(hash);
                self.save_index();
                None
            }
        }
    }

    /// Stores pre-validated asset bytes, evicting least-recently-used entries not in `in_use`.
    /// `allowance` multiplies the budget (`1` for local uploads, `2` for remote receives).
    pub fn add(
        &mut self,
        hash: &str,
        mime: WorldAssetMime,
        details: AssetDetails,
        bytes: &[u8],
        in_use: &HashSet<String>,
        allowance: usize,
    ) -> Result<AssetMeta, AssetError> {
        if !is_valid_world_asset_hash(hash) {
            return Err(AssetError::invalid(format!("invalid asset hash '{hash}'")));
        }
        if bytes.is_empty() {
            return Err(AssetError::invalid("the asset is empty"));
        }
        if bytes.len() > WORLD_ASSET_MAX_BYTES as usize {
            return Err(AssetError::limit(format!(
                "the asset is {} bytes; at most {} (4 MiB) are allowed",
                bytes.len(),
                WORLD_ASSET_MAX_BYTES
            )));
        }
        if self.index.contains_key(hash) {
            self.touch(hash);
            return Ok(self.index[hash].clone());
        }

        let mult = allowance.max(1);
        let max_count = MAX_ASSETS.saturating_mul(mult);
        let max_bytes = MAX_ASSETS_BYTES.saturating_mul(mult);

        let mut count = self.index.len() + 1;
        let mut total = self.total_bytes().saturating_add(bytes.len());
        let mut spare: Vec<(u64, String, usize)> = self
            .index
            .values()
            .filter(|meta| !in_use.contains(&meta.hash))
            .map(|meta| (meta.used_at, meta.hash.clone(), meta.size))
            .collect();
        spare.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

        let mut leaving = Vec::new();
        for (_, h, size) in spare {
            if count <= max_count && total <= max_bytes {
                break;
            }
            leaving.push(h);
            count -= 1;
            total = total.saturating_sub(size);
        }
        if count > max_count || total > max_bytes {
            return Err(AssetError::limit(format!(
                "the room's assets are at their limit ({MAX_ASSETS} assets, {} MiB together) and all are in use; remove entities that use some, or upload a smaller file",
                MAX_ASSETS_BYTES / 1024 / 1024
            )));
        }

        let blob_path = self.blob_path(hash);
        atomic_write(&blob_path, bytes)
            .map_err(|err| AssetError::invalid(format!("failed to write asset to cache: {err}")))?;

        for h in leaving {
            self.drop_entry(&h);
        }

        let meta = AssetMeta {
            hash: hash.to_string(),
            size: bytes.len(),
            mime,
            details,
            used_at: (self.clock)(),
        };
        self.index.insert(hash.to_string(), meta.clone());
        self.save_index();
        Ok(meta)
    }

    /// Validates bytes, checks optional declared MIME, hashes with SHA-256, stores under local
    /// budget (`allowance = 1`), and marks the hash as locally uploaded.
    pub fn put_validated(
        &mut self,
        bytes: &[u8],
        declared_mime: Option<WorldAssetMime>,
        in_use: &HashSet<String>,
    ) -> Result<(AssetMeta, WorldAssetKind), AssetError> {
        let found = inspect_asset(bytes)?;
        if let Some(declared) = declared_mime {
            if declared != found.mime {
                return Err(AssetError::invalid(format!(
                    "the asset is {}, not {}; upload it under its real type",
                    crate::sniff::mime_str(found.mime),
                    crate::sniff::mime_str(declared)
                )));
            }
        }
        let hash = hash_asset(bytes);
        let meta = self.add(&hash, found.mime, found.details, bytes, in_use, 1)?;
        self.uploaded.insert(hash);
        Ok((meta, found.kind))
    }

    /// Updates last-use time, persisting only after `TOUCH_EVERY_MS` has elapsed.
    pub fn touch(&mut self, hash: &str) {
        let now = (self.clock)();
        let should_save = if let Some(meta) = self.index.get_mut(hash) {
            if now.saturating_sub(meta.used_at) >= TOUCH_EVERY_MS {
                meta.used_at = now;
                true
            } else {
                false
            }
        } else {
            false
        };
        if should_save {
            self.save_index();
        }
    }

    pub fn remove(&mut self, hash: &str) {
        if self.index.contains_key(hash) {
            self.drop_entry(hash);
            self.save_index();
        }
    }
}
