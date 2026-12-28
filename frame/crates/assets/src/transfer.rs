//! P2P asset transfer state machine matching `web/src/world/assets/assetTransfer.ts` and
//! `protocol/world.md` §7.
//!
//! Pure state machine (no I/O or async runtime assumptions): the caller drains outgoing
//! `WorldMessage`s and `TransferRequest`s, pumps binary chunks using `buffered_amount` /
//! `send_chunk`, and feeds back `complete_load`, `complete_accept`, and `complete_announce`.

use std::collections::{HashMap, HashSet, VecDeque};

use vr_lobby_proto::world::{
    decode_world_asset_chunk, encode_world_asset_chunk, WorldAssetMime, WorldMessage,
    WORLD_ASSET_CHUNK_HEADER_BYTES, WORLD_ASSET_MAX_BYTES,
};

/// Asked for at the same time; the peer sends one after the other.
pub const MAX_ASKED: usize = 2;
/// Requests from the peer queued here; it never has more than `MAX_ASKED` open.
pub const MAX_SERVING: usize = 16;
/// Hashes the peer was told are not here, so we can announce them if they arrive later.
pub const MAX_DENIED: usize = 256;
/// Fill `"world-assets"` up to here and refill after it drains to `ASSETS_LOW_WATER_BYTES`.
pub const ASSETS_HIGH_WATER_BYTES: usize = 131_072;
pub const ASSETS_LOW_WATER_BYTES: usize = 32_768;
/// Without a byte arriving for this long, in-flight requests are retried.
pub const ASSET_TIMEOUT_MS: u64 = 15_000;
/// After this many failures an asset is given up until the next connection.
pub const ASSET_MAX_ATTEMPTS: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AssetWantState {
    Waiting,
    Loading,
    Missing,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WantStatus {
    pub state: AssetWantState,
    pub received: usize,
    pub size: Option<usize>,
    pub problem: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcceptError {
    pub problem: String,
    pub retry: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TransferRequest {
    /// Load `(mime, bytes)` for the peer; feed result back to `complete_load`.
    Load { hash: String, connection: u64 },
    /// Verify and store a complete received asset; feed result back to `complete_accept`.
    Accept {
        hash: String,
        mime: WorldAssetMime,
        bytes: Vec<u8>,
        connection: u64,
    },
    /// A previously denied asset arrived locally; look up `(mime, size)` and call
    /// `complete_announce`.
    Announce { hash: String },
    /// State of a wanted asset changed.
    Changed { hash: String },
}

struct Want {
    gen: u64,
    state: AssetWantState,
    attempts: u32,
    since: u64,
    mime: Option<WorldAssetMime>,
    announced: Option<usize>,
    data: Option<Vec<u8>>,
    data_size: usize,
    received: usize,
    checking: bool,
    checking_connection: u64,
    problem: String,
}

impl Want {
    fn rewind(&mut self, state: AssetWantState, problem: impl Into<String>) {
        self.state = state;
        self.data = None;
        self.data_size = 0;
        self.received = 0;
        self.mime = None;
        self.announced = None;
        self.checking = false;
        self.problem = problem.into();
    }
}

struct OutgoingAsset {
    hash: String,
    hash_bytes: [u8; 32],
    mime: WorldAssetMime,
    bytes: Vec<u8>,
    offset: usize,
}

pub struct AssetTransfer {
    wants: HashMap<String, Want>,
    denied: HashSet<String>,
    outgoing: VecDeque<String>,
    current: Option<OutgoingAsset>,
    loading: bool,
    connection: u64,
    order: u64,
    next_gen: u64,
    progress_ms: u64,
    bytes_sent: u64,
    bytes_received: u64,
    out_messages: VecDeque<WorldMessage>,
    out_requests: VecDeque<TransferRequest>,
}

impl AssetTransfer {
    pub fn new(now_ms: u64) -> Self {
        Self {
            wants: HashMap::new(),
            denied: HashSet::new(),
            outgoing: VecDeque::new(),
            current: None,
            loading: false,
            connection: 0,
            order: 0,
            next_gen: 1,
            progress_ms: now_ms,
            bytes_sent: 0,
            bytes_received: 0,
            out_messages: VecDeque::new(),
            out_requests: VecDeque::new(),
        }
    }

    pub fn drain_messages(&mut self) -> Vec<WorldMessage> {
        self.out_messages.drain(..).collect()
    }

    pub fn drain_requests(&mut self) -> Vec<TransferRequest> {
        self.out_requests.drain(..).collect()
    }

    pub fn active(&self) -> bool {
        self.current.is_some()
            || !self.outgoing.is_empty()
            || self
                .wants
                .values()
                .any(|w| matches!(w.state, AssetWantState::Waiting | AssetWantState::Loading))
    }

    pub fn serving(&self) -> Vec<String> {
        self.outgoing.iter().cloned().collect()
    }

    pub fn resume(&mut self, hashes: &[String]) {
        for hash in hashes {
            self.on_need(hash);
        }
    }

    pub fn bytes_sent(&self) -> u64 {
        self.bytes_sent
    }

    pub fn bytes_received(&self) -> u64 {
        self.bytes_received
    }

    pub fn state_of(&self, hash: &str) -> Option<WantStatus> {
        let want = self.wants.get(hash)?;
        Some(WantStatus {
            state: want.state,
            received: want.received,
            size: want.data.as_ref().map(|_| want.data_size).or(want.announced),
            problem: want.problem.clone(),
        })
    }

    pub fn want(&mut self, hash: impl Into<String>, can_ask: bool, now_ms: u64) {
        let hash = hash.into();
        if self.wants.contains_key(&hash) {
            return;
        }
        self.order += 1;
        let gen = self.next_gen;
        self.next_gen += 1;
        self.wants.insert(
            hash,
            Want {
                gen,
                state: AssetWantState::Waiting,
                attempts: 0,
                since: self.order,
                mime: None,
                announced: None,
                data: None,
                data_size: 0,
                received: 0,
                checking: false,
                checking_connection: 0,
                problem: String::new(),
            },
        );
        self.ask(can_ask, now_ms);
    }

    pub fn forget(&mut self, hash: &str, can_ask: bool, now_ms: u64) {
        if self.wants.remove(hash).is_some() {
            self.ask(can_ask, now_ms);
        }
    }

    /// Marks an asset as now available locally: stops waiting for it and announces it if the peer
    /// previously asked for it and got `world_asset_none`.
    pub fn arrived(&mut self, hash: &str, can_ask: bool, now_ms: u64) {
        if self.wants.remove(hash).is_some() {
            self.ask(can_ask, now_ms);
        }
        if self.denied.remove(hash) && can_ask {
            self.out_requests.push_back(TransferRequest::Announce {
                hash: hash.to_string(),
            });
        }
    }

    pub fn complete_announce(&mut self, hash: &str, asset: Option<(WorldAssetMime, usize)>) {
        if let Some((mime, size)) = asset {
            if size > 0 && size <= WORLD_ASSET_MAX_BYTES as usize {
                self.out_messages.push_back(WorldMessage::WorldAssetMeta {
                    hash: hash.to_string(),
                    size: size as u32,
                    mime,
                });
            }
        }
    }

    pub fn handle_message(&mut self, msg: &WorldMessage, can_ask: bool, now_ms: u64) {
        match msg {
            WorldMessage::WorldAssetNeed { hash } => self.on_need(hash),
            WorldMessage::WorldAssetMeta { hash, size, mime } => {
                self.on_meta(hash, *size as usize, *mime, can_ask, now_ms);
            }
            WorldMessage::WorldAssetNone { hash } => {
                let should_mark_missing = self
                    .wants
                    .get(hash)
                    .is_some_and(|w| w.state == AssetWantState::Loading && !w.checking);
                if !should_mark_missing {
                    return;
                }
                if let Some(want) = self.wants.get_mut(hash) {
                    want.rewind(AssetWantState::Missing, "neither player has it");
                }
                self.out_requests.push_back(TransferRequest::Changed {
                    hash: hash.clone(),
                });
                self.ask(can_ask, now_ms);
            }
            _ => {}
        }
    }

    pub fn handle_chunk(&mut self, message: &[u8], can_ask: bool, now_ms: u64) {
        let Some(chunk) = decode_world_asset_chunk(message) else {
            return;
        };
        let hash = hex::encode(chunk.hash);
        let size = chunk.size as usize;
        let offset = chunk.offset as usize;
        let payload = chunk.payload;

        let mut size_mismatch = false;
        let mut ready_to_finish = false;

        {
            let Some(want) = self.wants.get_mut(&hash) else {
                return;
            };
            if want.state != AssetWantState::Loading || want.checking {
                return;
            }
            if offset == 0 {
                if want.announced.is_some_and(|a| a != size) {
                    size_mismatch = true;
                } else {
                    want.data = Some(Vec::with_capacity(size.min(64 * 1024)));
                    want.data_size = size;
                    want.received = 0;
                }
            }
            if !size_mismatch {
                let Some(data) = want.data.as_mut() else {
                    return;
                };
                if want.data_size != size || offset != want.received {
                    return;
                }
                data.extend_from_slice(&payload);
                want.received += payload.len();
                self.bytes_received += payload.len() as u64;
                self.progress_ms = now_ms;
                ready_to_finish = want.received >= want.data_size && want.mime.is_some();
            }
        }

        if size_mismatch {
            self.fail(
                &hash,
                "the friend's page sent another size than it announced",
                true,
                can_ask,
                now_ms,
            );
            return;
        }
        if ready_to_finish {
            self.finish(&hash);
        }
    }

    pub fn complete_load(
        &mut self,
        hash: &str,
        connection: u64,
        asset: Option<(WorldAssetMime, Vec<u8>)>,
    ) {
        if connection != self.connection {
            return;
        }
        self.loading = false;
        if self.outgoing.front().map(String::as_str) != Some(hash) {
            self.serve_next();
            return;
        }
        if let Some((mime, bytes)) = asset {
            if !bytes.is_empty() && bytes.len() <= WORLD_ASSET_MAX_BYTES as usize {
                if let Ok(raw) = hex::decode(hash) {
                    if let Ok(hash_bytes) = <[u8; 32]>::try_from(raw) {
                        self.current = Some(OutgoingAsset {
                            hash: hash.to_string(),
                            hash_bytes,
                            mime,
                            bytes,
                            offset: 0,
                        });
                        self.begin_current();
                        return;
                    }
                }
            }
        }
        self.outgoing.pop_front();
        if self.denied.len() < MAX_DENIED {
            self.denied.insert(hash.to_string());
        }
        self.out_messages.push_back(WorldMessage::WorldAssetNone {
            hash: hash.to_string(),
        });
        self.serve_next();
    }

    pub fn complete_accept(
        &mut self,
        hash: &str,
        connection: u64,
        verdict: Option<AcceptError>,
        can_ask: bool,
        now_ms: u64,
    ) {
        let valid = self
            .wants
            .get(hash)
            .is_some_and(|w| w.checking && w.checking_connection == connection);
        if !valid {
            return;
        }
        match verdict {
            Some(err) => {
                self.fail(
                    hash,
                    &err.problem,
                    err.retry && connection == self.connection,
                    can_ask,
                    now_ms,
                );
            }
            None => {
                self.wants.remove(hash);
                self.out_requests.push_back(TransferRequest::Changed {
                    hash: hash.to_string(),
                });
                self.ask(can_ask, now_ms);
            }
        }
    }

    /// Sends queued chunks until the channel reaches `ASSETS_HIGH_WATER_BYTES` or rejects a send.
    /// `buffered_amount` is the channel's current queued byte count; it is incremented locally for
    /// each accepted chunk (including its 44-byte header).
    pub fn pump(&mut self, mut buffered_amount: usize, mut send_chunk: impl FnMut(Vec<u8>) -> bool) {
        while let Some(cur) = self.current.as_mut() {
            if buffered_amount >= ASSETS_HIGH_WATER_BYTES {
                return;
            }
            let Ok(chunk) = encode_world_asset_chunk(&cur.hash_bytes, &cur.bytes, cur.offset as u32)
            else {
                self.outgoing.pop_front();
                self.current = None;
                self.serve_next();
                continue;
            };
            let chunk_len = chunk.len();
            let payload_len = chunk_len - WORLD_ASSET_CHUNK_HEADER_BYTES;
            if !send_chunk(chunk) {
                return;
            }
            buffered_amount = buffered_amount.saturating_add(chunk_len);
            cur.offset += payload_len;
            self.bytes_sent += payload_len as u64;
            if cur.offset >= cur.bytes.len() {
                self.outgoing.pop_front();
                self.current = None;
                self.serve_next();
            }
        }
    }

    pub fn drained(&mut self, buffered_amount: usize, send_chunk: impl FnMut(Vec<u8>) -> bool) {
        self.pump(buffered_amount, send_chunk);
    }

    pub fn opened(&mut self, can_ask: bool, now_ms: u64) {
        self.connection += 1;
        self.progress_ms = now_ms;
        for want in self.wants.values_mut() {
            if want.checking {
                continue;
            }
            want.attempts = 0;
            want.rewind(AssetWantState::Waiting, "");
        }
        self.ask(can_ask, now_ms);
    }

    pub fn closed(&mut self) {
        self.connection += 1;
        self.outgoing.clear();
        self.current = None;
        self.loading = false;
        self.denied.clear();
        for want in self.wants.values_mut() {
            if want.state == AssetWantState::Loading && !want.checking {
                want.rewind(AssetWantState::Waiting, "");
            }
        }
    }

    /// Periodic tick (about once per second while `active()`).
    pub fn poll(
        &mut self,
        can_ask: bool,
        now_ms: u64,
        buffered_amount: usize,
        send_chunk: impl FnMut(Vec<u8>) -> bool,
    ) {
        self.pump(buffered_amount, send_chunk);
        if now_ms.saturating_sub(self.progress_ms) >= ASSET_TIMEOUT_MS {
            self.progress_ms = now_ms;
            let timed_out: Vec<String> = self
                .wants
                .iter()
                .filter(|(_, w)| w.state == AssetWantState::Loading && !w.checking)
                .map(|(h, _)| h.clone())
                .collect();
            for hash in timed_out {
                self.give_up(&hash, "the friend's page did not send it", true);
            }
        }
        self.ask(can_ask, now_ms);
    }

    fn ask(&mut self, can_ask: bool, now_ms: u64) {
        if !can_ask {
            return;
        }
        let mut asked = self
            .wants
            .values()
            .filter(|w| w.state == AssetWantState::Loading)
            .count();
        while asked < MAX_ASKED {
            let next_hash = self
                .wants
                .iter()
                .filter(|(_, w)| w.state == AssetWantState::Waiting)
                .min_by_key(|(_, w)| (w.since, w.gen))
                .map(|(h, _)| h.clone());
            let Some(hash) = next_hash else {
                return;
            };
            if asked == 0 {
                self.progress_ms = now_ms;
            }
            if let Some(want) = self.wants.get_mut(&hash) {
                want.rewind(AssetWantState::Loading, "");
            }
            asked += 1;
            self.out_messages
                .push_back(WorldMessage::WorldAssetNeed { hash: hash.clone() });
            self.out_requests
                .push_back(TransferRequest::Changed { hash });
        }
    }

    fn give_up(&mut self, hash: &str, problem: &str, retry: bool) {
        self.order += 1;
        let next_order = self.order;
        let Some(want) = self.wants.get_mut(hash) else {
            return;
        };
        want.attempts += 1;
        let again = retry && want.attempts < ASSET_MAX_ATTEMPTS;
        want.rewind(
            if again {
                AssetWantState::Waiting
            } else {
                AssetWantState::Failed
            },
            problem,
        );
        want.since = next_order;
        if !again {
            log::warn!(
                "[world] Asset {}… could not be loaded: {problem}",
                &hash[..hash.len().min(12)]
            );
        }
        self.out_requests.push_back(TransferRequest::Changed {
            hash: hash.to_string(),
        });
    }

    fn fail(&mut self, hash: &str, problem: &str, retry: bool, can_ask: bool, now_ms: u64) {
        self.give_up(hash, problem, retry);
        self.ask(can_ask, now_ms);
    }

    fn finish(&mut self, hash: &str) {
        let req = {
            let Some(want) = self.wants.get_mut(hash) else {
                return;
            };
            if want.checking {
                return;
            }
            let Some(mime) = want.mime else {
                return;
            };
            if want.data.is_none() || want.received < want.data_size {
                return;
            }
            let bytes = want.data.take().unwrap_or_default();
            want.checking = true;
            want.checking_connection = self.connection;
            TransferRequest::Accept {
                hash: hash.to_string(),
                mime,
                bytes,
                connection: self.connection,
            }
        };
        self.out_requests.push_back(req);
    }

    fn on_meta(
        &mut self,
        hash: &str,
        size: usize,
        mime: WorldAssetMime,
        can_ask: bool,
        now_ms: u64,
    ) {
        let action = {
            let Some(want) = self.wants.get_mut(hash) else {
                return;
            };
            if want.checking {
                return;
            }
            if want.state == AssetWantState::Missing {
                want.state = AssetWantState::Waiting;
                1u8 // ask
            } else if want.state != AssetWantState::Loading {
                return;
            } else if want.data.is_some() && want.data_size != size {
                2u8 // fail mismatch
            } else {
                want.mime = Some(mime);
                want.announced = Some(size);
                self.progress_ms = now_ms;
                3u8 // maybe finish
            }
        };
        match action {
            1 => self.ask(can_ask, now_ms),
            2 => self.fail(
                hash,
                "the friend's page sent another size than it announced",
                true,
                can_ask,
                now_ms,
            ),
            3 => self.finish(hash),
            _ => {}
        }
    }

    fn begin_current(&mut self) {
        let Some(cur) = self.current.as_mut() else {
            return;
        };
        cur.offset = 0;
        self.denied.remove(&cur.hash);
        self.out_messages.push_back(WorldMessage::WorldAssetMeta {
            hash: cur.hash.clone(),
            size: cur.bytes.len() as u32,
            mime: cur.mime,
        });
    }

    fn serve_next(&mut self) {
        if self.current.is_some() || self.loading {
            return;
        }
        let Some(hash) = self.outgoing.front().cloned() else {
            return;
        };
        self.loading = true;
        self.out_requests.push_back(TransferRequest::Load {
            hash,
            connection: self.connection,
        });
    }

    fn on_need(&mut self, hash: &str) {
        if self.current.as_ref().is_some_and(|c| c.hash == hash) {
            self.begin_current();
            return;
        }
        if self.outgoing.iter().any(|h| h == hash) || self.outgoing.len() >= MAX_SERVING {
            return;
        }
        self.outgoing.push_back(hash.to_string());
        self.serve_next();
    }
}
