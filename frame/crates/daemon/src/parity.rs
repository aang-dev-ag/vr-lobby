//! Wave 2B pure helpers for `vr-lobby-daemon`: asset cache/transfer adapters,
//! `asset_put`/`asset_list` bridge ops, SteamOS shelf candidate projection,
//! `AgentLink` URL/token resolution, and push-to-talk speech clip capture.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use vr_lobby_assets::{
    decode_asset_base64, hash_asset, inspect_asset, mime_kind, mime_str, parse_mime_str,
    AssetCache, AssetError, AssetMeta, AssetWantState, MAX_ASSETS, MAX_ASSETS_BYTES,
};
use vr_lobby_games::{
    split_by_choice, GameEntry, ShelfChoices, SteamScanResult, MAX_LIBRARY_GAMES,
};
use vr_lobby_proto::world::{WorldAssetMime, WorldEntity, WORLD_ASSET_MAX_BYTES};
use vr_lobby_rules::{
    encode_base64, encode_speech_wav_16k_mono_i16, is_speech_silent, parse_agent_pairing,
    parse_bridge_address, AgentLinkState, OpError, CLIP_MAX_SEC, CLIP_MIN_SEC, DEFAULT_BRIDGE_URL,
};

pub const MIC_SAMPLE_RATE: u32 = 48_000;
const MAX_SPEECH_SAMPLES: usize = CLIP_MAX_SEC * (MIC_SAMPLE_RATE as usize);
const MIN_SPEECH_SAMPLES: usize = (CLIP_MIN_SEC * (MIC_SAMPLE_RATE as f64)) as usize;

/// Collects every asset hash referenced by entities currently in `WorldStore` so LRU eviction
/// protects live room assets.
pub fn in_use_hashes<'a>(entities: impl IntoIterator<Item = &'a WorldEntity>) -> HashSet<String> {
    let mut set = HashSet::new();
    for e in entities {
        if let Some(ref m) = e.model {
            set.insert(m.asset.clone());
        }
        if let Some(ref mat) = e.material {
            if let Some(ref tex) = mat.texture {
                set.insert(tex.clone());
            }
        }
        if let Some(ref s) = e.sound {
            set.insert(s.asset.clone());
        }
    }
    set
}

pub fn want_state_str(state: AssetWantState) -> &'static str {
    match state {
        AssetWantState::Waiting => "waiting",
        AssetWantState::Loading => "loading",
        AssetWantState::Missing => "missing",
        AssetWantState::Failed => "failed",
    }
}

pub fn agent_link_state_str(state: AgentLinkState) -> &'static str {
    match state {
        AgentLinkState::Off => "off",
        AgentLinkState::Connecting => "connecting",
        AgentLinkState::Connected => "connected",
        AgentLinkState::Unauthorized => "unauthorized",
        AgentLinkState::Unreachable => "unreachable",
    }
}

/// Converts an `AssetError` into the `OpError` wire shape expected by `tools/lobby-bridge`.
pub fn asset_err_to_op(err: AssetError) -> OpError {
    let code = match err.code {
        vr_lobby_assets::AssetErrorCode::Invalid => "invalid",
        vr_lobby_assets::AssetErrorCode::Limit => "limit",
        vr_lobby_assets::AssetErrorCode::NotFound => "not_found",
    };
    OpError::new(code, err.message)
}

/// Builds the `AssetInfo` JSON object matching `tools/lobby-bridge/src/protocol.js`.
pub fn asset_info_json(meta: &AssetMeta) -> Value {
    let kind = match mime_kind(meta.mime) {
        vr_lobby_assets::WorldAssetKind::Model => "model",
        vr_lobby_assets::WorldAssetKind::Image => "image",
        vr_lobby_assets::WorldAssetKind::Sound => "sound",
    };
    let mut obj = serde_json::Map::new();
    obj.insert("hash".into(), json!(meta.hash));
    obj.insert("size".into(), json!(meta.size));
    obj.insert("mime".into(), json!(mime_str(meta.mime)));
    obj.insert("kind".into(), json!(kind));
    if let Some(ref model) = meta.details.model {
        obj.insert("model".into(), serde_json::to_value(model).unwrap_or(Value::Null));
    }
    if let Some(ref image) = meta.details.image {
        obj.insert("image".into(), serde_json::to_value(image).unwrap_or(Value::Null));
    }
    if let Some(ref sound) = meta.details.sound {
        obj.insert("sound".into(), serde_json::to_value(sound).unwrap_or(Value::Null));
    }
    Value::Object(obj)
}

/// Builds the `asset_list` reply JSON matching `tools/lobby-bridge/src/protocol.js`.
pub fn asset_list_json(cache: &AssetCache) -> Value {
    let assets: Vec<Value> = cache.metas().map(asset_info_json).collect();
    json!({
        "assets": assets,
        "total_bytes": cache.total_bytes(),
        "limits": {
            "max_assets": MAX_ASSETS,
            "max_total_bytes": MAX_ASSETS_BYTES,
            "max_asset_bytes": WORLD_ASSET_MAX_BYTES,
        }
    })
}

/// Executes `asset_put` locally in the daemon against `AssetCache`.
/// Returns `(AssetMeta, path, AssetInfo JSON)` on success.
pub fn handle_asset_put(
    cache: &mut AssetCache,
    args: &Value,
    in_use: &HashSet<String>,
) -> Result<(AssetMeta, PathBuf, Value), OpError> {
    let data_b64 = args
        .get("data_b64")
        .and_then(Value::as_str)
        .ok_or_else(|| OpError::new("invalid", "asset_put requires data_b64"))?;
    let declared_mime: Option<WorldAssetMime> = match args.get("mime") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(parse_mime_str(s).ok_or_else(|| {
            OpError::new("unsupported", format!("unsupported asset mime {s:?}"))
        })?),
        Some(_) => return Err(OpError::new("invalid", "mime must be a string")),
    };
    let bytes = decode_asset_base64(data_b64).map_err(asset_err_to_op)?;
    let (meta, _kind) = cache
        .put_validated(&bytes, declared_mime, in_use)
        .map_err(asset_err_to_op)?;
    let path = cache.root().join(&meta.hash);
    let info = asset_info_json(&meta);
    Ok((meta, path, info))
}

/// Validates and stores a peer-received asset under the receiver allowance (`2x`).
pub fn accept_remote_asset(
    cache: &mut AssetCache,
    expected_hash: &str,
    declared_mime: WorldAssetMime,
    bytes: &[u8],
    in_use: &HashSet<String>,
) -> Result<(AssetMeta, PathBuf), AssetError> {
    let actual_hash = hash_asset(bytes);
    if actual_hash != expected_hash {
        return Err(AssetError::invalid(format!(
            "asset hash mismatch (expected {expected_hash}, got {actual_hash})"
        )));
    }
    let found = inspect_asset(bytes)?;
    if found.mime != declared_mime {
        return Err(AssetError::invalid(format!(
            "asset mime mismatch (declared {}, detected {})",
            mime_str(declared_mime),
            mime_str(found.mime)
        )));
    }
    let meta = cache.add(expected_hash, found.mime, found.details, bytes, in_use, 2)?;
    let path = cache.root().join(&meta.hash);
    Ok((meta, path))
}

fn is_lexically_inside_cache(cache_root: &Path, path: &Path) -> bool {
    path.parent() == Some(cache_root)
        && path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(vr_lobby_proto::world::is_valid_world_asset_hash)
}

/// Verifies `path` is a direct regular-file child of `cache_root` (valid 64-hex hash filename,
/// not a symlink or FIFO) and within `WORLD_ASSET_MAX_BYTES`.
pub fn is_path_inside_cache(cache_root: &Path, path: &Path) -> bool {
    if !is_lexically_inside_cache(cache_root, path) {
        return false;
    }
    let max_bytes = u64::from(WORLD_ASSET_MAX_BYTES);
    std::fs::symlink_metadata(path)
        .is_ok_and(|meta| meta.file_type().is_file() && meta.len() <= max_bytes)
}

/// Validates and reads a cached world asset file without following symlinks, blocking on FIFOs,
/// or reading past `WORLD_ASSET_MAX_BYTES`.
pub fn read_cache_file_safe(cache_root: &Path, path: &Path) -> Result<Vec<u8>, String> {
    if !is_lexically_inside_cache(cache_root, path) {
        return Err("cache path outside cache root or invalid hash filename".into());
    }
    let meta = std::fs::symlink_metadata(path).map_err(|e| format!("stat failed: {e}"))?;
    if !meta.file_type().is_file() {
        return Err("cache entry is not a regular file".into());
    }
    let max_bytes = u64::from(WORLD_ASSET_MAX_BYTES);
    if meta.len() > max_bytes {
        return Err(format!(
            "cache entry exceeds max size ({} > {WORLD_ASSET_MAX_BYTES})",
            meta.len()
        ));
    }
    let file = std::fs::File::open(path).map_err(|e| format!("read failed: {e}"))?;
    let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0));
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("read failed: {e}"))?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > max_bytes {
        return Err(format!(
            "cache entry grew past max size (> {WORLD_ASSET_MAX_BYTES})"
        ));
    }
    Ok(bytes)
}

/// Resolves `(url, token)` for `AgentLinkClient::connect`, enforcing loopback unless
/// `allow_tailnet` is explicitly set.
pub fn resolve_bridge_target(
    url: Option<&str>,
    token: Option<&str>,
    allow_tailnet: bool,
) -> Option<(String, String)> {
    match (url.map(str::trim).filter(|s| !s.is_empty()), token.map(str::trim).filter(|s| !s.is_empty())) {
        (Some(u), Some(t)) => {
            if let Some(p) = parse_agent_pairing(u, allow_tailnet) {
                if !p.token.is_empty() {
                    return Some((p.url, p.token));
                }
            }
            let probe = if u.contains('?') {
                u.to_string()
            } else {
                format!("{u}?token=probe")
            };
            let parsed = parse_bridge_address(&probe, allow_tailnet)?;
            Some((parsed.url, t.to_string()))
        }
        (Some(u), None) => {
            let p = parse_agent_pairing(u, allow_tailnet)?;
            (!p.token.is_empty()).then_some((p.url, p.token))
        }
        (None, Some(t)) => Some((DEFAULT_BRIDGE_URL.to_string(), t.to_string())),
        (None, None) => None,
    }
}

pub struct ShelfState {
    pub approved: Vec<GameEntry>,
    pub candidates: Vec<(GameEntry, Option<bool>)>,
    pub approved_ids: BTreeSet<u32>,
    pub problem: Option<String>,
}

/// Computes approved games, review candidates, approved IDs, and status problem from a Steam scan
/// result and saved choices.
pub fn build_shelf_state(scan: &SteamScanResult, choices: &ShelfChoices) -> ShelfState {
    let entries = scan.all_entries();
    let split = split_by_choice(&entries, choices);
    let mut approved = split.approved;
    if approved.len() > MAX_LIBRARY_GAMES {
        approved.truncate(MAX_LIBRARY_GAMES);
    }
    let approved_ids: BTreeSet<u32> = approved.iter().map(|g| g.app_id).collect();
    let candidates: Vec<(GameEntry, Option<bool>)> = entries
        .into_iter()
        .map(|g| {
            let choice = choices.get(&g.app_id).copied();
            (g, choice)
        })
        .collect();
    let problem = if !scan.steam_found {
        Some("Steam library not found".to_string())
    } else if scan.hidden_unknown {
        Some("Steam hidden-games list unreadable; hiding all Steam apps".to_string())
    } else {
        None
    };
    ShelfState {
        approved,
        candidates,
        approved_ids,
        problem,
    }
}

/// Tracks queued `SoundIpcCmd::Play` commands waiting for an in-flight `LoadBuffer` decode.
#[derive(Default)]
pub struct SoundDecodeQueue {
    decoding: HashSet<String>,
    pending_plays: BTreeMap<String, Vec<PendingPlay>>,
}

pub struct PendingPlay {
    pub id: String,
    pub pos: [f32; 3],
    pub volume: f32,
    pub looping: bool,
    pub ref_distance: f32,
    pub offset_sec: f32,
}

impl SoundDecodeQueue {
    pub fn mark_decoding(&mut self, hash: String) {
        self.decoding.insert(hash);
    }

    pub fn is_decoding(&self, hash: &str) -> bool {
        self.decoding.contains(hash)
    }

    pub fn defer_play(&mut self, hash: &str, play: PendingPlay) {
        if self.decoding.contains(hash) {
            self.pending_plays
                .entry(hash.to_string())
                .or_default()
                .push(play);
        }
    }

    pub fn cancel_entity(&mut self, entity_id: &str) {
        for list in self.pending_plays.values_mut() {
            list.retain(|p| p.id != entity_id);
        }
    }

    pub fn update_pose(&mut self, entity_id: &str, pos: [f32; 3]) {
        for list in self.pending_plays.values_mut() {
            for play in list.iter_mut() {
                if play.id == entity_id {
                    play.pos = pos;
                }
            }
        }
    }

    pub fn clear(&mut self) {
        self.pending_plays.clear();
    }

    pub fn finish(&mut self, hash: &str) -> Vec<PendingPlay> {
        self.decoding.remove(hash);
        self.pending_plays.remove(hash).unwrap_or_default()
    }
}

/// In-memory 48 kHz mono push-to-talk clip buffer sent to `lobby-bridge` as 16 kHz WAV base64.
pub struct SpeechCapture {
    pub samples_48k: Vec<f32>,
    pub pointing_at: Option<String>,
    pub head_pos: [f32; 3],
    pub head_rot: [f32; 4],
}

impl SpeechCapture {
    pub fn new(pointing_at: Option<String>, head_pos: [f32; 3], head_rot: [f32; 4]) -> Self {
        Self {
            samples_48k: Vec::with_capacity(MIC_SAMPLE_RATE as usize * 4),
            pointing_at,
            head_pos,
            head_rot,
        }
    }

    pub fn push(&mut self, frame: &[f32]) {
        let remaining = MAX_SPEECH_SAMPLES.saturating_sub(self.samples_48k.len());
        if remaining == 0 {
            return;
        }
        let take = frame.len().min(remaining);
        self.samples_48k.extend_from_slice(&frame[..take]);
    }

    pub fn finalize_b64(&self) -> Option<String> {
        if self.samples_48k.len() < MIN_SPEECH_SAMPLES {
            return None;
        }
        if is_speech_silent(&self.samples_48k, MIC_SAMPLE_RATE) {
            return None;
        }
        let wav = encode_speech_wav_16k_mono_i16(&self.samples_48k, MIC_SAMPLE_RATE).ok()?;
        Some(encode_base64(&wav))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vr_lobby_proto::world::{WorldModel, WorldSound};

    fn dummy_png() -> Vec<u8> {
        let mut buf = Vec::new();
        let img = image_1x1_png();
        buf.extend_from_slice(&img);
        buf
    }

    fn image_1x1_png() -> Vec<u8> {
        // Valid 1x1 RGB PNG.
        vec![
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08,
            0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
            0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
        ]
    }

    #[test]
    fn in_use_hashes_collects_model_texture_and_sound() {
        let e = WorldEntity {
            id: "e1".into(),
            nid: 1,
            creator: 0,
            owner: 0,
            pos: [0.0; 3],
            rot: [0.0, 0.0, 0.0, 1.0],
            scale: None,
            shape: None,
            material: Some(vr_lobby_proto::world::WorldMaterial {
                texture: Some("b".repeat(64)),
                ..Default::default()
            }),
            body: None,
            grabbable: None,
            label: None,
            tags: None,
            model: Some(WorldModel {
                asset: "a".repeat(64),
                scale: None,
                offset: None,
            }),
            sound: Some(WorldSound {
                asset: "c".repeat(64),
                volume: None,
                loop_sound: None,
                autoplay: None,
                ref_distance: None,
            }),
        };
        let hashes = in_use_hashes([&e]);
        assert!(hashes.contains(&"a".repeat(64)));
        assert!(hashes.contains(&"b".repeat(64)));
        assert!(hashes.contains(&"c".repeat(64)));
    }

    #[test]
    fn asset_put_and_list_match_protocol_shape() {
        let tmp = std::env::temp_dir().join(format!(
            "vr-lobby-daemon-parity-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let mut cache = AssetCache::open(&tmp).unwrap();
        let png = dummy_png();
        let args = json!({
            "mime": "image/png",
            "data_b64": encode_base64(&png),
        });
        let (meta, path, info) = handle_asset_put(&mut cache, &args, &HashSet::new()).unwrap();
        assert!(path.exists());
        assert!(is_path_inside_cache(cache.root(), &path));
        assert_eq!(info["hash"], meta.hash);
        assert_eq!(info["mime"], "image/png");
        assert_eq!(info["kind"], "image");
        let list = asset_list_json(&cache);
        assert_eq!(list["assets"].as_array().unwrap().len(), 1);
        assert_eq!(list["total_bytes"], png.len());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn speech_capture_rejects_short_or_silent_and_encodes_tone() {
        let mut cap = SpeechCapture::new(Some("ball".into()), [0.0; 3], [0.0, 0.0, 0.0, 1.0]);
        cap.push(&vec![0.2f32; 1000]);
        assert!(cap.finalize_b64().is_none());

        let silent = vec![0.0f32; MIC_SAMPLE_RATE as usize];
        cap.samples_48k = silent;
        assert!(cap.finalize_b64().is_none());

        let tone: Vec<f32> = (0..MIC_SAMPLE_RATE as usize)
            .map(|i| 0.25 * (i as f32 * 440.0 * std::f32::consts::TAU / MIC_SAMPLE_RATE as f32).sin())
            .collect();
        cap.samples_48k = tone;
        let b64 = cap.finalize_b64().expect("tone should encode");
        assert!(!b64.is_empty());
    }

    #[test]
    fn resolve_bridge_target_defaults_url_and_blocks_non_loopback_unless_allowed() {
        assert_eq!(
            resolve_bridge_target(None, Some("tok123"), false),
            Some((DEFAULT_BRIDGE_URL.to_string(), "tok123".to_string()))
        );
        assert!(resolve_bridge_target(Some("ws://100.64.0.10:8787/page"), Some("tok"), false).is_none());
        assert_eq!(
            resolve_bridge_target(Some("ws://100.64.0.10:8787/page"), Some("tok"), true),
            Some(("ws://100.64.0.10:8787/page".to_string(), "tok".to_string()))
        );
        assert_eq!(
            resolve_bridge_target(Some("ws://100.64.0.10:8787"), Some("tok"), true),
            Some(("ws://100.64.0.10:8787/".to_string(), "tok".to_string()))
        );
    }

    #[test]
    fn sound_decode_queue_cancel_and_update_pose() {
        let mut q = SoundDecodeQueue::default();
        let h1 = "1".repeat(64);
        let h2 = "2".repeat(64);
        q.mark_decoding(h1.clone());
        q.mark_decoding(h2.clone());
        q.defer_play(
            &h1,
            PendingPlay {
                id: "e1".into(),
                pos: [0.0, 0.0, 0.0],
                volume: 1.0,
                looping: false,
                ref_distance: 1.0,
                offset_sec: 0.0,
            },
        );
        q.defer_play(
            &h1,
            PendingPlay {
                id: "e2".into(),
                pos: [1.0, 0.0, 0.0],
                volume: 1.0,
                looping: false,
                ref_distance: 1.0,
                offset_sec: 0.0,
            },
        );
        q.defer_play(
            &h2,
            PendingPlay {
                id: "e1".into(),
                pos: [0.0, 0.0, 0.0],
                volume: 1.0,
                looping: true,
                ref_distance: 1.0,
                offset_sec: 0.0,
            },
        );
        q.update_pose("e1", [2.0, 3.0, 4.0]);
        let h1_plays = q.finish(&h1);
        assert_eq!(h1_plays.len(), 2);
        assert_eq!(h1_plays[0].id, "e1");
        assert_eq!(h1_plays[0].pos, [2.0, 3.0, 4.0]);
        assert_eq!(h1_plays[1].id, "e2");
        assert_eq!(h1_plays[1].pos, [1.0, 0.0, 0.0]);

        q.mark_decoding(h1.clone());
        q.defer_play(
            &h1,
            PendingPlay {
                id: "e1".into(),
                pos: [0.0; 3],
                volume: 1.0,
                looping: false,
                ref_distance: 1.0,
                offset_sec: 0.0,
            },
        );
        q.defer_play(
            &h2,
            PendingPlay {
                id: "e3".into(),
                pos: [5.0, 6.0, 7.0],
                volume: 0.5,
                looping: false,
                ref_distance: 1.0,
                offset_sec: 0.0,
            },
        );
        q.cancel_entity("e1");
        assert!(q.finish(&h1).is_empty());
        let h2_plays = q.finish(&h2);
        assert_eq!(h2_plays.len(), 1);
        assert_eq!(h2_plays[0].id, "e3");
        assert_eq!(h2_plays[0].pos, [5.0, 6.0, 7.0]);
    }

    #[test]
    fn read_cache_file_safe_validates_regular_files_symlinks_and_size() {
        let tmp = std::env::temp_dir().join(format!(
            "vr-lobby-daemon-cache-safe-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let cache_root = tmp.join("cache");
        std::fs::create_dir_all(&cache_root).unwrap();

        let valid_hash = "a".repeat(64);
        let valid_path = cache_root.join(&valid_hash);
        std::fs::write(&valid_path, b"hello").unwrap();
        assert!(is_path_inside_cache(&cache_root, &valid_path));
        assert_eq!(read_cache_file_safe(&cache_root, &valid_path).unwrap(), b"hello");

        let outside = tmp.join("b".repeat(64));
        std::fs::write(&outside, b"outside").unwrap();
        assert!(!is_path_inside_cache(&cache_root, &outside));
        assert!(read_cache_file_safe(&cache_root, &outside).is_err());

        let bad_name = cache_root.join("not-a-hash");
        std::fs::write(&bad_name, b"bad").unwrap();
        assert!(!is_path_inside_cache(&cache_root, &bad_name));
        assert!(read_cache_file_safe(&cache_root, &bad_name).is_err());

        let oversized_path = cache_root.join("c".repeat(64));
        let oversized = std::fs::File::create(&oversized_path).unwrap();
        oversized
            .set_len(u64::from(WORLD_ASSET_MAX_BYTES) + 1)
            .unwrap();
        assert!(!is_path_inside_cache(&cache_root, &oversized_path));
        assert!(read_cache_file_safe(&cache_root, &oversized_path).is_err());

        let dir_path = cache_root.join("d".repeat(64));
        std::fs::create_dir(&dir_path).unwrap();
        assert!(!is_path_inside_cache(&cache_root, &dir_path));
        assert!(read_cache_file_safe(&cache_root, &dir_path).is_err());

        #[cfg(unix)]
        {
            let link_path = cache_root.join("e".repeat(64));
            std::os::unix::fs::symlink(&outside, &link_path).unwrap();
            assert!(!is_path_inside_cache(&cache_root, &link_path));
            assert!(read_cache_file_safe(&cache_root, &link_path).is_err());
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
