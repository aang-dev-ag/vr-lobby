use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use vr_lobby_assets::{
    default_asset_cache_dir, AcceptError, AssetCache, AssetDetails, AssetErrorCode, AssetTransfer,
    AssetWantState, SoundCommand, TransferRequest, WorldSoundsManager, ASSETS_HIGH_WATER_BYTES,
    ASSETS_LOW_WATER_BYTES, ASSET_MAX_ATTEMPTS, ASSET_TIMEOUT_MS, MAX_ASSETS, MAX_ASSETS_BYTES,
    MAX_PLAYING, MAX_SERVING,
};
use vr_lobby_proto::world::{
    WorldAssetMime, WorldEntity, WorldEvent, WorldMessage, WorldPatch, WorldScalar, WorldScalars,
    WorldSound, WORLD_ASSET_CHUNK_PAYLOAD_BYTES, WORLD_ASSET_MAX_BYTES,
};
use vr_lobby_proto::PatchField;

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

fn temp_cache_dir(label: &str) -> PathBuf {
    let id = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "vr-lobby-assets-test-{label}-{}-{id}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    dir
}

struct TempDirGuard(PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn hash_of(n: u64) -> String {
    format!("{n:064x}")
}

fn bytes_of(n: u8, size: usize) -> Vec<u8> {
    (0..size).map(|i| (i.wrapping_mul(13).wrapping_add(n as usize)) as u8).collect()
}

fn sound_entity(id: &str, asset: &str, autoplay: bool, loop_sound: bool) -> WorldEntity {
    WorldEntity {
        id: id.to_string(),
        nid: 1,
        creator: 0,
        owner: 0,
        pos: [1.0, 2.0, 3.0],
        rot: [0.0, 0.0, 0.0, 1.0],
        scale: None,
        shape: None,
        material: None,
        body: None,
        grabbable: None,
        label: None,
        tags: None,
        model: None,
        sound: Some(WorldSound {
            asset: asset.to_string(),
            volume: Some(0.5),
            loop_sound: Some(loop_sound),
            autoplay: Some(autoplay),
            ref_distance: Some(3.0),
        }),
    }
}

// --- AssetCache tests (mirroring assetCache.test.ts) ---

#[test]
fn cache_persists_across_reopen_and_cleans_orphaned_temps() {
    let root = temp_cache_dir("persist");
    let _guard = TempDirGuard(root.clone());
    let now = Arc::new(AtomicU64::new(1_000_000));
    let clock = {
        let now = now.clone();
        Arc::new(move || now.load(Ordering::Relaxed))
    };

    let mut cache = AssetCache::open_with_clock(&root, clock.clone()).unwrap();
    let none = HashSet::new();
    cache
        .add(
            &hash_of(1),
            WorldAssetMime::ImagePng,
            AssetDetails::default(),
            &[1u8; 10],
            &none,
            1,
        )
        .unwrap();
    // Orphaned temp file should be cleaned on reopen.
    let orphan = root.join(".leftover.123.tmp");
    fs::write(&orphan, b"partial").unwrap();
    drop(cache);

    let mut reopened = AssetCache::open_with_clock(&root, clock).unwrap();
    assert!(!orphan.exists());
    assert!(reopened.get(&hash_of(1)).is_some());
    assert_eq!(reopened.read(&hash_of(1)), Some(vec![1u8; 10]));
    assert_eq!(reopened.read(&hash_of(2)), None);
    assert!(default_asset_cache_dir().ends_with("vr-lobby/assets"));
}

#[test]
fn cache_evicts_lru_and_respects_in_use_and_allowance() {
    let root = temp_cache_dir("lru");
    let _guard = TempDirGuard(root.clone());
    let now = Arc::new(AtomicU64::new(1_000_000));
    let clock = {
        let now = now.clone();
        Arc::new(move || now.load(Ordering::Relaxed))
    };
    let mut cache = AssetCache::open_with_clock(&root, clock).unwrap();
    let none = HashSet::new();

    for n in 0..MAX_ASSETS as u64 {
        now.fetch_add(1_000, Ordering::Relaxed);
        cache
            .add(
                &hash_of(n),
                WorldAssetMime::ImagePng,
                AssetDetails::default(),
                &[n as u8; 10],
                &none,
                1,
            )
            .unwrap();
    }
    now.fetch_add(100_000, Ordering::Relaxed);
    // Refresh hash 1 so hash 2 becomes the oldest non-protected entry.
    assert!(cache.read(&hash_of(1)).is_some());

    let protected = HashSet::from([hash_of(0)]);
    cache
        .add(
            &hash_of(100),
            WorldAssetMime::ImagePng,
            AssetDetails::default(),
            &[100u8; 10],
            &protected,
            1,
        )
        .unwrap();

    assert_eq!(cache.len(), MAX_ASSETS);
    assert!(cache.get(&hash_of(0)).is_some());
    assert!(cache.get(&hash_of(1)).is_some());
    assert!(cache.get(&hash_of(2)).is_none());
    assert!(cache.get(&hash_of(3)).is_some());

    // Protect all entries; allowance=1 refuses, allowance=2 succeeds.
    let all: HashSet<String> = cache.metas().map(|m| m.hash.clone()).collect();
    let err = cache
        .add(
            &hash_of(200),
            WorldAssetMime::ImagePng,
            AssetDetails::default(),
            &[2u8; 10],
            &all,
            1,
        )
        .unwrap_err();
    assert_eq!(err.code, AssetErrorCode::Limit);
    assert_eq!(cache.len(), MAX_ASSETS);

    cache
        .add(
            &hash_of(200),
            WorldAssetMime::ImagePng,
            AssetDetails::default(),
            &[2u8; 10],
            &all,
            2,
        )
        .unwrap();
    assert_eq!(cache.len(), MAX_ASSETS + 1);
}

#[test]
fn cache_enforces_byte_budget_and_notices_missing_or_truncated_files() {
    let root = temp_cache_dir("bytes");
    let _guard = TempDirGuard(root.clone());
    let now = Arc::new(AtomicU64::new(1_000_000));
    let clock = {
        let now = now.clone();
        Arc::new(move || now.load(Ordering::Relaxed))
    };
    let mut cache = AssetCache::open_with_clock(&root, clock).unwrap();
    let none = HashSet::new();
    let fits = MAX_ASSETS_BYTES / WORLD_ASSET_MAX_BYTES as usize;
    let payload = vec![7u8; WORLD_ASSET_MAX_BYTES as usize];

    for n in 0..=fits as u64 {
        now.fetch_add(1_000, Ordering::Relaxed);
        cache
            .add(
                &hash_of(n),
                WorldAssetMime::ImagePng,
                AssetDetails::default(),
                &payload,
                &none,
                1,
            )
            .unwrap();
    }
    assert_eq!(cache.len(), fits);
    assert!(cache.get(&hash_of(0)).is_none());
    assert!(cache.get(&hash_of(1)).is_some());

    // External delete and truncation are detected on read.
    fs::remove_file(root.join(hash_of(1))).unwrap();
    assert_eq!(cache.read(&hash_of(1)), None);
    assert!(cache.get(&hash_of(1)).is_none());

    fs::write(root.join(hash_of(2)), b"short").unwrap();
    assert_eq!(cache.read(&hash_of(2)), None);
    assert!(cache.get(&hash_of(2)).is_none());
}

// --- AssetTransfer tests (mirroring assetTransfer.test.ts) ---

type VerdictFn = Box<dyn FnMut(&[u8]) -> Option<AcceptError>>;

struct SimSide {
    transfer: AssetTransfer,
    has: HashMap<String, Vec<u8>>,
    messages: Vec<WorldMessage>,
    chunks: Vec<Vec<u8>>,
    peak_buffered: usize,
    can_ask: bool,
    verdict: VerdictFn,
}

impl SimSide {
    fn new(now_ms: u64) -> Self {
        Self {
            transfer: AssetTransfer::new(now_ms),
            has: HashMap::new(),
            messages: Vec::new(),
            chunks: Vec::new(),
            peak_buffered: 0,
            can_ask: true,
            verdict: Box::new(|_| None),
        }
    }

    fn buffered(&self) -> usize {
        self.chunks.iter().map(Vec::len).sum()
    }

    fn flush_outbox(&mut self, now_ms: u64) {
        self.messages.extend(self.transfer.drain_messages());
        let requests = self.transfer.drain_requests();
        for req in requests {
            match req {
                TransferRequest::Load { hash, connection } => {
                    let asset = self
                        .has
                        .get(&hash)
                        .cloned()
                        .map(|bytes| (WorldAssetMime::ImagePng, bytes));
                    self.transfer.complete_load(&hash, connection, asset);
                    self.pump();
                }
                TransferRequest::Accept {
                    hash,
                    bytes,
                    connection,
                    ..
                } => {
                    let bad = (self.verdict)(&bytes);
                    if bad.is_none() {
                        self.has.insert(hash.clone(), bytes);
                    }
                    self.transfer
                        .complete_accept(&hash, connection, bad, self.can_ask, now_ms);
                }
                TransferRequest::Announce { hash } => {
                    let info = self
                        .has
                        .get(&hash)
                        .map(|b| (WorldAssetMime::ImagePng, b.len()));
                    self.transfer.complete_announce(&hash, info);
                }
                TransferRequest::Changed { .. } => {}
            }
        }
        self.pump();
        self.messages.extend(self.transfer.drain_messages());
    }

    fn pump(&mut self) {
        let mut buffered: usize = self.chunks.iter().map(Vec::len).sum();
        let chunks = &mut self.chunks;
        let peak = &mut self.peak_buffered;
        self.transfer.pump(buffered, |chunk| {
            buffered += chunk.len();
            chunks.push(chunk);
            if buffered > *peak {
                *peak = buffered;
            }
            true
        });
    }
}

fn run_sim(a: &mut SimSide, b: &mut SimSide, now_ms: u64, rounds: usize, chunks_first: bool) {
    a.flush_outbox(now_ms);
    b.flush_outbox(now_ms);
    for _ in 0..rounds {
        let deliver_msgs = |from: &mut SimSide, to: &mut SimSide| {
            for msg in from.messages.drain(..) {
                to.transfer.handle_message(&msg, to.can_ask, now_ms);
            }
        };
        let deliver_chunk = |from: &mut SimSide, to: &mut SimSide| {
            if !from.chunks.is_empty() {
                let next = from.chunks.remove(0);
                to.transfer.handle_chunk(&next, to.can_ask, now_ms);
                let mut buffered = from.buffered();
                if buffered <= ASSETS_LOW_WATER_BYTES {
                    let chunks = &mut from.chunks;
                    let peak = &mut from.peak_buffered;
                    from.transfer.drained(buffered, |chunk| {
                        buffered += chunk.len();
                        chunks.push(chunk);
                        if buffered > *peak {
                            *peak = buffered;
                        }
                        true
                    });
                }
            }
        };

        if chunks_first {
            deliver_chunk(a, b);
            deliver_chunk(b, a);
            deliver_msgs(a, b);
            deliver_msgs(b, a);
        } else {
            deliver_msgs(a, b);
            deliver_msgs(b, a);
            deliver_chunk(a, b);
            deliver_chunk(b, a);
        }
        a.flush_outbox(now_ms);
        b.flush_outbox(now_ms);
        if a.messages.is_empty()
            && b.messages.is_empty()
            && a.chunks.is_empty()
            && b.chunks.is_empty()
        {
            return;
        }
    }
}

#[test]
fn transfer_moves_large_asset_respecting_water_marks() {
    let mut a = SimSide::new(0);
    let mut b = SimSide::new(0);
    let bytes = bytes_of(1, 1_000_001);
    a.has.insert(hash_of(1), bytes.clone());
    b.transfer.want(hash_of(1), b.can_ask, 0);
    run_sim(&mut a, &mut b, 0, 5000, false);

    assert_eq!(b.has.get(&hash_of(1)), Some(&bytes));
    assert_eq!(b.transfer.state_of(&hash_of(1)), None);
    assert!(a.peak_buffered > ASSETS_LOW_WATER_BYTES);
    assert!(a.peak_buffered < ASSETS_HIGH_WATER_BYTES + WORLD_ASSET_CHUNK_PAYLOAD_BYTES + 100);
    assert_eq!(a.transfer.bytes_sent(), bytes.len() as u64);
    assert_eq!(b.transfer.bytes_received(), bytes.len() as u64);
    assert!(!a.transfer.active() && !b.transfer.active());
}

#[test]
fn transfer_handles_chunks_before_meta() {
    let mut a = SimSide::new(0);
    let mut b = SimSide::new(0);
    a.has.insert(hash_of(1), bytes_of(1, 40_000));
    b.transfer.want(hash_of(1), true, 0);
    b.flush_outbox(0);
    for m in b.messages.drain(..) {
        a.transfer.handle_message(&m, true, 0);
    }
    a.flush_outbox(0);
    for c in a.chunks.drain(..) {
        b.transfer.handle_chunk(&c, true, 0);
    }
    b.flush_outbox(0);
    assert!(b.has.is_empty());
    let st = b.transfer.state_of(&hash_of(1)).unwrap();
    assert_eq!(st.state, AssetWantState::Loading);
    assert_eq!(st.received, 40_000);
    assert_eq!(st.size, Some(40_000));

    run_sim(&mut a, &mut b, 0, 5000, true);
    assert_eq!(b.has.len(), 1);
}

#[test]
fn transfer_asks_two_at_a_time_bidirectional() {
    let mut a = SimSide::new(0);
    let mut b = SimSide::new(0);
    for n in 0..7u64 {
        a.has.insert(hash_of(n), bytes_of(n as u8, 20_000 + n as usize));
        b.has.insert(hash_of(100 + n), bytes_of(n as u8, 100));
    }
    for n in 0..7u64 {
        b.transfer.want(hash_of(n), true, 0);
        a.transfer.want(hash_of(100 + n), true, 0);
    }
    b.flush_outbox(0);
    assert_eq!(b.messages.len(), 2);
    run_sim(&mut a, &mut b, 0, 5000, false);
    assert_eq!(a.has.len(), 14);
    assert_eq!(b.has.len(), 14);
}

#[test]
fn transfer_waits_for_can_ask_and_handles_none_then_arrived() {
    let mut a = SimSide::new(0);
    let mut b = SimSide::new(0);
    b.can_ask = false;
    b.transfer.want(hash_of(1), false, 0);
    b.transfer.poll(false, 0, 0, |_| true);
    b.flush_outbox(0);
    assert!(b.messages.is_empty());
    assert_eq!(
        b.transfer.state_of(&hash_of(1)).unwrap().state,
        AssetWantState::Waiting
    );

    b.can_ask = true;
    b.transfer.poll(true, 0, 0, |_| true);
    run_sim(&mut a, &mut b, 0, 5000, false);
    assert_eq!(
        b.transfer.state_of(&hash_of(1)).unwrap().state,
        AssetWantState::Missing
    );
    assert!(!b.transfer.active());

    a.has.insert(hash_of(1), bytes_of(1, 10));
    a.transfer.arrived(&hash_of(1), true, 0);
    run_sim(&mut a, &mut b, 0, 5000, false);
    assert_eq!(b.has.len(), 1);
}

#[test]
fn transfer_retries_damaged_and_does_not_retry_fatal() {
    let mut a = SimSide::new(0);
    let mut b = SimSide::new(0);
    let good = bytes_of(1, 30_000);
    a.has.insert(hash_of(1), good.clone());
    let mut damaged = 1i32;
    b.verdict = Box::new(move |_| {
        if damaged > 0 {
            damaged -= 1;
            Some(AcceptError {
                problem: "it was damaged on the way".to_string(),
                retry: true,
            })
        } else {
            None
        }
    });
    b.transfer.want(hash_of(1), true, 0);
    run_sim(&mut a, &mut b, 0, 5000, false);
    assert_eq!(b.has.get(&hash_of(1)), Some(&good));
    assert_eq!(a.transfer.bytes_sent(), 60_000);

    b.has.clear();
    b.verdict = Box::new(|_| {
        Some(AcceptError {
            problem: "it was damaged on the way".to_string(),
            retry: true,
        })
    });
    b.transfer.want(hash_of(1), true, 0);
    run_sim(&mut a, &mut b, 0, 5000, false);
    assert_eq!(
        b.transfer.state_of(&hash_of(1)).unwrap().state,
        AssetWantState::Failed
    );
    assert_eq!(
        a.transfer.bytes_sent(),
        60_000 + ASSET_MAX_ATTEMPTS as u64 * 30_000
    );

    b.verdict = Box::new(|_| {
        Some(AcceptError {
            problem: "too many triangles".to_string(),
            retry: false,
        })
    });
    a.has.insert(hash_of(2), bytes_of(2, 10));
    b.transfer.want(hash_of(2), true, 0);
    run_sim(&mut a, &mut b, 0, 5000, false);
    let st = b.transfer.state_of(&hash_of(2)).unwrap();
    assert_eq!(st.state, AssetWantState::Failed);
    assert_eq!(st.problem, "too many triangles");
    assert_eq!(
        a.transfer.bytes_sent(),
        60_000 + ASSET_MAX_ATTEMPTS as u64 * 30_000 + 10
    );
}

#[test]
fn transfer_timeout_reconnect_resume_forget_and_serving_bound() {
    let mut a = SimSide::new(0);
    let mut b = SimSide::new(0);
    let bytes = bytes_of(1, 100_000);
    a.has.insert(hash_of(1), bytes.clone());
    b.transfer.want(hash_of(1), true, 0);
    b.flush_outbox(0);
    for m in b.messages.drain(..) {
        a.transfer.handle_message(&m, true, 0);
    }
    a.flush_outbox(0);
    a.chunks.remove(1);
    run_sim(&mut a, &mut b, 0, 5000, false);
    assert_eq!(
        b.transfer.state_of(&hash_of(1)).unwrap().received,
        WORLD_ASSET_CHUNK_PAYLOAD_BYTES
    );

    b.transfer.poll(true, ASSET_TIMEOUT_MS - 1, 0, |_| true);
    b.flush_outbox(ASSET_TIMEOUT_MS - 1);
    assert!(b.messages.is_empty());

    b.transfer.poll(true, ASSET_TIMEOUT_MS, 0, |_| true);
    run_sim(&mut a, &mut b, ASSET_TIMEOUT_MS, 5000, false);
    assert_eq!(b.has.get(&hash_of(1)), Some(&bytes));

    // Silent peer gives up after ASSET_MAX_ATTEMPTS.
    let mut c = SimSide::new(0);
    c.transfer.want(hash_of(9), true, 0);
    let mut t = 0u64;
    for _ in 0..ASSET_MAX_ATTEMPTS {
        assert_eq!(
            c.transfer.state_of(&hash_of(9)).unwrap().state,
            AssetWantState::Loading
        );
        t += ASSET_TIMEOUT_MS;
        c.transfer.poll(true, t, 0, |_| true);
    }
    assert_eq!(
        c.transfer.state_of(&hash_of(9)).unwrap().state,
        AssetWantState::Failed
    );
    assert!(!c.transfer.active());

    // Reconnect and resume.
    let mut s1 = SimSide::new(0);
    let mut r1 = SimSide::new(0);
    let big = bytes_of(5, 200_000);
    s1.has.insert(hash_of(5), big.clone());
    r1.transfer.want(hash_of(5), true, 0);
    run_sim(&mut s1, &mut r1, 0, 4, false);
    assert!(r1.transfer.state_of(&hash_of(5)).unwrap().received > 0);
    let mut s2 = SimSide::new(0);
    s2.has = s1.has.clone();
    s2.chunks = s1.chunks.clone();
    s2.transfer.resume(&s1.transfer.serving());
    run_sim(&mut s2, &mut r1, 0, 5000, false);
    assert_eq!(r1.has.get(&hash_of(5)), Some(&big));

    // Closed then opened retries.
    let mut s3 = SimSide::new(0);
    let mut r3 = SimSide::new(0);
    s3.has.insert(hash_of(6), big.clone());
    r3.transfer.want(hash_of(6), true, 0);
    run_sim(&mut s3, &mut r3, 0, 4, false);
    s3.transfer.closed();
    r3.transfer.closed();
    s3.messages.clear();
    s3.chunks.clear();
    r3.messages.clear();
    r3.chunks.clear();
    assert_eq!(
        r3.transfer.state_of(&hash_of(6)).unwrap().state,
        AssetWantState::Waiting
    );
    assert!(s3.transfer.serving().is_empty());
    s3.transfer.opened(true, 100);
    r3.transfer.opened(true, 100);
    run_sim(&mut s3, &mut r3, 100, 5000, false);
    assert_eq!(r3.has.get(&hash_of(6)), Some(&big));

    // Unsolicited messages/chunks are ignored, forget drops active want, serving bounded at 16.
    let mut u = SimSide::new(0);
    u.transfer.handle_message(
        &WorldMessage::WorldAssetMeta {
            hash: hash_of(1),
            size: 10,
            mime: WorldAssetMime::ImagePng,
        },
        true,
        0,
    );
    u.transfer.handle_chunk(&[1, 2, 3], true, 0);
    assert_eq!(u.transfer.state_of(&hash_of(1)), None);

    u.transfer.want(hash_of(7), true, 0);
    u.transfer.forget(&hash_of(7), true, 0);
    assert_eq!(u.transfer.state_of(&hash_of(7)), None);

    for n in 0..100u64 {
        u.transfer
            .handle_message(&WorldMessage::WorldAssetNeed { hash: hash_of(n) }, true, 0);
    }
    assert!(u.transfer.serving().len() <= MAX_SERVING);
}

// --- WorldSoundsManager tests (mirroring worldSounds.test.ts) ---

#[test]
fn sounds_autoplay_events_unlock_and_late_drop() {
    let h = hash_of(0xaa);
    let mut mgr = WorldSoundsManager::new();
    let mut cmds = Vec::new();
    mgr.on_spawn(&sound_entity("quiet", &h, false, false), 0, &mut cmds);
    mgr.on_spawn(&sound_entity("loud", &h, true, false), 0, &mut cmds);
    mgr.tick(0, 0.0, true, |_| Some(2.0), &mut cmds);
    assert_eq!(mgr.playing_ids(), vec!["loud"]);
    assert!(cmds.iter().any(|c| matches!(
        c,
        SoundCommand::Start { id, volume, ref_distance, .. }
            if id == "loud" && (*volume - 0.5).abs() < 1e-6 && (*ref_distance - 3.0).abs() < 1e-6
    )));
    mgr.mark_voice_ended("loud");
    assert!(mgr.playing_ids().is_empty());

    // Waiting for audio unlock: loop survives past LATE_MS, one-shot expires.
    cmds.clear();
    mgr.on_spawn(&sound_entity("loop", &h, true, true), 0, &mut cmds);
    mgr.on_spawn(&sound_entity("once", &h, true, false), 0, &mut cmds);
    mgr.tick(0, 0.0, false, |_| Some(2.0), &mut cmds);
    assert!(mgr.playing_ids().is_empty());
    mgr.tick(60_000, 0.0, true, |_| Some(2.0), &mut cmds);
    assert_eq!(mgr.playing_ids(), vec!["loop"]);

    // Remote play event with at_s starts modulo duration.
    cmds.clear();
    let mut data = WorldScalars::new();
    data.insert("at_s".to_string(), WorldScalar::Number(5.0));
    mgr.on_event(
        &WorldEvent {
            name: "play".to_string(),
            id: Some("quiet".to_string()),
            other: None,
            peer_id: None,
            data: Some(data),
        },
        true,
        60_000,
        &mut cmds,
    );
    mgr.tick(60_000, 10.0, true, |_| Some(2.0), &mut cmds);
    assert!(cmds.iter().any(|c| matches!(
        c,
        SoundCommand::Start { id, offset_s, .. } if id == "quiet" && (*offset_s - 1.0).abs() < 1e-6
    )));
}

#[test]
fn sounds_update_remove_takeover_join_events_snapshot_limit_and_broken() {
    let h = hash_of(0xbb);
    let mut mgr = WorldSoundsManager::new();
    let mut cmds = Vec::new();

    // Update same asset emits UpdateParams without restart.
    let mut e = sound_entity("s", &h, true, true);
    mgr.on_spawn(&e, 0, &mut cmds);
    mgr.tick(0, 0.0, true, |_| Some(2.0), &mut cmds);
    cmds.clear();
    e.sound.as_mut().unwrap().volume = Some(0.1);
    mgr.on_update(
        &e,
        &WorldPatch {
            sound: PatchField::Set(e.sound.clone().unwrap()),
            ..Default::default()
        },
        0,
        &mut cmds,
    );
    assert_eq!(cmds.len(), 1);
    assert!(matches!(cmds[0], SoundCommand::UpdateParams { .. }));

    // Takeover batch skips non-looping autoplay.
    cmds.clear();
    mgr.on_reset(&mut cmds);
    mgr.on_physics();
    mgr.on_spawn(&sound_entity("once", &h, true, false), 0, &mut cmds);
    mgr.on_spawn(&sound_entity("loop", &h, true, true), 0, &mut cmds);
    mgr.end_batch();
    mgr.tick(0, 0.0, true, |_| Some(2.0), &mut cmds);
    assert_eq!(mgr.playing_ids(), vec!["loop"]);

    // After batch ends, normal spawn plays one-shot again.
    mgr.on_spawn(&sound_entity("new", &h, true, false), 0, &mut cmds);
    mgr.tick(0, 0.0, true, |_| Some(2.0), &mut cmds);
    assert_eq!(mgr.playing_ids(), vec!["loop", "new"]);

    // join_events + snapshot/restore.
    let mut j = WorldSoundsManager::new();
    cmds.clear();
    j.on_spawn(&sound_entity("stopped", &h, true, true), 0, &mut cmds);
    j.on_spawn(&sound_entity("started", &h, false, true), 0, &mut cmds);
    j.on_event(
        &WorldEvent {
            name: "stop".to_string(),
            id: Some("stopped".to_string()),
            other: None,
            peer_id: None,
            data: None,
        },
        false,
        0,
        &mut cmds,
    );
    j.on_event(
        &WorldEvent {
            name: "play".to_string(),
            id: Some("started".to_string()),
            other: None,
            peer_id: None,
            data: None,
        },
        false,
        0,
        &mut cmds,
    );
    j.tick(0, 0.0, true, |_| Some(2.0), &mut cmds);
    let events = j.join_events(5.0);
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].name, "play");
    assert_eq!(events[0].id.as_deref(), Some("started"));
    assert_eq!(events[1].name, "stop");
    assert_eq!(events[1].id.as_deref(), Some("stopped"));

    let snap = j.snapshot(5.0);
    assert_eq!(snap.len(), 1);
    assert!((snap[0].at_s - 5.0).abs() < 1e-6);
    cmds.clear();
    j.restore(&snap, 100, &mut cmds);
    j.tick(100, 10.0, true, |_| Some(2.0), &mut cmds);
    assert_eq!(j.playing_ids(), vec!["started"]);

    // MAX_PLAYING eviction.
    let mut cap = WorldSoundsManager::new();
    cmds.clear();
    for i in 0..20 {
        cap.on_spawn(&sound_entity(&format!("s{i}"), &h, true, true), 0, &mut cmds);
    }
    cap.tick(0, 0.0, true, |_| Some(2.0), &mut cmds);
    let ids = cap.playing_ids();
    assert_eq!(ids.len(), MAX_PLAYING);
    assert!(!ids.contains(&"s0".to_string()));

    // Broken asset stops users and stops requesting decode.
    cmds.clear();
    cap.mark_asset_broken(&h, &mut cmds);
    assert!(cap.playing_ids().is_empty());
}
