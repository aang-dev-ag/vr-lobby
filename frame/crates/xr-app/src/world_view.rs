//! Authoritative Agent World v1 state (`WorldStore` + `WorldRuntime` + `WorldInteract` +
//! `WorldSoundsManager`), dynamic PBR/GLB/textured rendering, entity label textures, and the
//! VR Fallback Notice Board (strictly for genuinely unknown future protocol extensions).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::f32::consts::TAU;

use anyhow::Result;
use ash::vk;
use glam::{Mat4, Quat, Vec3};
use serde_json::{json, Value};
use vr_lobby_assets::{AlphaMode, SoundCommand, WorldSoundsManager};
use vr_lobby_avatar::{srgb_hex_to_linear, PrimitiveKind, RenderPrimitive};
use vr_lobby_proto::ipc::{ProtocolNoticePayload, SoundIpcCmd};
use vr_lobby_proto::world::{
    decode_world_state_packet, default_world_physics, WorldAssetMime, WorldEntity, WorldEvent,
    WorldMessage, WorldPatch, WorldPhysics, WorldShape, WorldShapeKind,
};
use vr_lobby_proto::world_store::{WorldDelta, WorldStore, WorldSyncPayload};
use vr_lobby_rules::{
    table::validate_entity_spec, table::validate_patch, table::validate_physics_config,
    NoticeSource, RuleError, WorldChange, WorldNotice, WorldNoticeKind,
};
use vr_lobby_ui::{render_entity_label, ContentHash};
use vr_lobby_world::{available_engines, WorldInteract, WorldRuntime};

use crate::gpu_assets::{DynamicTexture, GpuAssets};
use crate::ui_text::{board_uv_rect, card_uv_rect, SignCardSpec, SignQuad, MAX_SIGN_CARDS};
use crate::vk_renderer::{PbrMeshDraw, TexturedQuadDraw, UnitMeshRanges};

const SOUND_PLAY_BANNER_MS: f64 = 4000.0;

struct EntityLabelCacheEntry {
    key_hash: u64,
    width_m: f32,
    height_m: f32,
    tex: DynamicTexture,
}

fn label_hash(text: &str, size_m: f32, color: &str) -> u64 {
    let mut h = ContentHash::new();
    h.write_str(text);
    h.write_f32(size_m);
    h.write_str(color);
    h.finish()
}

pub fn entity_from_validated_spec(spec: &Value) -> Result<WorldEntity, RuleError> {
    let mut obj = spec
        .as_object()
        .cloned()
        .ok_or_else(|| RuleError::invalid("spec must be an object"))?;
    obj.entry("nid".to_string()).or_insert_with(|| json!(0));
    obj.entry("creator".to_string()).or_insert_with(|| json!(0));
    obj.entry("owner".to_string()).or_insert_with(|| json!(0));
    obj.entry("pos".to_string())
        .or_insert_with(|| json!([0.0, 0.0, 0.0]));
    obj.entry("rot".to_string())
        .or_insert_with(|| json!([0.0, 0.0, 0.0, 1.0]));
    serde_json::from_value(Value::Object(obj))
        .map_err(|e| RuleError::invalid(format!("invalid entity spec: {e}")))
}

pub fn patch_from_validated(patch: &Value) -> Result<WorldPatch, RuleError> {
    serde_json::from_value(patch.clone())
        .map_err(|e| RuleError::invalid(format!("invalid entity patch: {e}")))
}

pub fn physics_from_validated(phys: &Value) -> Result<WorldPhysics, RuleError> {
    serde_json::from_value(phys.clone())
        .map_err(|e| RuleError::invalid(format!("invalid physics config: {e}")))
}

pub struct WorldViewState {
    pub store: WorldStore,
    pub runtime: WorldRuntime,
    pub interact: WorldInteract,
    pub sounds: WorldSoundsManager,
    pub peer_ready: bool,
    peer_engines: Option<Vec<String>>,
    pub active_rules: Vec<String>,
    sound_play_until_ms: BTreeMap<String, f64>,

    // Asset tracking
    pub asset_meta: BTreeMap<String, (u32, WorldAssetMime)>,
    pub ready_assets: BTreeMap<String, (String, WorldAssetMime)>,
    pub sound_durations: BTreeMap<String, f64>,
    pub failed_assets: BTreeSet<String>,
    requested_assets: BTreeSet<String>,
    wanted_assets_queue: Vec<String>,

    // Outbound queues drained by main loop
    outbound_ops: Vec<WorldMessage>,
    outbound_states: Vec<Vec<u8>>,
    outbound_sounds: Vec<SoundIpcCmd>,
    external_changes: Vec<WorldChange>,
    bridge_notices: Vec<WorldNotice>,

    // Dynamic entity label GPU textures
    label_cache: HashMap<String, EntityLabelCacheEntry>,

    // Notice board state (only for genuinely unknown future extensions or --demo-fallbacks)
    pub unknown_backdrop: Option<String>,
    protocol_notices: BTreeMap<String, ProtocolNoticePayload>,
    demo_mode: bool,
    demo_game_table_banner: bool,
}

impl WorldViewState {
    pub fn new(local_peer_id: u8) -> Self {
        let engines = available_engines();
        Self {
            store: WorldStore::new(local_peer_id, engines),
            runtime: WorldRuntime::new(local_peer_id, default_world_physics()),
            interact: WorldInteract::new(),
            sounds: WorldSoundsManager::new(),
            peer_ready: false,
            peer_engines: None,
            active_rules: Vec::new(),
            sound_play_until_ms: BTreeMap::new(),
            asset_meta: BTreeMap::new(),
            ready_assets: BTreeMap::new(),
            sound_durations: BTreeMap::new(),
            failed_assets: BTreeSet::new(),
            requested_assets: BTreeSet::new(),
            wanted_assets_queue: Vec::new(),
            outbound_ops: Vec::new(),
            outbound_states: Vec::new(),
            outbound_sounds: Vec::new(),
            external_changes: Vec::new(),
            bridge_notices: Vec::new(),
            label_cache: HashMap::new(),
            unknown_backdrop: None,
            protocol_notices: BTreeMap::new(),
            demo_mode: false,
            demo_game_table_banner: false,
        }
    }

    pub fn local_peer_id(&self) -> u8 {
        self.store.local_peer_id()
    }

    pub fn set_local_peer_id(&mut self, peer_id: u8) {
        if self.store.local_peer_id() == peer_id {
            return;
        }
        let physics = self.store.physics().clone();
        let entities: Vec<WorldEntity> = self.store.entities().cloned().collect();
        self.store = WorldStore::new(peer_id, available_engines());
        self.store.apply_local_outbound(&WorldMessage::WorldPhysics {
            rev: 1,
            physics: physics.clone(),
        });
        for e in &entities {
            self.store.apply_local_outbound(&WorldMessage::WorldSpawn {
                rev: 1,
                entity: e.clone(),
            });
        }
        self.runtime = WorldRuntime::new(peer_id, physics);
        self.runtime.sync_from_snapshot(self.store.physics(), entities);
        self.runtime.set_peer_engines(self.peer_engines.clone());
    }

    pub fn apply_sync(&mut self, sync: WorldSyncPayload, now_ms: u64) {
        self.peer_ready = sync.connected;
        self.peer_engines = sync.peer_engines.clone();
        self.active_rules = sync.active_rules;
        self.sound_play_until_ms.clear();

        let local_id = self.store.local_peer_id();
        let remote_id = if local_id == 0 { 1 } else { 0 };
        self.store = WorldStore::new(local_id, available_engines());
        if sync.connected {
            let _ = self.store.peer_opened();
            let _ = self.store.handle_message(WorldMessage::WorldHello {
                v: 1,
                peer_id: remote_id,
                engines: sync.peer_engines.clone().unwrap_or_default(),
                entities: sync.entities.len() as u16,
            });
            if !self.store.is_synced() {
                let _ = self.store.handle_message(WorldMessage::WorldJoin {
                    rev: 1,
                    physics: sync.physics.clone(),
                    entities: sync.entities.len() as u16,
                });
                for e in &sync.entities {
                    let _ = self.store.handle_message(WorldMessage::WorldSpawn {
                        rev: 2,
                        entity: e.clone(),
                    });
                }
            }
        } else {
            self.store.apply_local_outbound(&WorldMessage::WorldPhysics {
                rev: 1,
                physics: sync.physics.clone(),
            });
            for e in &sync.entities {
                self.store.apply_local_outbound(&WorldMessage::WorldSpawn {
                    rev: 1,
                    entity: e.clone(),
                });
            }
        }

        self.runtime.sync_from_snapshot(&sync.physics, sync.entities.clone());
        self.runtime.set_peer_engines(sync.peer_engines);
        self.runtime.set_can_send(sync.connected);

        let mut snd_cmds = Vec::new();
        self.sounds.on_reset(&mut snd_cmds);
        self.sounds.seed_entities(&sync.entities, now_ms);
        self.outbound_sounds.push(SoundIpcCmd::StopAll);
        self.translate_sound_commands(snd_cmds);

        self.external_changes.push(WorldChange::Reset { remote: true });
        for e in &sync.entities {
            self.track_entity_assets(e);
            self.external_changes
                .push(WorldChange::Spawn(Box::new(e.clone())));
        }
        self.sounds.end_batch();
    }

    pub fn apply_delta(&mut self, delta: WorldDelta, now_ms: f64) {
        let now_u64 = now_ms as u64;
        let next_rev = self.store.clock().saturating_add(1);
        match &delta {
            WorldDelta::Reset => {
                let _ = self
                    .store
                    .handle_message(WorldMessage::WorldReset { rev: next_rev });
                self.sound_play_until_ms.clear();
                self.external_changes.push(WorldChange::Reset { remote: true });
                self.bridge_notices.push(WorldNotice {
                    source: NoticeSource::Friend,
                    kind: WorldNoticeKind::Reset,
                });
            }
            WorldDelta::Physics(p) => {
                let _ = self.store.handle_message(WorldMessage::WorldPhysics {
                    rev: next_rev,
                    physics: p.clone(),
                });
                self.external_changes.push(WorldChange::Physics);
                self.bridge_notices.push(WorldNotice {
                    source: NoticeSource::Friend,
                    kind: WorldNoticeKind::Physics {
                        physics: Box::new(p.clone()),
                    },
                });
            }
            WorldDelta::Spawn(e) => {
                let _ = self.store.handle_message(WorldMessage::WorldSpawn {
                    rev: next_rev,
                    entity: e.clone(),
                });
                self.track_entity_assets(e);
                self.external_changes
                    .push(WorldChange::Spawn(Box::new(e.clone())));
                self.bridge_notices.push(WorldNotice {
                    source: NoticeSource::Friend,
                    kind: WorldNoticeKind::Spawn {
                        entity: Box::new(e.clone()),
                    },
                });
            }
            WorldDelta::Update { entity, patch } => {
                let _ = self.store.handle_message(WorldMessage::WorldUpdate {
                    rev: next_rev,
                    id: entity.id.clone(),
                    nid: entity.nid,
                    patch: patch.as_ref().clone(),
                });
                let moved = patch.pos.is_some() || patch.rot.is_some();
                self.track_entity_assets(entity);
                self.external_changes.push(WorldChange::Update {
                    entity: Box::new(entity.clone()),
                    moved,
                });
            }
            WorldDelta::Remove { id } => {
                let tags = self
                    .store
                    .get(id)
                    .and_then(|e| e.tags.clone())
                    .unwrap_or_default();
                let _ = self.store.handle_message(WorldMessage::WorldRemove {
                    rev: next_rev,
                    id: id.clone(),
                });
                self.sound_play_until_ms.remove(id);
                self.external_changes.push(WorldChange::Remove {
                    id: id.clone(),
                    tags,
                });
                self.bridge_notices.push(WorldNotice {
                    source: NoticeSource::Friend,
                    kind: WorldNoticeKind::Remove { id: id.clone() },
                });
            }
            WorldDelta::Owner { id, owner } => {
                if let Some(nid) = self.store.get(id).map(|e| e.nid) {
                    self.store.apply_local_outbound(&WorldMessage::WorldOwn {
                        id: id.clone(),
                        nid,
                        peer_id: *owner,
                        seq: next_rev,
                    });
                }
            }
            WorldDelta::Event(ev) => {
                if ev.name == "play" {
                    if let Some(ref id) = ev.id {
                        self.sound_play_until_ms
                            .insert(id.clone(), now_ms + SOUND_PLAY_BANNER_MS);
                    }
                }
                let _ = self.store.emit_local(ev.clone(), false);
                self.external_changes.push(WorldChange::Event {
                    event: ev.clone(),
                    remote: true,
                });
                self.bridge_notices.push(WorldNotice {
                    source: NoticeSource::Friend,
                    kind: WorldNoticeKind::Event {
                        event: Box::new(ev.clone()),
                    },
                });
            }
            WorldDelta::PeerEngines(pe) => {
                self.peer_engines = pe.clone();
                if let Some(ref engines) = pe {
                    let _ = self.store.handle_message(WorldMessage::WorldEngines {
                        engines: engines.clone(),
                    });
                }
            }
            WorldDelta::ActiveRules(r) => {
                self.active_rules = r.clone();
            }
            WorldDelta::AssetMeta { hash, size, mime } => {
                self.asset_meta.insert(hash.clone(), (*size, *mime));
            }
        }

        self.runtime.apply_delta(&delta, true);
        let mut snd_cmds = Vec::new();
        self.sounds.apply_delta(&delta, true, now_u64, &mut snd_cmds);
        self.translate_sound_commands(snd_cmds);
    }

    pub fn apply_state_raw(&mut self, recv_ms: u64, bytes: &[u8]) {
        if let Some(pkt) = decode_world_state_packet(bytes) {
            self.runtime.apply_remote_states(&pkt, recv_ms as f64);
        }
    }

    pub fn set_protocol_notice(&mut self, notice: ProtocolNoticePayload) {
        if notice.active {
            self.protocol_notices.insert(notice.key.clone(), notice);
        } else {
            self.protocol_notices.remove(&notice.key);
        }
    }

    pub fn on_sound_asset_ready(&mut self, hash: String, path: String, mime: WorldAssetMime, duration_s: f64) {
        self.ready_assets.insert(hash.clone(), (path.clone(), mime));
        self.sound_durations.insert(hash.clone(), duration_s.max(0.01));
        self.sounds.clear_asset_broken(&hash);
        self.outbound_sounds
            .push(SoundIpcCmd::LoadBuffer { hash, path, mime });
    }

    pub fn on_asset_failed(&mut self, hash: &str) {
        self.failed_assets.insert(hash.to_string());
        let mut snd_cmds = Vec::new();
        self.sounds.mark_asset_broken(hash, &mut snd_cmds);
        self.translate_sound_commands(snd_cmds);
    }

    pub fn live_asset_hashes(&self) -> HashSet<String> {
        let mut out = HashSet::new();
        for e in self.store.entities() {
            if let Some(ref m) = e.model {
                out.insert(m.asset.clone());
            }
            if let Some(ref mat) = e.material {
                if let Some(ref t) = mat.texture {
                    out.insert(t.clone());
                }
            }
            if let Some(ref s) = e.sound {
                out.insert(s.asset.clone());
            }
        }
        out
    }

    fn track_entity_assets(&mut self, entity: &WorldEntity) {
        for hash in [
            entity.model.as_ref().map(|m| m.asset.as_str()),
            entity
                .material
                .as_ref()
                .and_then(|m| m.texture.as_deref()),
            entity.sound.as_ref().map(|s| s.asset.as_str()),
        ]
        .into_iter()
        .flatten()
        {
            if !self.ready_assets.contains_key(hash)
                && !self.failed_assets.contains(hash)
                && self.requested_assets.insert(hash.to_string())
            {
                self.wanted_assets_queue.push(hash.to_string());
            }
        }
    }

    fn translate_sound_commands(&mut self, cmds: Vec<SoundCommand>) {
        for cmd in cmds {
            match cmd {
                SoundCommand::Start {
                    id,
                    asset,
                    offset_s,
                    looping,
                    volume,
                    ref_distance,
                } => {
                    let pos = self
                        .runtime
                        .pose(&id)
                        .map(|p| [p.pos[0] as f32, p.pos[1] as f32, p.pos[2] as f32])
                        .or_else(|| self.store.get(&id).map(|e| e.pos))
                        .unwrap_or([0.0; 3]);
                    self.outbound_sounds.push(SoundIpcCmd::Play {
                        id,
                        hash: asset,
                        pos,
                        volume,
                        looping,
                        ref_distance,
                        offset_sec: offset_s as f32,
                    });
                }
                SoundCommand::Stop { id } => {
                    self.outbound_sounds.push(SoundIpcCmd::Stop { id });
                }
                SoundCommand::RequestDecode { .. } | SoundCommand::UpdateParams { .. } => {}
            }
        }
    }

    // --- Local mutations (used by Bridge ops, RulesWorldBridge, and Lobby Drawer) ---

    pub fn local_spawn(
        &mut self,
        spec: &Value,
        source: NoticeSource,
        record_external: bool,
        now_ms: u64,
    ) -> Result<WorldEntity, RuleError> {
        let validated = validate_entity_spec(spec)?;
        let candidate = entity_from_validated_spec(&validated)?;
        let id = candidate.id.clone();
        let msg = self.store.spawn_local(candidate);
        let Some(entity) = self.store.get(&id).cloned() else {
            return Err(RuleError::exists(format!(
                "entity {id:?} already exists or room is full"
            )));
        };
        if let Some(m) = msg {
            self.outbound_ops.push(m);
        }
        self.runtime
            .apply_delta(&WorldDelta::Spawn(entity.clone()), false);
        let mut snd_cmds = Vec::new();
        self.sounds.on_spawn(&entity, now_ms, &mut snd_cmds);
        self.translate_sound_commands(snd_cmds);
        self.track_entity_assets(&entity);
        if record_external {
            self.external_changes
                .push(WorldChange::Spawn(Box::new(entity.clone())));
        }
        self.bridge_notices.push(WorldNotice {
            source,
            kind: WorldNoticeKind::Spawn {
                entity: Box::new(entity.clone()),
            },
        });
        Ok(entity)
    }

    pub fn local_update(
        &mut self,
        id: &str,
        patch_val: &Value,
        _source: NoticeSource,
        record_external: bool,
        now_ms: u64,
    ) -> Result<WorldEntity, RuleError> {
        if self.store.get(id).is_none() {
            return Err(RuleError::not_found(format!("there is no entity {id:?}")));
        }
        let validated = validate_patch(patch_val)?;
        let patch = patch_from_validated(&validated)?;
        let moved = patch.pos.is_some() || patch.rot.is_some();
        if let Some(m) = self.store.update_local(id, patch.clone()) {
            self.outbound_ops.push(m);
        }
        let entity = self.store.get(id).unwrap().clone();
        self.runtime.apply_delta(
            &WorldDelta::Update {
                entity: entity.clone(),
                patch: Box::new(patch.clone()),
            },
            false,
        );
        let mut snd_cmds = Vec::new();
        self.sounds.on_update(&entity, &patch, now_ms, &mut snd_cmds);
        self.translate_sound_commands(snd_cmds);
        self.track_entity_assets(&entity);
        if record_external {
            self.external_changes.push(WorldChange::Update {
                entity: Box::new(entity.clone()),
                moved,
            });
        }
        Ok(entity)
    }

    pub fn local_remove(
        &mut self,
        id: &str,
        source: NoticeSource,
        record_external: bool,
    ) -> bool {
        let Some(old) = self.store.get(id).cloned() else {
            return false;
        };
        if let Some(m) = self.store.remove_local(id) {
            self.outbound_ops.push(m);
        }
        self.runtime
            .apply_delta(&WorldDelta::Remove { id: id.to_string() }, false);
        let mut snd_cmds = Vec::new();
        self.sounds.on_remove(id, &mut snd_cmds);
        self.translate_sound_commands(snd_cmds);
        self.sound_play_until_ms.remove(id);
        if record_external {
            self.external_changes.push(WorldChange::Remove {
                id: id.to_string(),
                tags: old.tags.unwrap_or_default(),
            });
        }
        self.bridge_notices.push(WorldNotice {
            source,
            kind: WorldNoticeKind::Remove { id: id.to_string() },
        });
        true
    }

    pub fn end_sound_batch(&mut self) {
        self.sounds.end_batch();
    }

    pub fn local_clear(&mut self, source: NoticeSource, record_external: bool) -> usize {
        let count = self.store.len();
        if let Some(m) = self.store.clear_local() {
            self.outbound_ops.push(m);
        }
        self.runtime.apply_delta(&WorldDelta::Reset, false);
        let mut snd_cmds = Vec::new();
        self.sounds.on_reset(&mut snd_cmds);
        self.outbound_sounds.push(SoundIpcCmd::StopAll);
        self.translate_sound_commands(snd_cmds);
        self.sound_play_until_ms.clear();
        if record_external {
            self.external_changes
                .push(WorldChange::Reset { remote: false });
        }
        self.bridge_notices.push(WorldNotice {
            source,
            kind: WorldNoticeKind::Reset,
        });
        self.sounds.end_batch();
        count
    }

    pub fn local_set_physics(
        &mut self,
        phys_val: &Value,
        source: NoticeSource,
        record_external: bool,
    ) -> Result<WorldPhysics, RuleError> {
        let validated = validate_physics_config(phys_val)?;
        let phys = physics_from_validated(&validated)?;
        if let Some(m) = self.store.set_physics_local(phys.clone()) {
            self.outbound_ops.push(m);
        }
        self.runtime
            .apply_delta(&WorldDelta::Physics(phys.clone()), false);
        self.sounds.on_physics();
        if record_external {
            self.external_changes.push(WorldChange::Physics);
        }
        self.bridge_notices.push(WorldNotice {
            source,
            kind: WorldNoticeKind::Physics {
                physics: Box::new(phys.clone()),
            },
        });
        Ok(phys)
    }

    pub fn local_emit(
        &mut self,
        event: WorldEvent,
        forward: bool,
        record_external: bool,
        now_ms: u64,
    ) {
        if event.name == "play" {
            if let Some(ref id) = event.id {
                self.sound_play_until_ms
                    .insert(id.clone(), now_ms as f64 + SOUND_PLAY_BANNER_MS);
            }
        }
        if let Some(m) = self.store.emit_local(event.clone(), forward) {
            self.outbound_ops.push(m);
        }
        let mut snd_cmds = Vec::new();
        self.sounds.on_event(&event, false, now_ms, &mut snd_cmds);
        self.translate_sound_commands(snd_cmds);
        if record_external {
            self.external_changes.push(WorldChange::Event {
                event: event.clone(),
                remote: false,
            });
        }
        if event.name != "rules" {
            self.bridge_notices.push(WorldNotice {
                source: NoticeSource::Local,
                kind: WorldNoticeKind::Event {
                    event: Box::new(event),
                },
            });
        }
    }

    pub fn step(&mut self, dt_sec: f64, now_ms: f64) {
        self.interact.update(dt_sec, now_ms, &mut self.runtime);
        self.runtime.step(dt_sec, now_ms);

        let rt_out = self.runtime.drain_outputs();
        self.outbound_states.extend(rt_out.state_packets);
        for id in rt_out.claims {
            if let Some(m) = self.store.claim_local(&id) {
                self.outbound_ops.push(m);
            }
        }
        for ev in rt_out.events {
            if let Some(m) = self.store.emit_local(ev.event.clone(), ev.forward) {
                self.outbound_ops.push(m);
            }
            self.external_changes.push(WorldChange::Event {
                event: ev.event,
                remote: false,
            });
        }
        let playing: HashSet<String> = self.sounds.playing_ids().into_iter().collect();
        for p in rt_out.pose_updates {
            self.store.set_pose_local(&p.id, p.pos, p.rot);
            if playing.contains(&p.id) {
                self.outbound_sounds
                    .push(SoundIpcCmd::SetPose { id: p.id, pos: p.pos });
            }
        }
        for ev in self.interact.drain_events() {
            if let Some(m) = self.store.emit_local(ev.clone(), true) {
                self.outbound_ops.push(m);
            }
            self.external_changes.push(WorldChange::Event {
                event: ev,
                remote: false,
            });
        }

        let mut snd_cmds = Vec::new();
        let durations = &self.sound_durations;
        self.sounds.tick(
            now_ms as u64,
            now_ms / 1000.0,
            true,
            |hash| durations.get(hash).copied(),
            &mut snd_cmds,
        );
        self.translate_sound_commands(snd_cmds);
        self.sound_play_until_ms.retain(|_, &mut until| until > now_ms);
    }

    pub fn drain_outbound_ops(&mut self) -> Vec<WorldMessage> {
        std::mem::take(&mut self.outbound_ops)
    }

    pub fn drain_outbound_states(&mut self) -> Vec<Vec<u8>> {
        std::mem::take(&mut self.outbound_states)
    }

    pub fn drain_outbound_sounds(&mut self) -> Vec<SoundIpcCmd> {
        std::mem::take(&mut self.outbound_sounds)
    }

    pub fn drain_wanted_assets(&mut self) -> Vec<String> {
        std::mem::take(&mut self.wanted_assets_queue)
    }

    pub fn drain_external_changes(&mut self) -> Vec<WorldChange> {
        std::mem::take(&mut self.external_changes)
    }

    pub fn drain_bridge_notices(&mut self) -> Vec<WorldNotice> {
        std::mem::take(&mut self.bridge_notices)
    }

    pub fn load_demo_fallbacks(&mut self, now_ms: f64) {
        self.demo_mode = true;
        self.demo_game_table_banner = true;
        self.unknown_backdrop = Some("prism-waves".into());
        self.set_protocol_notice(ProtocolNoticePayload {
            key: "room_tool:demo_whiteboard".into(),
            active: true,
            title: "ROOM TOOL 'demo_whiteboard'".into(),
            detail: "DEMO - NOT IMPLEMENTED IN FRAME".into(),
        });
        let _ = now_ms;
    }

    pub fn needs_label_gpu_sync(&self) -> bool {
        let mut live = HashSet::new();
        for entity in self.store.entities() {
            let Some(ref l) = entity.label else { continue };
            if l.text.trim().is_empty() {
                continue;
            }
            live.insert(entity.id.as_str());
            let size = l.size.unwrap_or(0.08);
            let col = l.color.as_deref().unwrap_or("#eaf3fc");
            let h = label_hash(l.text.trim(), size, col);
            if self
                .label_cache
                .get(&entity.id)
                .is_none_or(|c| c.key_hash != h || c.tex.desc_set().is_none())
            {
                return true;
            }
        }
        self.label_cache.keys().any(|k| !live.contains(k.as_str()))
    }

    pub fn sync_label_textures(&mut self, assets: &GpuAssets) -> Result<()> {
        let live: HashSet<String> = self
            .store
            .entities()
            .filter(|e| e.label.as_ref().is_some_and(|l| !l.text.trim().is_empty()))
            .map(|e| e.id.clone())
            .collect();
        let stale: Vec<String> = self
            .label_cache
            .keys()
            .filter(|k| !live.contains(*k))
            .cloned()
            .collect();
        for id in stale {
            if let Some(mut old) = self.label_cache.remove(&id) {
                old.tex.destroy(assets);
            }
        }
        for entity in self.store.entities() {
            let Some(ref l) = entity.label else { continue };
            let text = l.text.trim();
            if text.is_empty() {
                continue;
            }
            let size = l.size.unwrap_or(0.08);
            let col = l.color.as_deref().unwrap_or("#eaf3fc");
            let h = label_hash(text, size, col);
            if self
                .label_cache
                .get(&entity.id)
                .is_some_and(|c| c.key_hash == h && c.tex.desc_set().is_some())
            {
                continue;
            }
            if let Some(surf) = render_entity_label(text, size, col)? {
                let entry = self
                    .label_cache
                    .entry(entity.id.clone())
                    .or_insert_with(|| EntityLabelCacheEntry {
                        key_hash: 0,
                        width_m: surf.width_m,
                        height_m: surf.height_m,
                        tex: DynamicTexture::new(),
                    });
                entry.tex.upload(assets, surf.width, surf.height, &surf.rgba8)?;
                entry.key_hash = h;
                entry.width_m = surf.width_m;
                entry.height_m = surf.height_m;
            }
        }
        Ok(())
    }

    pub fn destroy_labels(&mut self, assets: &GpuAssets) {
        for (_, mut e) in self.label_cache.drain() {
            e.tex.destroy(assets);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn build_frame_full(
        &self,
        viewer_pos: [f32; 3],
        label_eye: [f32; 3],
        hide_hover: bool,
        hide_notices: bool,
        gpu_assets: Option<&GpuAssets>,
        unit_vbo: Option<vk::Buffer>,
        unit_ranges: Option<UnitMeshRanges>,
        primitives: &mut Vec<RenderPrimitive>,
        pbr_draws: &mut Vec<PbrMeshDraw>,
        quads: &mut Vec<TexturedQuadDraw>,
        board_lines: &mut Vec<String>,
        cards: &mut Vec<SignCardSpec>,
        sign_quads: &mut Vec<SignQuad>,
    ) {
        board_lines.clear();
        cards.clear();
        sign_quads.clear();

        let viewer = Vec3::from_array(viewer_pos);
        let eye = Vec3::from_array(label_eye);
        let highlighted = self.interact.highlighted();

        for entity in self.store.entities() {
            let scale = entity.scale.unwrap_or(1.0);
            let (pos, rot) = match self.runtime.pose(&entity.id) {
                Some(p) => (
                    Vec3::new(p.pos[0] as f32, p.pos[1] as f32, p.pos[2] as f32),
                    Quat::from_xyzw(
                        p.rot[0] as f32,
                        p.rot[1] as f32,
                        p.rot[2] as f32,
                        p.rot[3] as f32,
                    )
                    .normalize(),
                ),
                None => (
                    Vec3::from_array(entity.pos),
                    Quat::from_xyzw(entity.rot[0], entity.rot[1], entity.rot[2], entity.rot[3])
                        .normalize(),
                ),
            };
            let hover_em = if !hide_hover && highlighted.contains(&entity.id) {
                [0.08, 0.24, 0.36, 0.0]
            } else {
                [0.0; 4]
            };

            let tex_hash = entity
                .material
                .as_ref()
                .and_then(|m| m.texture.as_deref());
            let world_tex = tex_hash.and_then(|h| gpu_assets.and_then(|a| a.world_textures.get(h)));

            let default_hex = if world_tex.is_some() { 0xffffff } else { 0xcccccc };
            let hex = entity
                .material
                .as_ref()
                .and_then(|m| m.color.as_deref())
                .and_then(parse_hex_rgb)
                .unwrap_or(default_hex);
            let alpha = entity
                .material
                .as_ref()
                .and_then(|m| m.opacity)
                .unwrap_or(1.0);
            let base_em = entity
                .material
                .as_ref()
                .and_then(|m| m.emissive.as_deref())
                .and_then(parse_hex_rgb)
                .map(|h| {
                    let c = srgb_hex_to_linear(h, 0.0);
                    [c[0], c[1], c[2], 0.0]
                })
                .unwrap_or([0.0; 4]);
            let emissive = [
                base_em[0] + hover_em[0],
                base_em[1] + hover_em[1],
                base_em[2] + hover_em[2],
                0.0,
            ];
            let metalness = entity
                .material
                .as_ref()
                .and_then(|m| m.metalness)
                .unwrap_or(0.0);
            let roughness = entity
                .material
                .as_ref()
                .and_then(|m| m.roughness)
                .unwrap_or(0.65);
            let base_col = srgb_hex_to_linear(hex, alpha);
            let alpha_blend = alpha < 0.995;

            let mut top_y = 0.22 * scale;
            let mut drew_model = false;

            // 1. Loaded GLB model.
            if let (Some(model_spec), Some(assets)) = (&entity.model, gpu_assets) {
                if let Some(gpu_model) = assets.world_models.get(&model_spec.asset) {
                    let m_scale = model_spec.scale.unwrap_or(1.0) * scale;
                    let m_off = Vec3::from_array(model_spec.offset.unwrap_or([0.0; 3])) * scale;
                    let entity_mat =
                        Mat4::from_scale_rotation_translation(Vec3::splat(m_scale), rot, pos + rot * m_off);
                    for node in &gpu_model.nodes {
                        let node_mat = entity_mat * node.transform;
                        for &pi in &node.primitives {
                            let prim = &gpu_model.primitives[pi];
                            let mat = prim.material.and_then(|mi| gpu_model.materials.get(mi));
                            let (base_c, tex_set, has_tex, met, rough, mat_em, alpha_mode, ds) =
                                match mat {
                                    Some(m) => {
                                        let tex = m
                                            .base_color_tex
                                            .and_then(|ti| gpu_model.textures.get(ti));
                                        let (set, has_t) = match tex {
                                            Some(t) => (t.desc_set, 1.0),
                                            None => (assets.white_set(), 0.0),
                                        };
                                        (
                                            m.base_color_factor,
                                            set,
                                            has_t,
                                            m.metallic,
                                            m.roughness,
                                            m.emissive,
                                            m.alpha_mode,
                                            m.double_sided,
                                        )
                                    }
                                    None => (
                                        [1.0; 4],
                                        assets.white_set(),
                                        0.0,
                                        0.0,
                                        0.65,
                                        [0.0; 3],
                                        AlphaMode::Opaque,
                                        false,
                                    ),
                                };
                            let (is_alpha, cutoff) = match alpha_mode {
                                AlphaMode::Opaque => (false, 0.0),
                                AlphaMode::Mask { cutoff } => (false, cutoff.max(0.01)),
                                AlphaMode::Blend => (true, 0.0),
                            };
                            pbr_draws.push(PbrMeshDraw {
                                model: node_mat,
                                vbo: prim.vbo,
                                ibo: Some(prim.ibo),
                                first_or_index_offset: 0,
                                count: prim.index_count,
                                tex_set,
                                base_color: base_c,
                                emissive: [
                                    mat_em[0] + hover_em[0],
                                    mat_em[1] + hover_em[1],
                                    mat_em[2] + hover_em[2],
                                    0.0,
                                ],
                                params: [met, rough, cutoff, has_tex],
                                alpha_blend: is_alpha,
                                double_sided: ds,
                            });
                        }
                    }
                    top_y = ((gpu_model.bounds_max[1] - gpu_model.bounds_min[1]).max(0.25))
                        * m_scale
                        * 0.55;
                    drew_model = true;
                }
            }

            // 2. Shape (textured via mesh_pbr or solid untextured via mesh).
            if !drew_model {
                if let Some(ref shape) = entity.shape {
                    if let (Some(tex), Some(vbo), Some(ranges)) = (world_tex, unit_vbo, unit_ranges) {
                        top_y = push_textured_world_shape(
                            pbr_draws,
                            vbo,
                            ranges,
                            shape,
                            pos,
                            rot,
                            scale,
                            base_col,
                            emissive,
                            metalness,
                            roughness,
                            tex.desc_set,
                            if tex.has_cutout_alpha && !alpha_blend { 0.5 } else { 0.0 },
                            alpha_blend,
                        );
                    } else {
                        top_y = push_world_shape(
                            primitives,
                            shape,
                            pos,
                            rot,
                            scale,
                            base_col,
                            emissive,
                            alpha_blend,
                        );
                    }
                } else if entity.model.is_some() {
                    // Subtle loading stand-in until background GLB parse finishes.
                    let sz = 0.24 * scale;
                    primitives.push(RenderPrimitive {
                        kind: PrimitiveKind::Box,
                        position: pos.to_array(),
                        rotation: rot.to_array(),
                        scale: [sz, sz, sz],
                        color: srgb_hex_to_linear(0x334155, 0.72),
                        emissive: hover_em,
                        alpha_blend: true,
                    });
                    top_y = sz * 0.5 + 0.04;
                } else if entity.sound.is_some() {
                    // Small subtle speaker marker for sound-only entities.
                    let sz = 0.14 * scale;
                    let active = self.sound_play_until_ms.contains_key(&entity.id);
                    primitives.push(RenderPrimitive {
                        kind: PrimitiveKind::Sphere,
                        position: pos.to_array(),
                        rotation: [0.0, 0.0, 0.0, 1.0],
                        scale: [sz, sz, sz],
                        color: srgb_hex_to_linear(if active { 0x38bdf8 } else { 0x475569 }, 0.8),
                        emissive: if active { [0.1, 0.3, 0.45, 0.0] } else { hover_em },
                        alpha_blend: true,
                    });
                    top_y = sz * 0.65;
                }
            }

            // 3. Crisp dynamic entity label texture.
            if entity.label.as_ref().is_some_and(|l| !l.text.trim().is_empty()) {
                if let Some(cache) = self.label_cache.get(&entity.id) {
                    if let Some(set) = cache.tex.desc_set() {
                        let lp = pos + Vec3::new(0.0, top_y + 0.08 + cache.height_m * 0.5, 0.0);
                        quads.push(TexturedQuadDraw {
                            model: Mat4::from_scale_rotation_translation(
                                Vec3::new(cache.width_m, cache.height_m, 1.0),
                                billboard_y(lp, eye),
                                lp,
                            ),
                            tex_set: set,
                            uv_rect: [0.0, 0.0, 1.0, 1.0],
                            tint: [1.0; 4],
                            depth_test: true,
                        });
                    }
                }
            }
        }

        if hide_notices {
            return;
        }

        // 4. Notice board ONLY for genuinely unknown future protocol extensions (or --demo-fallbacks).
        if self.demo_mode && self.demo_game_table_banner {
            board_lines.push("DEMO MODE - SYNTHETIC FALLBACK BANNER".into());
            if cards.len() < MAX_SIGN_CARDS {
                let slot = cards.len();
                cards.push(SignCardSpec {
                    text: "[DEMO] UNKNOWN PROTOCOL EXTENSION".into(),
                    amber: true,
                });
                let pos = Vec3::new(0.0, 1.35, -0.35);
                sign_quads.push(SignQuad {
                    position: pos.to_array(),
                    rotation: billboard_y(pos, viewer).to_array(),
                    width_m: 0.90,
                    height_m: 0.145,
                    uv_rect: card_uv_rect(slot),
                    tint: [1.0; 4],
                });
            }
        }
        if self.store.physics().engine != "none" {
            let eng = &self.store.physics().engine;
            let local_ok = available_engines().iter().any(|e| e == eng);
            let peer_ok = self
                .peer_engines
                .as_ref()
                .is_none_or(|pe| pe.iter().any(|e| e == eng));
            if !local_ok && !peer_ok {
                board_lines.push(format!(
                    "PHYSICS '{eng}' - NOT SUPPORTED ON EITHER PEER"
                ));
            }
        }
        if let Some(ref bad_bg) = self.unknown_backdrop {
            board_lines.push(format!("BACKDROP '{bad_bg}' - SHADER NOT IMPLEMENTED"));
        }
        for notice in self.protocol_notices.values() {
            board_lines.push(format!("{} - {}", notice.title, notice.detail));
        }
        if !board_lines.is_empty() {
            let bpos = Vec3::new(0.0, 2.38, -0.35);
            sign_quads.push(SignQuad {
                position: bpos.to_array(),
                rotation: billboard_y(bpos, viewer).to_array(),
                width_m: 1.85,
                height_m: 0.70,
                uv_rect: board_uv_rect(),
                tint: [1.0; 4],
            });
        }
    }
}

// Keep unused import suppression clean while ensuring vr_lobby_rules re-export stays valid.
#[allow(dead_code)]
fn _unused() {}

fn parse_hex_rgb(s: &str) -> Option<u32> {
    let hex = s.strip_prefix('#')?;
    if hex.len() != 6 {
        return None;
    }
    u32::from_str_radix(hex, 16).ok()
}

pub fn billboard_y(pos: Vec3, target: Vec3) -> Quat {
    let d = target - pos;
    if d.x.hypot(d.z) < 1e-4 {
        return Quat::IDENTITY;
    }
    Quat::from_rotation_y(d.x.atan2(d.z))
}

#[allow(clippy::too_many_arguments)]
fn push_textured_world_shape(
    out: &mut Vec<PbrMeshDraw>,
    vbo: ash::vk::Buffer,
    ranges: UnitMeshRanges,
    shape: &WorldShape,
    pos: Vec3,
    rot: Quat,
    scale: f32,
    base_color: [f32; 4],
    emissive: [f32; 4],
    metallic: f32,
    roughness: f32,
    tex_set: ash::vk::DescriptorSet,
    alpha_cutoff: f32,
    alpha_blend: bool,
) -> f32 {
    let s = &shape.size;
    let params = [metallic, roughness, alpha_cutoff, 1.0];
    let mut emit = |range: crate::vk_renderer::MeshRange, p: Vec3, r: Quat, sc: Vec3| {
        out.push(PbrMeshDraw {
            model: Mat4::from_scale_rotation_translation(sc, r, p),
            vbo,
            ibo: None,
            first_or_index_offset: range.first_vertex,
            count: range.vertex_count,
            tex_set,
            base_color,
            emissive,
            params,
            alpha_blend,
            double_sided: false,
        });
    };
    match shape.kind {
        WorldShapeKind::Box if s.len() == 3 => {
            let ext = Vec3::new(s[0] * scale, s[1] * scale, s[2] * scale);
            emit(ranges.box_range, pos, rot, ext);
            ext.y * 0.5
        }
        WorldShapeKind::Sphere if !s.is_empty() => {
            let d = s[0] * 2.0 * scale;
            emit(ranges.sphere_range, pos, rot, Vec3::splat(d));
            d * 0.5
        }
        WorldShapeKind::Cylinder if s.len() == 2 => {
            let d = s[0] * 2.0 * scale;
            let h = s[1] * scale;
            emit(ranges.cyl_range, pos, rot, Vec3::new(d, h, d));
            h * 0.5
        }
        WorldShapeKind::Cone if s.len() == 2 => {
            let d = s[0] * 2.0 * scale;
            let h = s[1] * scale;
            emit(ranges.cone_range, pos, rot, Vec3::new(d, h, d));
            h * 0.5
        }
        WorldShapeKind::Capsule if s.len() == 2 => {
            let r = s[0] * scale;
            let h = s[1] * scale;
            emit(ranges.capsule_range, pos, rot, Vec3::new(r * 4.0, h, r * 4.0));
            h * 0.5
        }
        WorldShapeKind::Torus if s.len() == 2 => {
            let r = s[0] * scale;
            let tube = s[1] * scale;
            emit(
                ranges.torus_range,
                pos,
                rot,
                Vec3::new(r * 2.0, tube / 0.15, r * 2.0),
            );
            tube
        }
        _ => 0.2 * scale,
    }
}

#[allow(clippy::too_many_arguments)]
fn push_world_shape(
    primitives: &mut Vec<RenderPrimitive>,
    shape: &WorldShape,
    pos: Vec3,
    rot: Quat,
    scale: f32,
    color: [f32; 4],
    emissive: [f32; 4],
    alpha_blend: bool,
) -> f32 {
    let s = &shape.size;
    match shape.kind {
        WorldShapeKind::Box if s.len() == 3 => {
            let ext = [s[0] * scale, s[1] * scale, s[2] * scale];
            primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Box,
                position: pos.to_array(),
                rotation: rot.to_array(),
                scale: ext,
                color,
                emissive,
                alpha_blend,
            });
            ext[1] * 0.5
        }
        WorldShapeKind::Sphere if !s.is_empty() => {
            let d = s[0] * 2.0 * scale;
            primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Sphere,
                position: pos.to_array(),
                rotation: rot.to_array(),
                scale: [d, d, d],
                color,
                emissive,
                alpha_blend,
            });
            d * 0.5
        }
        WorldShapeKind::Cylinder if s.len() == 2 => {
            let d = s[0] * 2.0 * scale;
            let h = s[1] * scale;
            primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Cylinder,
                position: pos.to_array(),
                rotation: rot.to_array(),
                scale: [d, h, d],
                color,
                emissive,
                alpha_blend,
            });
            h * 0.5
        }
        WorldShapeKind::Cone if s.len() == 2 => {
            let d = s[0] * 2.0 * scale;
            let h = s[1] * scale;
            primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Cone,
                position: pos.to_array(),
                rotation: rot.to_array(),
                scale: [d, h, d],
                color,
                emissive,
                alpha_blend,
            });
            h * 0.5
        }
        WorldShapeKind::Capsule if s.len() == 2 => {
            let r = s[0] * scale;
            let h = s[1] * scale;
            let mid_h = (h - 2.0 * r).max(0.0);
            if mid_h > 1e-4 {
                primitives.push(RenderPrimitive {
                    kind: PrimitiveKind::Cylinder,
                    position: pos.to_array(),
                    rotation: rot.to_array(),
                    scale: [r * 2.0, mid_h, r * 2.0],
                    color,
                    emissive,
                    alpha_blend,
                });
            }
            for sign in [-1.0f32, 1.0f32] {
                let cap_pos = pos + rot * Vec3::new(0.0, sign * mid_h * 0.5, 0.0);
                primitives.push(RenderPrimitive {
                    kind: PrimitiveKind::Sphere,
                    position: cap_pos.to_array(),
                    rotation: rot.to_array(),
                    scale: [r * 2.0, r * 2.0, r * 2.0],
                    color,
                    emissive,
                    alpha_blend,
                });
            }
            h * 0.5
        }
        WorldShapeKind::Torus if s.len() == 2 => {
            let r = s[0] * scale;
            let tube = s[1] * scale;
            let segs = 16usize;
            let seg_len = TAU * r / segs as f32 * 1.12;
            for i in 0..segs {
                let a = TAU * (i as f32 / segs as f32);
                let local_p = Vec3::new(a.cos() * r, 0.0, a.sin() * r);
                let tangent = Vec3::new(-a.sin(), 0.0, a.cos());
                let seg_rot = rot * Quat::from_rotation_arc(Vec3::Y, tangent);
                primitives.push(RenderPrimitive {
                    kind: PrimitiveKind::Cylinder,
                    position: (pos + rot * local_p).to_array(),
                    rotation: seg_rot.to_array(),
                    scale: [tube * 2.0, seg_len, tube * 2.0],
                    color,
                    emissive,
                    alpha_blend,
                });
            }
            tube
        }
        _ => 0.2 * scale,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vr_lobby_proto::world::{
        encode_world_state_packet, WorldBodyState, WorldModel, WorldShape, WorldSound,
        WorldStatePacket,
    };

    #[test]
    fn notice_board_only_shows_unknown_extensions_not_implemented_features() {
        let mut view = WorldViewState::new(0);
        // Spawn entities using models, textures, sounds, and grabbable — all now implemented!
        view.local_spawn(
            &json!({
                "id": "m1",
                "pos": [0.0, 1.0, 0.0],
                "model": { "asset": "a".repeat(64) },
                "grabbable": true,
            }),
            NoticeSource::Local,
            false,
            100,
        )
        .unwrap();
        view.local_spawn(
            &json!({
                "id": "t1",
                "pos": [0.5, 1.0, 0.0],
                "shape": { "kind": "box", "size": [0.2, 0.2, 0.2] },
                "material": { "texture": "b".repeat(64) },
                "sound": { "asset": "c".repeat(64) },
            }),
            NoticeSource::Local,
            false,
            100,
        )
        .unwrap();

        let mut prims = Vec::new();
        let mut pbr = Vec::new();
        let mut quads = Vec::new();
        let mut board = Vec::new();
        let mut cards = Vec::new();
        let mut sign_quads = Vec::new();
        view.build_frame_full(
            [0.0, 1.5, 2.0],
            [0.0, 1.5, 2.0],
            false,
            false,
            None,
            None,
            None,
            &mut prims,
            &mut pbr,
            &mut quads,
            &mut board,
            &mut cards,
            &mut sign_quads,
        );
        // Implemented features must NOT produce fallback notice board warnings!
        assert!(board.is_empty(), "expected empty notice board, got {board:?}");
        assert!(sign_quads.is_empty());

        // Unknown future extension MUST appear on the notice board.
        view.unknown_backdrop = Some("future-hyper-sky".into());
        view.set_protocol_notice(ProtocolNoticePayload {
            key: "room_tool:whiteboard".into(),
            active: true,
            title: "ROOM TOOL 'whiteboard'".into(),
            detail: "UNKNOWN EXTENSION".into(),
        });
        view.build_frame_full(
            [0.0, 1.5, 2.0],
            [0.0, 1.5, 2.0],
            false,
            false,
            None,
            None,
            None,
            &mut prims,
            &mut pbr,
            &mut quads,
            &mut board,
            &mut cards,
            &mut sign_quads,
        );
        assert!(board.iter().any(|l| l.contains("future-hyper-sky")));
        assert!(board.iter().any(|l| l.contains("whiteboard")));
        assert_eq!(sign_quads.len(), 1);
    }

    #[test]
    fn demo_fallbacks_flag_still_populates_board() {
        let mut view = WorldViewState::new(0);
        view.load_demo_fallbacks(1000.0);
        let mut prims = Vec::new();
        let mut pbr = Vec::new();
        let mut quads = Vec::new();
        let mut board = Vec::new();
        let mut cards = Vec::new();
        let mut sign_quads = Vec::new();
        view.build_frame_full(
            [0.0, 1.5, 2.0],
            [0.0, 1.5, 2.0],
            false,
            false,
            None,
            None,
            None,
            &mut prims,
            &mut pbr,
            &mut quads,
            &mut board,
            &mut cards,
            &mut sign_quads,
        );
        assert!(board.iter().any(|l| l.contains("prism-waves")));
        assert!(board.iter().any(|l| l.contains("demo_whiteboard")));
        assert_eq!(sign_quads.len(), 2);
    }

    #[test]
    fn body_state_playback_interpolates_remote_pose() {
        let mut view = WorldViewState::new(0);
        view.apply_sync(
            WorldSyncPayload {
                connected: true,
                physics: default_world_physics(),
                entities: vec![WorldEntity {
                    id: "box".into(),
                    nid: 32768,
                    creator: 1,
                    owner: 1,
                    pos: [0.0, 1.0, 0.0],
                    rot: [0.0, 0.0, 0.0, 1.0],
                    scale: None,
                    shape: Some(WorldShape {
                        kind: WorldShapeKind::Box,
                        size: vec![0.2, 0.2, 0.2],
                    }),
                    material: None,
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
                        asset: "b".repeat(64),
                        volume: None,
                        loop_sound: None,
                        autoplay: None,
                        ref_distance: None,
                    }),
                }],
                peer_engines: Some(vec!["none".into(), "simple".into()]),
                active_rules: vec![],
            },
            1000,
        );

        let p1 = encode_world_state_packet(&WorldStatePacket {
            peer_id: 1,
            seq: 1,
            bodies: vec![WorldBodyState {
                nid: 32768,
                pos: [0.0, 1.0, 0.0],
                rot: [0.0, 0.0, 0.0, 1.0],
                linvel: [0.0, 0.0, 0.0],
                sleeping: false,
            }],
        })
        .unwrap();
        let p2 = encode_world_state_packet(&WorldStatePacket {
            peer_id: 1,
            seq: 2,
            bodies: vec![WorldBodyState {
                nid: 32768,
                pos: [0.5, 1.0, 0.0],
                rot: [0.0, 0.0, 0.0, 1.0],
                linvel: [0.0, 0.0, 0.0],
                sleeping: false,
            }],
        })
        .unwrap();
        view.apply_state_raw(1000, &p1);
        view.apply_state_raw(1050, &p2);
        view.step(0.016, 1125.0); // render_t = 1025 -> halfway between 1000 and 1050
        let pos = view.runtime.pose("box").unwrap().pos;
        assert!((pos[0] - 0.25).abs() < 0.05, "expected ~0.25, got {}", pos[0]);
    }

    #[test]
    fn non_looping_autoplay_fires_after_apply_sync_and_end_sound_batch() {
        let hash = "d".repeat(64);
        let mut view = WorldViewState::new(0);
        view.on_sound_asset_ready(
            hash.clone(),
            "/tmp/chime.wav".into(),
            WorldAssetMime::AudioWav,
            1.0,
        );

        // apply_sync must end its reset batch so a later Physics + fresh spawn still plays.
        view.apply_sync(
            WorldSyncPayload {
                connected: true,
                physics: default_world_physics(),
                entities: vec![],
                peer_engines: None,
                active_rules: vec![],
            },
            1000,
        );
        view.apply_delta(WorldDelta::Physics(default_world_physics()), 1010.0);
        view.local_spawn(
            &json!({
                "id": "after_sync",
                "pos": [0.0, 1.0, 0.0],
                "sound": { "asset": hash, "autoplay": true, "loop": false },
            }),
            NoticeSource::Local,
            false,
            1020,
        )
        .unwrap();
        view.step(0.016, 1030.0);
        let cmds = view.drain_outbound_sounds();
        assert!(
            cmds.iter()
                .any(|c| matches!(c, SoundIpcCmd::Play { id, .. } if id == "after_sync")),
            "expected Play for after_sync, got {cmds:?}"
        );

        // Reset + Physics suppresses a takeover oneshot until end_sound_batch(), after which a fresh spawn plays.
        view.apply_delta(WorldDelta::Reset, 1100.0);
        view.apply_delta(WorldDelta::Physics(default_world_physics()), 1100.0);
        view.apply_delta(
            WorldDelta::Spawn(WorldEntity {
                id: "takeover_oneshot".into(),
                nid: 1,
                creator: 1,
                owner: 1,
                pos: [0.0, 1.0, 0.0],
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
                    asset: hash.clone(),
                    volume: None,
                    loop_sound: Some(false),
                    autoplay: Some(true),
                    ref_distance: None,
                }),
            }),
            1100.0,
        );
        view.end_sound_batch();
        view.local_spawn(
            &json!({
                "id": "fresh_spawn",
                "pos": [0.0, 1.0, 0.0],
                "sound": { "asset": hash, "autoplay": true, "loop": false },
            }),
            NoticeSource::Local,
            false,
            1110,
        )
        .unwrap();
        view.step(0.016, 1120.0);
        let cmds = view.drain_outbound_sounds();
        assert!(
            !cmds
                .iter()
                .any(|c| matches!(c, SoundIpcCmd::Play { id, .. } if id == "takeover_oneshot")),
            "takeover_oneshot should be suppressed during Reset+Physics batch, got {cmds:?}"
        );
        assert!(
            cmds.iter()
                .any(|c| matches!(c, SoundIpcCmd::Play { id, .. } if id == "fresh_spawn")),
            "expected Play for fresh_spawn after end_sound_batch(), got {cmds:?}"
        );
    }
}
