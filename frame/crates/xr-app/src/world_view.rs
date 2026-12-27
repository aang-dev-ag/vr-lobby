//! Mirrored Agent World renderer, smooth body-state pose playback, and
//! user-visible VR fallback placeholders & notice tracker for unsupported features.

use std::collections::{BTreeMap, VecDeque};
use std::f32::consts::TAU;

use glam::{Quat, Vec3};
use vr_lobby_avatar::{srgb_hex_to_linear, PrimitiveKind, RenderPrimitive};
use vr_lobby_proto::ipc::ProtocolNoticePayload;
use vr_lobby_proto::world::{
    default_world_physics, decode_world_state_packet, apply_world_patch, WorldBodyState,
    WorldEntity, WorldPhysics, WorldShapeKind,
};
use vr_lobby_proto::world_store::{WorldDelta, WorldSyncPayload};
use vr_lobby_proto::is_newer_seq;

use crate::ui_text::{board_uv_rect, card_uv_rect, SignCardSpec, SignQuad, MAX_SIGN_CARDS};

const PLAYBACK_DELAY_MS: f64 = 100.0;
const EXTRAPOLATE_MS: f64 = 100.0;
const SNAP_M: f32 = 1.0;
const SEQ_RESET_MS: f64 = 1000.0;
const STATE_INTERVAL_MS: f64 = 1000.0 / 30.0;
const SOUND_PLAY_BANNER_MS: f64 = 4000.0;
const POSE_BUFFER_CAP: usize = 16;

// Matches web/src/games/gameDesk.ts.
const DESK_TOP_Y: f32 = 0.92;
const DESK_CENTER_Z: f32 = 1.2;
const DESK_WIDTH: f32 = 2.3;
const DESK_DEPTH: f32 = 0.72;

#[derive(Clone, Debug)]
struct PoseSample {
    time_ms: f64,
    pos: Vec3,
    rot: Quat,
    linvel: Vec3,
    sleeping: bool,
}

#[derive(Default)]
struct BodyPlayback {
    samples: VecDeque<PoseSample>,
    last_seq: Option<u16>,
    last_heard_ms: f64,
    pos: Vec3,
    rot: Quat,
}

impl BodyPlayback {
    fn new(pos: [f32; 3], rot: [f32; 4]) -> Self {
        Self {
            samples: VecDeque::with_capacity(POSE_BUFFER_CAP),
            last_seq: None,
            last_heard_ms: 0.0,
            pos: Vec3::from_array(pos),
            rot: Quat::from_xyzw(rot[0], rot[1], rot[2], rot[3]).normalize(),
        }
    }

    fn set_static(&mut self, pos: [f32; 3], rot: [f32; 4]) {
        self.samples.clear();
        self.pos = Vec3::from_array(pos);
        self.rot = Quat::from_xyzw(rot[0], rot[1], rot[2], rot[3]).normalize();
    }

    fn push(&mut self, seq: u16, now_ms: f64, state: &WorldBodyState) {
        if now_ms - self.last_heard_ms < SEQ_RESET_MS {
            if let Some(prev) = self.last_seq {
                if !is_newer_seq(seq, prev) {
                    return;
                }
            }
        }
        self.last_seq = Some(seq);
        self.last_heard_ms = now_ms;

        if self.samples.is_empty() {
            self.samples.push_back(PoseSample {
                time_ms: now_ms - STATE_INTERVAL_MS,
                pos: self.pos,
                rot: self.rot,
                linvel: Vec3::ZERO,
                sleeping: false,
            });
        }
        let mut t = now_ms;
        if let Some(last) = self.samples.back_mut() {
            if t - last.time_ms > PLAYBACK_DELAY_MS * 1.5 {
                last.time_ms = t - STATE_INTERVAL_MS;
            }
            t = t.max(last.time_ms + 1.0);
        }
        if self.samples.len() >= POSE_BUFFER_CAP {
            self.samples.pop_front();
        }
        self.samples.push_back(PoseSample {
            time_ms: t,
            pos: Vec3::from_array(state.pos),
            rot: Quat::from_xyzw(state.rot[0], state.rot[1], state.rot[2], state.rot[3]).normalize(),
            linvel: Vec3::from_array(state.linvel),
            sleeping: state.sleeping,
        });
    }

    fn sample(&mut self, now_ms: f64) {
        if self.samples.is_empty() {
            return;
        }
        let render_t = now_ms - PLAYBACK_DELAY_MS;
        let mut idx = self.samples.len() - 1;
        while idx > 0 && self.samples[idx].time_ms > render_t {
            idx -= 1;
        }
        let a = &self.samples[idx];
        if idx + 1 >= self.samples.len() || render_t <= a.time_ms {
            let past = if a.sleeping {
                0.0
            } else {
                (render_t - a.time_ms).max(0.0)
            };
            let ahead = past.min(EXTRAPOLATE_MS) as f32 / 1000.0;
            self.pos = a.pos + a.linvel * ahead;
            self.rot = a.rot;
            return;
        }
        let b = &self.samples[idx + 1];
        if a.pos.distance(b.pos) > SNAP_M {
            self.pos = b.pos;
            self.rot = b.rot;
            return;
        }
        let span = (b.time_ms - a.time_ms).max(1.0);
        let frac = ((render_t - a.time_ms) / span).clamp(0.0, 1.0) as f32;
        self.pos = a.pos.lerp(b.pos, frac);
        self.rot = a.rot.slerp(b.rot, frac);
    }
}

pub struct WorldViewState {
    local_peer_id: u8,
    connected: bool,
    physics: WorldPhysics,
    peer_engines: Option<Vec<String>>,
    active_rules: Vec<String>,
    entities: BTreeMap<String, WorldEntity>,
    by_nid: BTreeMap<u16, String>,
    playbacks: BTreeMap<String, BodyPlayback>,
    sound_play_until_ms: BTreeMap<String, f64>,

    // Non-world unsupported feature states
    pub game_table_on: bool,
    pub remote_game_count: usize,
    pub remote_game_art_count: usize,
    pub cartridge_activity: bool,
    pub unknown_backdrop: Option<String>,
    protocol_notices: BTreeMap<String, ProtocolNoticePayload>,
}

impl WorldViewState {
    pub fn new(local_peer_id: u8) -> Self {
        Self {
            local_peer_id,
            connected: false,
            physics: default_world_physics(),
            peer_engines: None,
            active_rules: Vec::new(),
            entities: BTreeMap::new(),
            by_nid: BTreeMap::new(),
            playbacks: BTreeMap::new(),
            sound_play_until_ms: BTreeMap::new(),
            game_table_on: false,
            remote_game_count: 0,
            remote_game_art_count: 0,
            cartridge_activity: false,
            unknown_backdrop: None,
            protocol_notices: BTreeMap::new(),
        }
    }

    pub fn set_local_peer_id(&mut self, peer_id: u8) {
        self.local_peer_id = peer_id;
    }

    pub fn apply_sync(&mut self, sync: WorldSyncPayload) {
        self.connected = sync.connected;
        self.physics = sync.physics;
        self.peer_engines = sync.peer_engines;
        self.active_rules = sync.active_rules;
        self.entities.clear();
        self.by_nid.clear();
        self.playbacks.clear();
        self.sound_play_until_ms.clear();
        for e in sync.entities {
            self.insert_entity(e);
        }
    }

    pub fn apply_delta(&mut self, delta: WorldDelta, now_ms: f64) {
        match delta {
            WorldDelta::Reset => {
                self.entities.clear();
                self.by_nid.clear();
                self.playbacks.clear();
                self.sound_play_until_ms.clear();
            }
            WorldDelta::Physics(p) => {
                self.physics = p;
            }
            WorldDelta::Spawn(e) => {
                self.insert_entity(e);
            }
            WorldDelta::Update { entity, patch } => {
                if let Some(existing) = self.entities.get_mut(&entity.id) {
                    apply_world_patch(existing, &patch);
                    if patch.pos.is_some() || patch.rot.is_some() {
                        if let Some(pb) = self.playbacks.get_mut(&entity.id) {
                            pb.set_static(existing.pos, existing.rot);
                        }
                    }
                } else {
                    self.insert_entity(entity);
                }
            }
            WorldDelta::Remove { id } => {
                if let Some(old) = self.entities.remove(&id) {
                    self.by_nid.remove(&old.nid);
                }
                self.playbacks.remove(&id);
                self.sound_play_until_ms.remove(&id);
            }
            WorldDelta::Owner { id, owner } => {
                if let Some(e) = self.entities.get_mut(&id) {
                    e.owner = owner;
                }
            }
            WorldDelta::Event(ev) => {
                if ev.name == "play" {
                    if let Some(id) = ev.id {
                        self.sound_play_until_ms
                            .insert(id, now_ms + SOUND_PLAY_BANNER_MS);
                    }
                }
            }
            WorldDelta::PeerEngines(pe) => {
                self.peer_engines = pe;
            }
            WorldDelta::ActiveRules(r) => {
                self.active_rules = r;
            }
            WorldDelta::AssetMeta { .. } => {}
        }
    }

    pub fn apply_state_raw(&mut self, recv_ms: u64, bytes: &[u8]) {
        let Some(pkt) = decode_world_state_packet(bytes) else {
            return;
        };
        if pkt.peer_id == self.local_peer_id {
            return;
        }
        let t = recv_ms as f64;
        for body in &pkt.bodies {
            let Some(id) = self.by_nid.get(&body.nid) else {
                continue;
            };
            let Some(entity) = self.entities.get(id) else {
                continue;
            };
            // Frame runs engine "none", so accept peer states passively whenever world uses physics.
            if self.physics.engine == "none" && entity.owner != pkt.peer_id {
                continue;
            }
            if let Some(pb) = self.playbacks.get_mut(id) {
                pb.push(pkt.seq, t, body);
            }
        }
    }

    pub fn set_protocol_notice(&mut self, notice: ProtocolNoticePayload) {
        if notice.active {
            self.protocol_notices.insert(notice.key.clone(), notice);
        } else {
            self.protocol_notices.remove(&notice.key);
        }
    }

    pub fn step(&mut self, now_ms: f64) {
        for (id, pb) in &mut self.playbacks {
            if !pb.samples.is_empty() {
                pb.sample(now_ms);
                if let Some(e) = self.entities.get_mut(id) {
                    e.pos = pb.pos.to_array();
                    e.rot = pb.rot.to_array();
                }
            }
        }
        self.sound_play_until_ms.retain(|_, &mut until| until > now_ms);
    }

    pub fn load_demo_fallbacks(&mut self, now_ms: f64) {
        use vr_lobby_proto::world::{
            WorldLabel, WorldMaterial, WorldModel, WorldShape, WorldSound,
        };
        self.game_table_on = true;
        self.remote_game_count = 12;
        self.unknown_backdrop = Some("prism-waves".into());
        let hash = "a".repeat(64);
        self.insert_entity(WorldEntity {
            id: "demo-glb".into(),
            nid: 32768,
            creator: 1,
            owner: 1,
            pos: [-0.9, 1.35, -0.15],
            rot: [0.0, 0.0, 0.0, 1.0],
            scale: Some(1.0),
            shape: None,
            material: None,
            body: None,
            grabbable: Some(true),
            label: Some(WorldLabel {
                text: "House Model".into(),
                size: Some(0.1),
                color: None,
            }),
            tags: None,
            model: Some(WorldModel {
                asset: hash.clone(),
                scale: None,
                offset: None,
            }),
            sound: None,
        });
        self.insert_entity(WorldEntity {
            id: "demo-tex".into(),
            nid: 32769,
            creator: 1,
            owner: 1,
            pos: [0.0, 1.45, -0.25],
            rot: [0.0, 0.0, 0.0, 1.0],
            scale: Some(1.0),
            shape: Some(WorldShape {
                kind: WorldShapeKind::Sphere,
                size: vec![0.18],
            }),
            material: Some(WorldMaterial {
                color: Some("#38bdf8".into()),
                emissive: None,
                opacity: None,
                metalness: None,
                roughness: None,
                texture: Some(hash.clone()),
            }),
            body: None,
            grabbable: None,
            label: None,
            tags: None,
            model: None,
            sound: None,
        });
        self.insert_entity(WorldEntity {
            id: "demo-sfx".into(),
            nid: 32770,
            creator: 1,
            owner: 1,
            pos: [0.9, 1.35, -0.15],
            rot: [0.0, 0.0, 0.0, 1.0],
            scale: Some(1.0),
            shape: None,
            material: None,
            body: None,
            grabbable: None,
            label: None,
            tags: None,
            model: None,
            sound: Some(WorldSound {
                asset: hash,
                volume: Some(0.8),
                loop_sound: Some(false),
                autoplay: Some(false),
                ref_distance: None,
            }),
        });
        self.sound_play_until_ms
            .insert("demo-sfx".into(), now_ms + 60_000.0);
        self.set_protocol_notice(ProtocolNoticePayload {
            key: "room_tool:demo_whiteboard".into(),
            active: true,
            title: "ROOM TOOL 'demo_whiteboard'".into(),
            detail: "DEMO - NOT IMPLEMENTED IN FRAME".into(),
        });
    }

    pub fn build_frame(
        &self,
        head_pos: [f32; 3],
        _now_ms: f64,
        primitives: &mut Vec<RenderPrimitive>,
        board_lines: &mut Vec<String>,
        cards: &mut Vec<SignCardSpec>,
        sign_quads: &mut Vec<SignQuad>,
    ) {
        board_lines.clear();
        cards.clear();
        sign_quads.clear();

        let amber_solid = srgb_hex_to_linear(0xf59e0b, 1.0);
        let amber_em = srgb_hex_to_linear(0xf59e0b, 1.0);
        let magenta = srgb_hex_to_linear(0xd946ef, 1.0);
        let viewer = Vec3::from_array(head_pos);

        // 1. Game table fallback placeholder (room_tool: game_table).
        if self.game_table_on {
            let table_col = srgb_hex_to_linear(0x1f2937, 0.72);
            primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Box,
                position: [0.0, DESK_TOP_Y - 0.025, DESK_CENTER_Z],
                rotation: [0.0, 0.0, 0.0, 1.0],
                scale: [DESK_WIDTH, 0.05, DESK_DEPTH],
                color: table_col,
                emissive: [0.0; 4],
                alpha_blend: true,
            });
            // Amber border trim around the table top so it reads clearly as a placeholder.
            for (ox, oz, sx, sz) in [
                (0.0, DESK_DEPTH * 0.5, DESK_WIDTH + 0.04, 0.03),
                (0.0, -DESK_DEPTH * 0.5, DESK_WIDTH + 0.04, 0.03),
                (-DESK_WIDTH * 0.5, 0.0, 0.03, DESK_DEPTH),
                (DESK_WIDTH * 0.5, 0.0, 0.03, DESK_DEPTH),
            ] {
                primitives.push(RenderPrimitive {
                    kind: PrimitiveKind::Box,
                    position: [ox, DESK_TOP_Y + 0.005, DESK_CENTER_Z + oz],
                    rotation: [0.0, 0.0, 0.0, 1.0],
                    scale: [sx, 0.025, sz],
                    color: amber_solid,
                    emissive: [amber_em[0] * 0.35, amber_em[1] * 0.35, amber_em[2] * 0.35, 0.0],
                    alpha_blend: false,
                });
            }
            let detail = if self.remote_game_count > 0 {
                format!(
                    "[!] GAME TABLE NOT IMPLEMENTED\nPEER GAMES: {} (NEED SHELF)",
                    self.remote_game_count
                )
            } else {
                "[!] GAME TABLE NOT IMPLEMENTED\nNEEDS FRAME SHELF SUPPORT".into()
            };
            board_lines.push(if self.remote_game_count > 0 {
                format!(
                    "GAME TABLE ({} PEER GAMES) - NOT IMPLEMENTED",
                    self.remote_game_count
                )
            } else {
                "GAME TABLE / CARTRIDGES - NOT IMPLEMENTED".into()
            });
            if cards.len() < MAX_SIGN_CARDS {
                let slot = cards.len();
                cards.push(SignCardSpec {
                    text: detail,
                    amber: true,
                });
                let pos = Vec3::new(0.0, DESK_TOP_Y + 0.42, DESK_CENTER_Z);
                sign_quads.push(SignQuad {
                    position: pos.to_array(),
                    rotation: billboard_y(pos, viewer).to_array(),
                    width_m: 1.05,
                    height_m: 0.165,
                    uv_rect: card_uv_rect(slot),
                    tint: [1.0; 4],
                });
            }
        } else if self.cartridge_activity {
            board_lines.push("GAME CARTRIDGES - NOT IMPLEMENTED IN FRAME".into());
        } else if self.remote_game_count > 0 {
            board_lines.push(format!(
                "GAME LIBRARY ({} GAMES) - SHELF NOT IMPLEMENTED",
                self.remote_game_count
            ));
        }

        // 2. Agent world entities + counts for notice board.
        let mut model_count = 0usize;
        let mut texture_count = 0usize;
        let mut sound_count = 0usize;
        let mut grab_count = 0usize;
        let mut priority_cards: Vec<(Vec3, f32, SignCardSpec)> = Vec::new();
        let mut normal_cards: Vec<(Vec3, f32, SignCardSpec)> = Vec::new();

        for entity in self.entities.values() {
            let has_model = entity.model.is_some();
            let has_texture = entity.material.as_ref().is_some_and(|m| m.texture.is_some());
            let has_sound = entity.sound.is_some();
            let sound_playing = self.sound_play_until_ms.contains_key(&entity.id);
            let is_grabbable = entity.grabbable == Some(true);

            if has_model {
                model_count += 1;
            }
            if has_texture {
                texture_count += 1;
            }
            if has_sound {
                sound_count += 1;
            }
            if is_grabbable {
                grab_count += 1;
            }

            let scale = entity.scale.unwrap_or(1.0);
            let pos = Vec3::from_array(entity.pos);
            let rot = Quat::from_xyzw(
                entity.rot[0],
                entity.rot[1],
                entity.rot[2],
                entity.rot[3],
            )
            .normalize();

            let default_hex = if has_texture { 0xffffff } else { 0xcccccc };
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
            let emissive = entity
                .material
                .as_ref()
                .and_then(|m| m.emissive.as_deref())
                .and_then(parse_hex_rgb)
                .map(|h| {
                    let c = srgb_hex_to_linear(h, 0.0);
                    [c[0], c[1], c[2], 0.0]
                })
                .unwrap_or([0.0; 4]);
            let base_col = srgb_hex_to_linear(hex, alpha);
            let alpha_blend = alpha < 0.995;

            let mut top_y = 0.22 * scale;
            if let Some(ref shape) = entity.shape {
                top_y = push_world_shape(primitives, shape, pos, rot, scale, base_col, emissive, alpha_blend);
                if has_texture {
                    // Amber trim collar makes missing texture immediately obvious.
                    primitives.push(RenderPrimitive {
                        kind: PrimitiveKind::Box,
                        position: (pos + Vec3::new(0.0, top_y + 0.015, 0.0)).to_array(),
                        rotation: rot.to_array(),
                        scale: [0.16 * scale, 0.02, 0.16 * scale],
                        color: amber_solid,
                        emissive: [amber_em[0] * 0.4, amber_em[1] * 0.4, amber_em[2] * 0.4, 0.0],
                        alpha_blend: false,
                    });
                }
            } else if has_model {
                // Model without fallback shape: high-visibility amber/magenta hazard box.
                let sz = 0.35 * scale;
                primitives.push(RenderPrimitive {
                    kind: PrimitiveKind::Box,
                    position: pos.to_array(),
                    rotation: rot.to_array(),
                    scale: [sz, sz, sz],
                    color: amber_solid,
                    emissive: [amber_em[0] * 0.18, amber_em[1] * 0.18, amber_em[2] * 0.18, 0.0],
                    alpha_blend: false,
                });
                primitives.push(RenderPrimitive {
                    kind: PrimitiveKind::Box,
                    position: pos.to_array(),
                    rotation: rot.to_array(),
                    scale: [sz + 0.015, sz * 0.22, sz + 0.015],
                    color: magenta,
                    emissive: [magenta[0] * 0.25, magenta[1] * 0.25, magenta[2] * 0.25, 0.0],
                    alpha_blend: false,
                });
                top_y = sz * 0.5 + 0.04;
            } else if has_sound {
                // Sound-only entity: visible amber speaker placeholder block.
                let sz = 0.22 * scale;
                primitives.push(RenderPrimitive {
                    kind: PrimitiveKind::Box,
                    position: pos.to_array(),
                    rotation: rot.to_array(),
                    scale: [sz, sz * 1.2, sz * 0.8],
                    color: amber_solid,
                    emissive: [amber_em[0] * 0.2, amber_em[1] * 0.2, amber_em[2] * 0.2, 0.0],
                    alpha_blend: false,
                });
                top_y = sz * 0.65;
            }

            let mut tags = Vec::new();
            if has_model {
                tags.push("GLB MODEL: NOT IMPL");
            }
            if has_texture {
                tags.push("TEXTURE: NOT IMPL");
            }
            if sound_playing {
                tags.push("SOUND PLAY: NOT IMPL");
            } else if has_sound {
                tags.push("SOUND: NOT IMPL");
            }

            if !tags.is_empty() {
                let tag_line = format!("[{}]", tags.join(" / "));
                let text = match entity.label {
                    Some(ref l) if !l.text.trim().is_empty() => format!("{}\n{}", l.text.trim(), tag_line),
                    _ => tag_line,
                };
                priority_cards.push((
                    pos,
                    top_y + 0.14,
                    SignCardSpec { text, amber: true },
                ));
            } else if let Some(ref l) = entity.label {
                if !l.text.trim().is_empty() {
                    normal_cards.push((
                        pos,
                        top_y + 0.12,
                        SignCardSpec {
                            text: l.text.trim().to_string(),
                            amber: false,
                        },
                    ));
                }
            }
        }

        // Append cards respecting slot cap (fallback cards first, then regular labels).
        for (pos, y_off, spec) in priority_cards.into_iter().chain(normal_cards) {
            if cards.len() >= MAX_SIGN_CARDS {
                break;
            }
            let slot = cards.len();
            let amber = spec.amber;
            cards.push(spec);
            let card_pos = pos + Vec3::new(0.0, y_off, 0.0);
            sign_quads.push(SignQuad {
                position: card_pos.to_array(),
                rotation: billboard_y(card_pos, viewer).to_array(),
                width_m: if amber { 0.85 } else { 0.65 },
                height_m: if amber { 0.135 } else { 0.105 },
                uv_rect: card_uv_rect(slot),
                tint: [1.0; 4],
            });
        }

        // 3. Populate Notice Board summary lines.
        if model_count > 0 {
            board_lines.push(format!(
                "3D GLB MODELS ({model_count}) - SHOWING FALLBACK SHAPE"
            ));
        }
        if texture_count > 0 {
            board_lines.push(format!(
                "IMAGE TEXTURES ({texture_count}) - SHOWING SOLID COLOR"
            ));
        }
        if sound_count > 0 {
            board_lines.push(format!(
                "WORLD SOUNDS ({sound_count}) - AUDIO NOT IMPLEMENTED"
            ));
        }
        if grab_count > 0 {
            board_lines.push(format!(
                "WORLD GRAB/THROW ({grab_count}) - INTERACTION NOT IMPLEMENTED"
            ));
        }
        if self.physics.engine != "none" {
            if let Some(ref pe) = self.peer_engines {
                if !pe.iter().any(|e| e == &self.physics.engine) {
                    board_lines.push(format!(
                        "PHYSICS '{}' - NOT SUPPORTED ON EITHER PEER",
                        self.physics.engine
                    ));
                }
            }
        }
        if let Some(ref bad_bg) = self.unknown_backdrop {
            board_lines.push(format!(
                "BACKDROP '{bad_bg}' - SHADER NOT IMPLEMENTED"
            ));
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

impl WorldViewState {
    fn insert_entity(&mut self, entity: WorldEntity) {
        let id = entity.id.clone();
        let nid = entity.nid;
        let pb = BodyPlayback::new(entity.pos, entity.rot);
        self.by_nid.insert(nid, id.clone());
        self.playbacks.insert(id.clone(), pb);
        self.entities.insert(id, entity);
    }
}

fn parse_hex_rgb(s: &str) -> Option<u32> {
    let hex = s.strip_prefix('#')?;
    if hex.len() != 6 {
        return None;
    }
    u32::from_str_radix(hex, 16).ok()
}

fn billboard_y(pos: Vec3, target: Vec3) -> Quat {
    let d = target - pos;
    if d.x.hypot(d.z) < 1e-4 {
        return Quat::IDENTITY;
    }
    Quat::from_rotation_y(d.x.atan2(d.z))
}

#[allow(clippy::too_many_arguments)]
fn push_world_shape(
    primitives: &mut Vec<RenderPrimitive>,
    shape: &vr_lobby_proto::world::WorldShape,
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
        encode_world_state_packet, WorldModel, WorldShape, WorldSound, WorldStatePacket,
    };

    #[test]
    fn fallback_board_and_placeholders_surface_unimplemented_features() {
        let mut view = WorldViewState::new(0);
        view.load_demo_fallbacks(1000.0);
        let mut prims = Vec::new();
        let mut board = Vec::new();
        let mut cards = Vec::new();
        let mut quads = Vec::new();
        view.build_frame([0.0, 1.5, 2.0], 1000.0, &mut prims, &mut board, &mut cards, &mut quads);

        assert!(!prims.is_empty());
        assert!(board.iter().any(|l| l.contains("GAME TABLE")));
        assert!(board.iter().any(|l| l.contains("GLB MODELS")));
        assert!(board.iter().any(|l| l.contains("IMAGE TEXTURES")));
        assert!(board.iter().any(|l| l.contains("WORLD SOUNDS")));
        assert!(board.iter().any(|l| l.contains("BACKDROP")));
        assert!(board.iter().any(|l| l.contains("demo_whiteboard")));
        assert!(cards.iter().any(|c| c.amber && c.text.contains("GLB MODEL")));
        // Notice board + game table card + 3 demo entity cards = 5 sign quads.
        assert_eq!(quads.len(), 5);
    }

    #[test]
    fn body_state_playback_interpolates_remote_pose() {
        let mut view = WorldViewState::new(0);
        view.apply_sync(WorldSyncPayload {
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
        });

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
        view.step(1125.0); // render_t = 1025 -> halfway between 1000 and 1050
        let pos = view.entities["box"].pos;
        assert!((pos[0] - 0.25).abs() < 0.02, "expected ~0.25, got {}", pos[0]);
    }
}
