//! Normative Agent World v1 replication store (`protocol/world.md` §§3–5).
//! Matches `web/src/world/worldStore.ts`.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::world::{
    apply_world_patch, default_world_physics, is_valid_world_id, nid_range, PatchField,
    WorldAssetMime, WorldEntity, WorldEvent, WorldMessage, WorldPatch, WorldPhysics,
    WorldScalar, WORLD_MAX_ENTITIES, WORLD_MAX_ENTITIES_HELD, WORLD_MAX_REV, WORLD_MAX_REV_JUMP,
    WORLD_MAX_TOMBSTONES, WORLD_VERSION,
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stamp {
    pub rev: u32,
    pub peer: u8,
}

pub const NEVER_STAMP: Stamp = Stamp { rev: 0, peer: 0 };

#[inline]
pub fn stamp_beats(a: Stamp, b: Stamp) -> bool {
    a.rev > b.rev || (a.rev == b.rev && a.peer < b.peer)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
enum StampedKey {
    Pos,
    Rot,
    Scale,
    Shape,
    Material,
    Body,
    Grabbable,
    Label,
    Tags,
    Model,
    Sound,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct EntityStamps {
    spawn: Stamp,
    keys: BTreeMap<StampedKey, Stamp>,
}

impl EntityStamps {
    fn key_stamp(&self, key: StampedKey) -> Stamp {
        self.keys.get(&key).copied().unwrap_or(self.spawn)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum WorldDelta {
    Reset,
    Physics(WorldPhysics),
    Spawn(WorldEntity),
    Update {
        entity: WorldEntity,
        patch: Box<WorldPatch>,
    },
    Remove {
        id: String,
    },
    Owner {
        id: String,
        owner: u8,
    },
    Event(WorldEvent),
    PeerEngines(Option<Vec<String>>),
    ActiveRules(Vec<String>),
    AssetMeta {
        hash: String,
        size: u32,
        mime: WorldAssetMime,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorldSyncPayload {
    pub connected: bool,
    pub physics: WorldPhysics,
    pub entities: Vec<WorldEntity>,
    pub peer_engines: Option<Vec<String>>,
    pub active_rules: Vec<String>,
}

#[derive(Clone, Debug)]
struct HelloState {
    peer_id: u8,
    engines: Vec<String>,
    entities: u16,
}

#[derive(Clone, Debug)]
struct JoiningState {
    rev: u32,
    physics: WorldPhysics,
    expected: usize,
    spawns: Vec<(u32, WorldEntity)>,
}

#[derive(Clone, Debug, Default)]
struct LinkState {
    sent_entities: Option<u16>,
    peer: Option<HelloState>,
    joining: Option<JoiningState>,
    synced: bool,
}

/// Replicated Agent World state machine (used inside `vr-lobby-daemon`).
pub struct WorldStore {
    local_peer_id: u8,
    remote_peer_id: u8,
    engines: Vec<String>,
    nid_min: u16,
    nid_max: u16,
    next_nid: u16,
    by_id: BTreeMap<String, WorldEntity>,
    by_nid: BTreeMap<u16, String>,
    stamps: BTreeMap<String, EntityStamps>,
    own_seqs: BTreeMap<String, u32>,
    tombstones: Vec<(String, Stamp)>,
    clear_stamp: Stamp,
    physics_stamp: Stamp,
    clock: u32,
    physics: WorldPhysics,
    link: LinkState,
    active_rules: BTreeSet<String>,
}

impl WorldStore {
    pub fn new(local_peer_id: u8, engines: Vec<String>) -> Self {
        let (nid_min, nid_max) = nid_range(local_peer_id);
        Self {
            local_peer_id,
            remote_peer_id: if local_peer_id == 0 { 1 } else { 0 },
            engines,
            nid_min,
            nid_max,
            next_nid: nid_min,
            by_id: BTreeMap::new(),
            by_nid: BTreeMap::new(),
            stamps: BTreeMap::new(),
            own_seqs: BTreeMap::new(),
            tombstones: Vec::new(),
            clear_stamp: NEVER_STAMP,
            physics_stamp: NEVER_STAMP,
            clock: 0,
            physics: default_world_physics(),
            link: LinkState::default(),
            active_rules: BTreeSet::new(),
        }
    }

    pub fn local_peer_id(&self) -> u8 {
        self.local_peer_id
    }

    pub fn clock(&self) -> u32 {
        self.clock
    }

    pub fn len(&self) -> usize {
        self.by_id.len()
    }

    pub fn is_empty(&self) -> bool {
        self.by_id.is_empty()
    }

    pub fn physics(&self) -> &WorldPhysics {
        &self.physics
    }

    pub fn entities(&self) -> impl Iterator<Item = &WorldEntity> {
        self.by_id.values()
    }

    pub fn get(&self, id: &str) -> Option<&WorldEntity> {
        self.by_id.get(id)
    }

    pub fn get_by_nid(&self, nid: u16) -> Option<&WorldEntity> {
        self.by_nid.get(&nid).and_then(|id| self.by_id.get(id))
    }

    pub fn engines(&self) -> &[String] {
        &self.engines
    }

    pub fn set_engines(&mut self, engines: Vec<String>) -> Option<WorldMessage> {
        self.engines = engines.clone();
        self.link
            .synced
            .then_some(WorldMessage::WorldEngines { engines })
    }

    pub fn set_pose_local(&mut self, id: &str, pos: [f32; 3], rot: [f32; 4]) {
        if let Some(entity) = self.by_id.get_mut(id) {
            entity.pos = pos;
            entity.rot = rot;
        }
    }

    pub fn emit_local(&mut self, event: WorldEvent, forward: bool) -> Option<WorldMessage> {
        if event.name == "rules" {
            if let Some(ref data) = event.data {
                if data.len() == 2 {
                    if let (Some(WorldScalar::String(name)), Some(WorldScalar::Bool(on))) =
                        (data.get("name"), data.get("on"))
                    {
                        if is_valid_world_id(name) {
                            if *on {
                                if self.active_rules.len() < 8 || self.active_rules.contains(name) {
                                    self.active_rules.insert(name.clone());
                                }
                            } else {
                                self.active_rules.remove(name);
                            }
                        }
                    }
                }
            }
        }
        (forward && self.link.synced).then_some(WorldMessage::WorldEvent { event })
    }

    /// Mirrors an already-applied outbound message from `vr-lobby-xr`'s authoritative `WorldStore`
    /// into `vr-lobby-daemon`'s shadow store so reconnect snapshots stay accurate.
    pub fn apply_local_outbound(&mut self, msg: &WorldMessage) {
        match msg {
            WorldMessage::WorldEngines { engines } => {
                self.engines = engines.clone();
            }
            WorldMessage::WorldReset { rev } => {
                self.clock = self.clock.max(*rev);
                let stamp = Stamp {
                    rev: *rev,
                    peer: self.local_peer_id,
                };
                self.drop_all();
                self.set_clear_stamp(stamp);
            }
            WorldMessage::WorldSpawn { rev, entity } => {
                self.clock = self.clock.max(*rev);
                let stamp = Stamp {
                    rev: *rev,
                    peer: entity.creator,
                };
                self.put_entity(
                    entity.clone(),
                    EntityStamps {
                        spawn: stamp,
                        keys: BTreeMap::new(),
                    },
                );
            }
            WorldMessage::WorldUpdate {
                rev,
                id,
                nid,
                patch,
            } => {
                self.clock = self.clock.max(*rev);
                if self.by_id.get(id).is_some_and(|e| e.nid == *nid) {
                    if let Some(entity) = self.by_id.get_mut(id) {
                        apply_world_patch(entity, patch);
                    }
                    self.set_key_stamps(
                        id,
                        patch,
                        Stamp {
                            rev: *rev,
                            peer: self.local_peer_id,
                        },
                    );
                }
            }
            WorldMessage::WorldRemove { rev, id } => {
                self.clock = self.clock.max(*rev);
                self.drop_entity(id);
                self.bury(
                    id,
                    Stamp {
                        rev: *rev,
                        peer: self.local_peer_id,
                    },
                );
            }
            WorldMessage::WorldPhysics { rev, physics } => {
                self.clock = self.clock.max(*rev);
                self.physics_stamp = Stamp {
                    rev: *rev,
                    peer: self.local_peer_id,
                };
                self.physics = physics.clone();
            }
            WorldMessage::WorldOwn {
                id,
                nid,
                peer_id,
                seq,
            } => {
                if let Some(entity) = self.by_id.get_mut(id).filter(|e| e.nid == *nid) {
                    entity.owner = *peer_id;
                    self.own_seqs.insert(id.clone(), *seq);
                }
            }
            WorldMessage::WorldEvent { event } => {
                let _ = self.emit_local(event.clone(), false);
            }
            _ => {}
        }
    }

    pub fn peer_engines(&self) -> Option<&[String]> {
        self.link.peer.as_ref().map(|h| h.engines.as_slice())
    }

    pub fn active_rules(&self) -> Vec<String> {
        self.active_rules.iter().cloned().collect()
    }

    pub fn snapshot_sync_payload(&self, connected: bool) -> WorldSyncPayload {
        WorldSyncPayload {
            connected,
            physics: self.physics.clone(),
            entities: self.by_id.values().cloned().collect(),
            peer_engines: self.peer_engines().map(|e| e.to_vec()),
            active_rules: self.active_rules(),
        }
    }

    pub fn is_synced(&self) -> bool {
        self.link.synced
    }

    pub fn peer_opened(&mut self) -> Vec<WorldMessage> {
        if self.link.sent_entities.is_some() {
            return Vec::new();
        }
        let count = self.by_id.len() as u16;
        self.link.sent_entities = Some(count);
        let mut out = vec![WorldMessage::WorldHello {
            v: WORLD_VERSION,
            peer_id: self.local_peer_id,
            engines: self.engines.clone(),
            entities: count,
        }];
        self.settle(&mut out);
        out
    }

    pub fn peer_closed(&mut self) -> Vec<WorldDelta> {
        self.link = LinkState::default();
        self.active_rules.clear();
        let mut deltas = vec![
            WorldDelta::PeerEngines(None),
            WorldDelta::ActiveRules(Vec::new()),
        ];
        let local = self.local_peer_id;
        for entity in self.by_id.values_mut() {
            if entity.owner != local {
                entity.owner = local;
                deltas.push(WorldDelta::Owner {
                    id: entity.id.clone(),
                    owner: local,
                });
            }
        }
        deltas
    }

    pub fn handle_message(&mut self, msg: WorldMessage) -> (Vec<WorldMessage>, Vec<WorldDelta>) {
        let mut out = Vec::new();
        let mut deltas = Vec::new();
        self.apply_message(msg, &mut out, &mut deltas);
        (out, deltas)
    }

    fn apply_message(
        &mut self,
        msg: WorldMessage,
        out: &mut Vec<WorldMessage>,
        deltas: &mut Vec<WorldDelta>,
    ) {
        match &msg {
            WorldMessage::WorldHello {
                peer_id,
                engines,
                entities,
                ..
            } => {
                if *peer_id == self.local_peer_id || self.link.peer.is_some() {
                    return;
                }
                self.link.peer = Some(HelloState {
                    peer_id: *peer_id,
                    engines: engines.clone(),
                    entities: *entities,
                });
                deltas.push(WorldDelta::PeerEngines(Some(engines.clone())));
                self.settle(out);
                return;
            }
            WorldMessage::WorldEngines { engines } => {
                if let Some(ref mut peer) = self.link.peer {
                    peer.engines = engines.clone();
                    deltas.push(WorldDelta::PeerEngines(Some(engines.clone())));
                }
                return;
            }
            WorldMessage::WorldAssetNeed { hash } => {
                // Native Frame client does not host/serve world assets yet; answer cleanly.
                out.push(WorldMessage::WorldAssetNone { hash: hash.clone() });
                return;
            }
            WorldMessage::WorldAssetMeta { hash, size, mime } => {
                deltas.push(WorldDelta::AssetMeta {
                    hash: hash.clone(),
                    size: *size,
                    mime: *mime,
                });
                return;
            }
            WorldMessage::WorldAssetNone { .. }
            | WorldMessage::WorldScript { .. }
            | WorldMessage::WorldScriptEnd { .. }
            | WorldMessage::WorldTalk { .. } => {
                return;
            }
            _ => {}
        }

        if let Some(ref mut joining) = self.link.joining {
            if let WorldMessage::WorldSpawn { rev, entity } = msg {
                joining.spawns.push((rev, entity));
                if joining.spawns.len() >= joining.expected {
                    self.finish_join(deltas);
                }
                return;
            }
            // Any other message means an invalid spawn was dropped; commit what arrived first.
            self.finish_join(deltas);
        }

        match &msg {
            WorldMessage::WorldJoin { rev, .. } => {
                if *rev == WORLD_MAX_REV {
                    return;
                }
            }
            WorldMessage::WorldReset { rev }
            | WorldMessage::WorldSpawn { rev, .. }
            | WorldMessage::WorldUpdate { rev, .. }
            | WorldMessage::WorldRemove { rev, .. }
            | WorldMessage::WorldPhysics { rev, .. } => {
                if *rev > self.clock.saturating_add(WORLD_MAX_REV_JUMP) {
                    return;
                }
                self.clock = self.clock.max(*rev);
            }
            _ => {}
        }

        match msg {
            WorldMessage::WorldJoin {
                rev,
                physics,
                entities,
            } => {
                if self.link.sent_entities.is_none() || self.link.peer.is_none() {
                    return;
                }
                self.link.joining = Some(JoiningState {
                    rev,
                    physics,
                    expected: entities as usize,
                    spawns: Vec::new(),
                });
                if entities == 0 {
                    self.finish_join(deltas);
                }
            }
            WorldMessage::WorldReset { rev } => {
                self.on_clear(
                    Stamp {
                        rev,
                        peer: self.remote_peer_id,
                    },
                    deltas,
                );
            }
            WorldMessage::WorldSpawn { rev, entity } => {
                self.on_spawn(rev, entity, deltas);
            }
            WorldMessage::WorldUpdate {
                rev,
                id,
                nid,
                patch,
            } => {
                let Some(existing_nid) = self.by_id.get(&id).map(|e| e.nid) else {
                    return;
                };
                if existing_nid != nid {
                    return;
                }
                let stamp = Stamp {
                    rev,
                    peer: self.remote_peer_id,
                };
                let filtered = self.newer_part(&id, &patch, stamp);
                if filtered.is_empty() {
                    return;
                }
                let entity = self.by_id.get_mut(&id).unwrap();
                apply_world_patch(entity, &filtered);
                let entity_clone = entity.clone();
                self.set_key_stamps(&id, &filtered, stamp);
                deltas.push(WorldDelta::Update {
                    entity: entity_clone,
                    patch: Box::new(filtered),
                });
            }
            WorldMessage::WorldRemove { rev, id } => {
                let stamp = Stamp {
                    rev,
                    peer: self.remote_peer_id,
                };
                let baseline = self
                    .stamps
                    .get(&id)
                    .map(|s| s.spawn)
                    .or_else(|| self.tombstone(&id))
                    .unwrap_or(NEVER_STAMP);
                if !stamp_beats(stamp, baseline) {
                    return;
                }
                let existed = self.drop_entity(&id).is_some();
                if stamp_beats(stamp, self.clear_stamp) {
                    self.bury(&id, stamp);
                }
                if existed {
                    deltas.push(WorldDelta::Remove { id });
                }
            }
            WorldMessage::WorldPhysics { rev, physics } => {
                let stamp = Stamp {
                    rev,
                    peer: self.remote_peer_id,
                };
                if !stamp_beats(stamp, self.physics_stamp) {
                    return;
                }
                self.physics_stamp = stamp;
                self.physics = physics.clone();
                deltas.push(WorldDelta::Physics(physics));
            }
            WorldMessage::WorldOwn {
                id,
                nid,
                peer_id,
                seq,
            } => {
                let Some(owner) = self
                    .by_id
                    .get(&id)
                    .filter(|e| e.nid == nid)
                    .map(|e| e.owner)
                else {
                    return;
                };
                let cur_seq = self.own_seqs.get(&id).copied().unwrap_or(0);
                if seq < cur_seq || (seq == cur_seq && peer_id >= owner) {
                    return;
                }
                if seq > cur_seq.saturating_add(WORLD_MAX_REV_JUMP) {
                    return;
                }
                self.own_seqs.insert(id.clone(), seq);
                if owner != peer_id {
                    self.by_id.get_mut(&id).unwrap().owner = peer_id;
                    deltas.push(WorldDelta::Owner { id, owner: peer_id });
                }
            }
            WorldMessage::WorldEvent { event } => {
                if event.name == "rules" {
                    if let Some(ref data) = event.data {
                        if data.len() == 2 {
                            if let (
                                Some(WorldScalar::String(name)),
                                Some(WorldScalar::Bool(on)),
                            ) = (data.get("name"), data.get("on"))
                            {
                                if is_valid_world_id(name) {
                                    if *on {
                                        if self.active_rules.len() < 8
                                            || self.active_rules.contains(name)
                                        {
                                            self.active_rules.insert(name.clone());
                                        }
                                    } else {
                                        self.active_rules.remove(name);
                                    }
                                    deltas.push(WorldDelta::ActiveRules(self.active_rules()));
                                }
                            }
                        }
                    }
                }
                deltas.push(WorldDelta::Event(event));
            }
            _ => {}
        }
    }

    // --- Local mutations (used for convergence tests and future local tools) ---

    pub fn spawn_local(&mut self, mut entity: WorldEntity) -> Option<WorldMessage> {
        if self.by_id.contains_key(&entity.id) || self.by_id.len() >= WORLD_MAX_ENTITIES {
            return None;
        }
        entity.nid = self.allocate_nid();
        entity.creator = self.local_peer_id;
        entity.owner = self.local_peer_id;
        let rev = self.tick()?;
        let stamp = Stamp {
            rev,
            peer: self.local_peer_id,
        };
        self.put_entity(entity.clone(), EntityStamps { spawn: stamp, keys: BTreeMap::new() });
        self.link.synced.then_some(WorldMessage::WorldSpawn { rev, entity })
    }

    pub fn update_local(&mut self, id: &str, patch: WorldPatch) -> Option<WorldMessage> {
        let entity = self.by_id.get_mut(id)?;
        let nid = entity.nid;
        apply_world_patch(entity, &patch);
        let rev = self.tick()?;
        let stamp = Stamp {
            rev,
            peer: self.local_peer_id,
        };
        self.set_key_stamps(id, &patch, stamp);
        self.link.synced.then(|| WorldMessage::WorldUpdate {
            rev,
            id: id.to_string(),
            nid,
            patch,
        })
    }

    pub fn remove_local(&mut self, id: &str) -> Option<WorldMessage> {
        self.drop_entity(id)?;
        let rev = self.tick()?;
        let stamp = Stamp {
            rev,
            peer: self.local_peer_id,
        };
        self.bury(id, stamp);
        self.link.synced.then(|| WorldMessage::WorldRemove {
            rev,
            id: id.to_string(),
        })
    }

    pub fn clear_local(&mut self) -> Option<WorldMessage> {
        self.drop_all();
        let rev = self.tick()?;
        let stamp = Stamp {
            rev,
            peer: self.local_peer_id,
        };
        self.set_clear_stamp(stamp);
        self.link.synced.then_some(WorldMessage::WorldReset { rev })
    }

    pub fn set_physics_local(&mut self, physics: WorldPhysics) -> Option<WorldMessage> {
        let rev = self.tick()?;
        self.physics_stamp = Stamp {
            rev,
            peer: self.local_peer_id,
        };
        self.physics = physics.clone();
        self.link
            .synced
            .then_some(WorldMessage::WorldPhysics { rev, physics })
    }

    pub fn claim_local(&mut self, id: &str) -> Option<WorldMessage> {
        let entity = self.by_id.get_mut(id)?;
        let nid = entity.nid;
        let seq = self.own_seqs.get(id).copied().unwrap_or(0) + 1;
        self.own_seqs.insert(id.to_string(), seq);
        entity.owner = self.local_peer_id;
        self.link.synced.then(|| WorldMessage::WorldOwn {
            id: id.to_string(),
            nid,
            peer_id: self.local_peer_id,
            seq,
        })
    }

    // --- Internals ---

    fn tick(&mut self) -> Option<u32> {
        if self.clock == WORLD_MAX_REV {
            return None;
        }
        self.clock += 1;
        Some(self.clock)
    }

    fn allocate_nid(&mut self) -> u16 {
        loop {
            let nid = self.next_nid;
            self.next_nid = if nid == self.nid_max {
                self.nid_min
            } else {
                nid + 1
            };
            if !self.by_nid.contains_key(&nid) {
                return nid;
            }
        }
    }

    fn put_entity(&mut self, entity: WorldEntity, stamps: EntityStamps) {
        let id = entity.id.clone();
        let nid = entity.nid;
        if nid >= self.next_nid && nid <= self.nid_max {
            self.next_nid = if nid == self.nid_max {
                self.nid_min
            } else {
                nid + 1
            };
        }
        self.tombstones.retain(|(tid, _)| tid != &id);
        self.by_nid.insert(nid, id.clone());
        self.by_id.insert(id.clone(), entity);
        self.stamps.insert(id, stamps);
    }

    fn drop_entity(&mut self, id: &str) -> Option<WorldEntity> {
        let entity = self.by_id.remove(id)?;
        self.by_nid.remove(&entity.nid);
        self.stamps.remove(id);
        self.own_seqs.remove(id);
        Some(entity)
    }

    fn drop_all(&mut self) {
        self.by_id.clear();
        self.by_nid.clear();
        self.stamps.clear();
        self.own_seqs.clear();
    }

    fn tombstone(&self, id: &str) -> Option<Stamp> {
        self.tombstones
            .iter()
            .find(|(tid, _)| tid == id)
            .map(|(_, s)| *s)
    }

    fn bury(&mut self, id: &str, stamp: Stamp) {
        self.tombstones.retain(|(tid, _)| tid != id);
        self.tombstones.push((id.to_string(), stamp));
        if self.tombstones.len() > WORLD_MAX_TOMBSTONES {
            self.tombstones.remove(0);
        }
    }

    fn set_clear_stamp(&mut self, stamp: Stamp) {
        self.clear_stamp = stamp;
        self.tombstones.retain(|(_, s)| !stamp_beats(stamp, *s));
    }

    fn set_key_stamps(&mut self, id: &str, patch: &WorldPatch, stamp: Stamp) {
        let Some(es) = self.stamps.get_mut(id) else {
            return;
        };
        if patch.pos.is_some() {
            es.keys.insert(StampedKey::Pos, stamp);
        }
        if patch.rot.is_some() {
            es.keys.insert(StampedKey::Rot, stamp);
        }
        if !patch.scale.is_absent() {
            es.keys.insert(StampedKey::Scale, stamp);
        }
        if !patch.shape.is_absent() {
            es.keys.insert(StampedKey::Shape, stamp);
        }
        if !patch.material.is_absent() {
            es.keys.insert(StampedKey::Material, stamp);
        }
        if !patch.body.is_absent() {
            es.keys.insert(StampedKey::Body, stamp);
        }
        if !patch.grabbable.is_absent() {
            es.keys.insert(StampedKey::Grabbable, stamp);
        }
        if !patch.label.is_absent() {
            es.keys.insert(StampedKey::Label, stamp);
        }
        if !patch.tags.is_absent() {
            es.keys.insert(StampedKey::Tags, stamp);
        }
        if !patch.model.is_absent() {
            es.keys.insert(StampedKey::Model, stamp);
        }
        if !patch.sound.is_absent() {
            es.keys.insert(StampedKey::Sound, stamp);
        }
    }

    fn newer_part(&self, id: &str, patch: &WorldPatch, stamp: Stamp) -> WorldPatch {
        let es = &self.stamps[id];
        let newer = |k: StampedKey| stamp_beats(stamp, es.key_stamp(k));
        WorldPatch {
            pos: patch.pos.filter(|_| newer(StampedKey::Pos)),
            rot: patch.rot.filter(|_| newer(StampedKey::Rot)),
            scale: if !patch.scale.is_absent() && newer(StampedKey::Scale) {
                patch.scale.clone()
            } else {
                PatchField::Absent
            },
            shape: if !patch.shape.is_absent() && newer(StampedKey::Shape) {
                patch.shape.clone()
            } else {
                PatchField::Absent
            },
            material: if !patch.material.is_absent() && newer(StampedKey::Material) {
                patch.material.clone()
            } else {
                PatchField::Absent
            },
            body: if !patch.body.is_absent() && newer(StampedKey::Body) {
                patch.body.clone()
            } else {
                PatchField::Absent
            },
            grabbable: if !patch.grabbable.is_absent() && newer(StampedKey::Grabbable) {
                patch.grabbable.clone()
            } else {
                PatchField::Absent
            },
            label: if !patch.label.is_absent() && newer(StampedKey::Label) {
                patch.label.clone()
            } else {
                PatchField::Absent
            },
            tags: if !patch.tags.is_absent() && newer(StampedKey::Tags) {
                patch.tags.clone()
            } else {
                PatchField::Absent
            },
            model: if !patch.model.is_absent() && newer(StampedKey::Model) {
                patch.model.clone()
            } else {
                PatchField::Absent
            },
            sound: if !patch.sound.is_absent() && newer(StampedKey::Sound) {
                patch.sound.clone()
            } else {
                PatchField::Absent
            },
            linvel: patch.linvel.filter(|_| newer(StampedKey::Pos)),
            angvel: patch.angvel.filter(|_| newer(StampedKey::Rot)),
        }
    }

    fn settle(&mut self, out: &mut Vec<WorldMessage>) {
        let (Some(sent), Some(ref peer)) = (self.link.sent_entities, &self.link.peer) else {
            return;
        };
        let is_host = self.local_peer_id < peer.peer_id;
        let (host_count, guest_count) = if is_host {
            (sent, peer.entities)
        } else {
            (peer.entities, sent)
        };
        let host_wins = host_count > 0 || guest_count == 0;
        self.link.synced = is_host == host_wins;
        if !self.link.synced {
            return;
        }
        if self.clock > WORLD_MAX_REV / 2 {
            self.clock = 0;
        }
        let rev = self.tick().unwrap_or(1);
        let spawn_rev = self.tick().unwrap_or(2);
        let join_stamp = Stamp {
            rev,
            peer: self.local_peer_id,
        };
        self.tombstones.clear();
        self.clear_stamp = join_stamp;
        self.physics_stamp = join_stamp;
        self.own_seqs.clear();
        out.push(WorldMessage::WorldJoin {
            rev,
            physics: self.physics.clone(),
            entities: self.by_id.len() as u16,
        });
        let ids: Vec<String> = self.by_id.keys().cloned().collect();
        for id in ids {
            let entity = self.by_id[&id].clone();
            self.stamps.insert(
                id,
                EntityStamps {
                    spawn: Stamp {
                        rev: spawn_rev,
                        peer: entity.creator,
                    },
                    keys: BTreeMap::new(),
                },
            );
            out.push(WorldMessage::WorldSpawn {
                rev: spawn_rev,
                entity,
            });
        }
    }

    fn finish_join(&mut self, deltas: &mut Vec<WorldDelta>) {
        let Some(joining) = self.link.joining.take() else {
            return;
        };
        self.link.synced = true;
        self.drop_all();
        let join_stamp = Stamp {
            rev: joining.rev,
            peer: self.remote_peer_id,
        };
        self.tombstones.clear();
        self.clear_stamp = join_stamp;
        self.physics_stamp = join_stamp;
        self.clock = joining.rev.saturating_add(1);
        self.physics = joining.physics.clone();
        deltas.push(WorldDelta::Reset);
        deltas.push(WorldDelta::Physics(joining.physics));
        for (rev, entity) in joining.spawns {
            let creator = entity.creator;
            self.put_entity(
                entity.clone(),
                EntityStamps {
                    spawn: Stamp { rev, peer: creator },
                    keys: BTreeMap::new(),
                },
            );
            deltas.push(WorldDelta::Spawn(entity));
        }
    }

    fn on_spawn(&mut self, rev: u32, entity: WorldEntity, deltas: &mut Vec<WorldDelta>) {
        let stamp = Stamp {
            rev,
            peer: entity.creator,
        };
        let tomb = self.tombstone(&entity.id).unwrap_or(NEVER_STAMP);
        if !stamp_beats(stamp, self.clear_stamp) || !stamp_beats(stamp, tomb) {
            return;
        }
        let existing_spawn = self.stamps.get(&entity.id).map(|s| s.spawn);
        if let Some(es) = existing_spawn {
            if !stamp_beats(stamp, es) {
                return;
            }
        }
        if let Some(other_id) = self.by_nid.get(&entity.nid) {
            if other_id != &entity.id {
                return;
            }
        }
        if existing_spawn.is_none() && self.by_id.len() >= WORLD_MAX_ENTITIES_HELD {
            return;
        }
        if existing_spawn.is_some() {
            self.drop_entity(&entity.id);
            deltas.push(WorldDelta::Remove {
                id: entity.id.clone(),
            });
        }
        self.put_entity(
            entity.clone(),
            EntityStamps {
                spawn: stamp,
                keys: BTreeMap::new(),
            },
        );
        deltas.push(WorldDelta::Spawn(entity));
    }

    fn on_clear(&mut self, stamp: Stamp, deltas: &mut Vec<WorldDelta>) {
        if !stamp_beats(stamp, self.clear_stamp) {
            return;
        }
        self.set_clear_stamp(stamp);
        let cleared: Vec<String> = self
            .by_id
            .keys()
            .filter(|id| {
                self.stamps
                    .get(*id)
                    .is_some_and(|s| stamp_beats(stamp, s.spawn))
            })
            .cloned()
            .collect();
        if cleared.len() == self.by_id.len() {
            self.drop_all();
            deltas.push(WorldDelta::Reset);
        } else {
            for id in cleared {
                self.drop_entity(&id);
                deltas.push(WorldDelta::Remove { id });
            }
        }
    }
}
