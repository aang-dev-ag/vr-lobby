//! Keeps world entity state, the active physics backend, replication packets, ownership
//! transfers, contacts/sensors, hot-swaps, and `drive()` in step.
//! Exact Rust port of `web/src/world/worldRuntime.ts`.
//!
//! A `dynamic` body of the other side is simulated here too ("predicted") when both sides run
//! the room's engine, and its owner's packets correct it. Everything else of theirs is played
//! back late.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use vr_lobby_proto::packets::is_newer_seq;
use vr_lobby_proto::world::{
    encode_world_state_packet, WorldBody, WorldBodyState, WorldBodyType, WorldEntity, WorldEvent,
    WorldPatch, WorldPhysics, WorldScalar, WorldStatePacket, WORLD_BOUNDS_M,
    WORLD_STATE_MAX_BODIES, WORLD_STATE_MAX_HZ,
};
use vr_lobby_proto::world_store::WorldDelta;

use crate::physics::{create_physics_backend, BodyPose, NoneBackend, PhysicsBackend, PhysicsContact, PhysicsContactKind};
use crate::shape_math::shape_bounding_radius;

/// The other side's bodies are shown this far in the past, so there is usually a next pose.
pub const PLAYBACK_DELAY_MS: f64 = 100.0;
/// How long a body keeps going by its last velocity when packets stop.
const EXTRAPOLATE_MS: f64 = 100.0;
/// Moving further than this beyond what its speed explains is a teleport, not motion.
const SNAP_M: f64 = 1.0;
const STATE_INTERVAL_MS: f64 = 1000.0 / WORLD_STATE_MAX_HZ as f64;
/// The packet that says a body came to rest may get lost, so it is repeated.
const FINAL_SENDS: u32 = 3;
/// Without packets for this long, a body of the other side counts as resting.
const RESTING_AFTER_MS: f64 = 500.0;
/// After this silence any sequence number is accepted: the other side may have reloaded.
const SEQ_RESET_MS: f64 = 1000.0;
/// After an engine swap, touching pairs are found again for this long and not reported anew.
const SETTLE_SEC: f64 = 0.25;
const MAX_STEP_SEC: f64 = 0.1;
const LOWEST_Y: f64 = -5.0;
/// Contact events sent to the friend per second at most; a collapsing pile makes hundreds.
const MAX_FORWARDED_CONTACTS: f64 = 60.0;
const HIT_MIN_MPS: f64 = 0.05;
/// A rule script drives a body at up to 30 Hz; each pose is glided to over this long.
const DRIVE_GLIDE_SEC: f64 = 1.0 / 30.0;
/// Wait this long after the friend's side claimed or moved a thing before `drive` takes it.
const DRIVE_YIELD_MS: f64 = 250.0;
/// Not driven for this long: the body has come to rest.
const DRIVE_REST_SEC: f64 = 0.15;
/// A predicted body further than this from its owner's pose is put there at once.
const PREDICT_SNAP_M: f64 = 0.75;
/// Otherwise it moves this part of the way with each packet.
const PREDICT_BLEND: f64 = 0.25;
/// A predicted body that rests for its owner is put back when it has moved this far here.
const PIN_M: f64 = 0.01;
/// The same for turning: the dot product of the two rotations, about 5 degrees.
const PIN_ROT_DOT: f64 = 0.999;
/// What the other side took from this side is not taken back by a touch for this long.
const CLAIM_BACK_MS: f64 = 300.0;

const BUFFER_SIZE: usize = 16;

#[derive(Clone, Copy, Default)]
struct Sample {
    time_ms: f64,
    pos: [f64; 3],
    rot: [f64; 4],
    linvel: [f64; 3],
    sleeping: bool,
}

/// Ring buffer of recent poses for one body the other side simulates.
pub struct PoseBuffer {
    samples: [Sample; BUFFER_SIZE],
    head: usize,
    count: usize,
}

impl Default for PoseBuffer {
    fn default() -> Self {
        Self::new()
    }
}

impl PoseBuffer {
    pub fn new() -> Self {
        Self {
            samples: [Sample {
                rot: [0.0, 0.0, 0.0, 1.0],
                ..Sample::default()
            }; BUFFER_SIZE],
            head: 0,
            count: 0,
        }
    }

    pub fn len(&self) -> usize {
        self.count
    }

    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    fn at(&self, i: usize) -> &Sample {
        &self.samples[(self.head + BUFFER_SIZE - self.count + i) % BUFFER_SIZE]
    }

    pub fn clear(&mut self) {
        self.count = 0;
    }

    pub fn push(&mut self, time_ms: f64, pos: [f64; 3], rot: [f64; 4], linvel: [f64; 3], sleeping: bool) {
        let mut time = time_ms;
        if self.count > 0 {
            let last_idx = (self.head + BUFFER_SIZE - 1) % BUFFER_SIZE;
            // It was resting until now: start moving from there now, not since the last packet.
            if time - self.samples[last_idx].time_ms > PLAYBACK_DELAY_MS * 1.5 {
                self.samples[last_idx].time_ms = time - STATE_INTERVAL_MS;
            }
            time = time.max(self.samples[last_idx].time_ms + 1.0);
        }
        let s = &mut self.samples[self.head];
        self.head = (self.head + 1) % BUFFER_SIZE;
        self.count = (self.count + 1).min(BUFFER_SIZE);
        s.time_ms = time;
        s.pos = pos;
        s.rot = rot;
        s.linvel = linvel;
        s.sleeping = sleeping;
    }

    /// Writes the pose at `time_ms` into `out`; returns `true` once nothing further remains to play.
    pub fn sample(&self, time_ms: f64, out: &mut BodyPose) -> bool {
        if self.count == 0 {
            return true;
        }
        let mut i = self.count - 1;
        while i > 0 && self.at(i).time_ms > time_ms {
            i -= 1;
        }
        let a = self.at(i);
        let b = if i + 1 < self.count {
            Some(self.at(i + 1))
        } else {
            None
        };
        let Some(b) = b.filter(|_| time_ms > a.time_ms) else {
            let past = if a.sleeping {
                0.0
            } else {
                (time_ms - a.time_ms).max(0.0)
            };
            let ahead = past.min(EXTRAPOLATE_MS) / 1000.0;
            for k in 0..3 {
                out.pos[k] = a.pos[k] + a.linvel[k] * ahead;
                out.linvel[k] = if past > EXTRAPOLATE_MS {
                    0.0
                } else {
                    a.linvel[k]
                };
            }
            out.rot = a.rot;
            out.sleeping = a.sleeping;
            return b.is_none() && time_ms >= a.time_ms && (a.sleeping || past > EXTRAPOLATE_MS);
        };
        let span = b.time_ms - a.time_ms;
        let dx = b.pos[0] - a.pos[0];
        let dy = b.pos[1] - a.pos[1];
        let dz = b.pos[2] - a.pos[2];
        let speed = hypot3(a.linvel).max(hypot3(b.linvel));
        let dist = (dx * dx + dy * dy + dz * dz).sqrt();
        let t = if dist > SNAP_M + (speed * 2.0 * span) / 1000.0 {
            1.0
        } else {
            (time_ms - a.time_ms) / span
        };
        let s = 1.0 - t;
        for k in 0..3 {
            out.pos[k] = a.pos[k] * s + b.pos[k] * t;
            out.linvel[k] = a.linvel[k] * s + b.linvel[k] * t;
        }
        let same = a.rot[0] * b.rot[0]
            + a.rot[1] * b.rot[1]
            + a.rot[2] * b.rot[2]
            + a.rot[3] * b.rot[3];
        let u = if same < 0.0 { -t } else { t };
        let mut len_sq = 0.0;
        for k in 0..4 {
            out.rot[k] = a.rot[k] * s + b.rot[k] * u;
            len_sq += out.rot[k] * out.rot[k];
        }
        let len = len_sq.sqrt();
        let inv = if len > 0.0 { 1.0 / len } else { 1.0 };
        for r in &mut out.rot {
            *r *= inv;
        }
        out.sleeping = false;
        false
    }
}

#[inline]
fn hypot3(v: [f64; 3]) -> f64 {
    (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt()
}

#[inline]
fn overlap_key(a: &str, b: &str) -> String {
    if a < b {
        format!("{a}|{b}")
    } else {
        format!("{b}|{a}")
    }
}

#[inline]
fn split_overlap_key(key: &str) -> (&str, &str) {
    key.split_once('|').unwrap_or((key, ""))
}

/// Lifecycle state of the room's active physics engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeStatusState {
    Loading,
    Ready,
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorldRuntimeStatus {
    pub state: RuntimeStatusState,
    pub engine: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Event emitted by `WorldRuntime`, together with whether it should be forwarded to the peer.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EmittedWorldEvent {
    pub event: WorldEvent,
    pub forward: bool,
}

/// Pose change for an entity, ready to push to the renderer.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PoseUpdate {
    pub id: String,
    pub pos: [f32; 3],
    pub rot: [f32; 4],
}

/// Outbound side effects collected by `WorldRuntime` for the caller to send/apply.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RuntimeOutputs {
    pub state_packets: Vec<Vec<u8>>,
    pub claims: Vec<String>,
    pub events: Vec<EmittedWorldEvent>,
    pub statuses: Vec<WorldRuntimeStatus>,
    pub pose_updates: Vec<PoseUpdate>,
}

/// Velocity entry saved across live reloads or runtime restarts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SavedVelocity {
    pub id: String,
    pub linvel: [f64; 3],
    pub angvel: [f64; 3],
}

/// Velocities of dynamically simulated bodies; poses live in the store/entities.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct WorldRuntimeSnapshot {
    pub velocities: Vec<SavedVelocity>,
}

/// Custom backend constructor hook (used in tests or alternate engine hosts).
pub type BackendFactory = Box<dyn Fn(&WorldPhysics) -> anyhow::Result<Box<dyn PhysicsBackend>> + Send>;

struct DriveGoal {
    pos: [f64; 3],
    rot: [f64; 4],
    left_sec: f64,
    idle_sec: f64,
}

struct Tracked {
    entity: WorldEntity,
    owner: u8,
    pose: BodyPose,
    buffer: PoseBuffer,
    in_backend: bool,
    held: bool,
    playing: bool,
    /// The other side owns it, and this side's engine simulates it as well; its packets correct it.
    predicted: bool,
    /// Predicted, and its owner said it rests at `rest_pos`/`rest_rot`: kept there until claimed or moved.
    remote_asleep: bool,
    rest_pos: [f64; 3],
    rest_rot: [f64; 4],
    /// When the other side last took it from this side.
    lost_ms: f64,
    peer_held: bool,
    asleep: bool,
    final_sends: u32,
    last_seq: Option<u16>,
    last_heard_ms: f64,
    held_from: [f64; 3],
    driven: bool,
    goal: Option<DriveGoal>,
}

impl Tracked {
    fn new(entity: WorldEntity) -> Self {
        let owner = entity.owner;
        let pose = BodyPose::from_f32(entity.pos, entity.rot);
        Self {
            entity,
            owner,
            pose,
            buffer: PoseBuffer::new(),
            in_backend: false,
            held: false,
            playing: false,
            predicted: false,
            remote_asleep: false,
            rest_pos: [0.0; 3],
            rest_rot: [0.0, 0.0, 0.0, 1.0],
            lost_ms: f64::NEG_INFINITY,
            peer_held: false,
            asleep: false,
            final_sends: 0,
            last_seq: None,
            last_heard_ms: f64::NEG_INFINITY,
            held_from: [0.0; 3],
            driven: false,
            goal: None,
        }
    }

    #[inline]
    fn is_dynamic(&self) -> bool {
        self.entity
            .body
            .as_ref()
            .is_some_and(|b| b.body_type == WorldBodyType::Dynamic)
            && self.entity.shape.is_some()
    }

    #[inline]
    fn is_sensor(&self) -> bool {
        self.entity.body.as_ref().is_some_and(|b| b.sensor == Some(true))
    }

    #[inline]
    fn stir(&mut self) {
        self.asleep = false;
        self.final_sends = FINAL_SENDS;
    }
}

struct PendingBackend {
    backend: Box<dyn PhysicsBackend>,
    failed: Option<String>,
}

/// Native Agent World physics & replication runtime.
pub struct WorldRuntime {
    local_peer_id: u8,
    physics: WorldPhysics,
    by_id: BTreeMap<String, Tracked>,
    by_nid: BTreeMap<u16, String>,
    backend: Box<dyn PhysicsBackend>,
    pending: Option<PendingBackend>,
    requested: String,
    passive: bool,
    peer_engines: Option<Vec<String>>,
    can_send: bool,
    create_backend: BackendFactory,

    overlaps: BTreeSet<String>,
    unconfirmed: BTreeSet<String>,
    settle_sec: f64,

    clock_ms: f64,
    next_send_ms: f64,
    seq: u16,
    contact_budget: f64,
    rescues: u64,

    outputs: RuntimeOutputs,
}

impl WorldRuntime {
    pub fn new(local_peer_id: u8, physics: WorldPhysics) -> Self {
        Self::with_backend_factory(local_peer_id, physics, Box::new(create_physics_backend))
    }

    pub fn with_backend_factory(
        local_peer_id: u8,
        physics: WorldPhysics,
        create_backend: BackendFactory,
    ) -> Self {
        let mut rt = Self {
            local_peer_id,
            physics: physics.clone(),
            by_id: BTreeMap::new(),
            by_nid: BTreeMap::new(),
            backend: Box::new(NoneBackend::new()),
            pending: None,
            requested: String::new(),
            passive: false,
            peer_engines: None,
            can_send: true,
            create_backend,
            overlaps: BTreeSet::new(),
            unconfirmed: BTreeSet::new(),
            settle_sec: 0.0,
            clock_ms: 0.0,
            next_send_ms: 0.0,
            seq: 0,
            contact_budget: MAX_FORWARDED_CONTACTS,
            rescues: 0,
            outputs: RuntimeOutputs::default(),
        };
        rt.apply_physics(&physics);
        rt
    }

    pub fn local_peer_id(&self) -> u8 {
        self.local_peer_id
    }

    /// Name of the engine currently stepping (`"none"` before the first swap or when unavailable).
    pub fn engine(&self) -> &str {
        self.backend.engine()
    }

    pub fn physics(&self) -> &WorldPhysics {
        &self.physics
    }

    pub fn is_passive(&self) -> bool {
        self.passive
    }

    pub fn set_can_send(&mut self, can_send: bool) {
        self.can_send = can_send;
    }

    pub fn set_peer_engines(&mut self, engines: Option<Vec<String>>) {
        if self.peer_engines == engines {
            return;
        }
        self.peer_engines = engines;
        for t in self.by_id.values_mut() {
            t.peer_held = false;
        }
        self.cover_for_peer();
        self.remode();
    }

    pub fn entity(&self, id: &str) -> Option<&WorldEntity> {
        self.by_id.get(id).map(|t| &t.entity)
    }

    pub fn entity_by_nid(&self, nid: u16) -> Option<&WorldEntity> {
        self.by_nid.get(&nid).and_then(|id| self.entity(id))
    }

    pub fn entities(&self) -> impl Iterator<Item = &WorldEntity> {
        self.by_id.values().map(|t| &t.entity)
    }

    /// Current simulated or played-back pose of `id`.
    pub fn pose(&self, id: &str) -> Option<&BodyPose> {
        self.by_id.get(id).map(|t| &t.pose)
    }

    /// Replaces tracked entities and physics (e.g. when attaching to a daemon snapshot).
    pub fn sync_from_snapshot(
        &mut self,
        physics: &WorldPhysics,
        entities: impl IntoIterator<Item = WorldEntity>,
    ) {
        self.reset_entities();
        self.physics = physics.clone();
        for entity in entities {
            self.track(entity);
        }
        self.apply_physics(physics);
    }

    /// Applies a store delta (`WorldDelta`). `remote` distinguishes peer messages from local calls.
    pub fn apply_delta(&mut self, delta: &WorldDelta, remote: bool) {
        match delta {
            WorldDelta::Reset => {
                self.reset_entities();
            }
            WorldDelta::Physics(physics) => {
                self.physics = physics.clone();
                self.apply_physics(physics);
            }
            WorldDelta::Spawn(entity) => {
                self.track(entity.clone());
                if remote {
                    self.cover_for_peer();
                }
            }
            WorldDelta::Update { entity, patch } => {
                self.on_update(entity.clone(), patch, remote);
            }
            WorldDelta::Remove { id } => {
                self.untrack(id);
            }
            WorldDelta::Owner { id, owner } => {
                if let Some(t) = self.by_id.get_mut(id) {
                    t.entity.owner = *owner;
                    self.on_owner(id);
                }
            }
            WorldDelta::Event(event) => {
                if remote {
                    self.on_remote_event(event);
                }
            }
            WorldDelta::PeerEngines(engines) => {
                self.set_peer_engines(engines.clone());
            }
            WorldDelta::ActiveRules(_) | WorldDelta::AssetMeta { .. } => {}
        }
    }

    /// Takes `id` into a local hand: claims it and drives it kinematically until `release`.
    pub fn grab(&mut self, id: &str) -> bool {
        let Some(t) = self.by_id.get(id) else {
            return false;
        };
        if t.held {
            return true;
        }
        if !self.take(id) {
            return false;
        }
        if let Some(t) = self.by_id.get_mut(id) {
            t.held = true;
            t.driven = false;
            t.pose.linvel = [0.0; 3];
            t.pose.angvel = [0.0; 3];
            t.held_from = t.pose.pos;
        }
        self.sync_body(id);
        if let Some(t) = self.by_id.get_mut(id) {
            t.stir();
        }
        true
    }

    /// Sets where the hand wants `id`; applied in the next `step`.
    pub fn move_held(&mut self, id: &str, pos: [f64; 3], rot: [f64; 4]) {
        if let Some(t) = self.by_id.get_mut(id) {
            if !t.held {
                return;
            }
            for i in 0..3 {
                t.pose.pos[i] = pos[i].clamp(-WORLD_BOUNDS_M, WORLD_BOUNDS_M);
            }
            t.pose.rot = rot;
        }
    }

    /// Releases `id` from a hand, imparting `(linvel, angvel)` unless running under `none`.
    pub fn release(&mut self, id: &str, linvel: [f64; 3], angvel: [f64; 3]) {
        let Some(t) = self.by_id.get_mut(id) else {
            return;
        };
        if !t.held {
            return;
        }
        t.held = false;
        let still = self.physics.engine == "none";
        t.pose.linvel = if still { [0.0; 3] } else { linvel };
        t.pose.angvel = if still { [0.0; 3] } else { angvel };
        self.sync_body(id);
        if let Some(t) = self.by_id.get_mut(id) {
            t.stir();
        }
    }

    /// False once the peer takes `id` out of the hand or removes it.
    pub fn is_held(&self, id: &str) -> bool {
        self.by_id.get(id).is_some_and(|t| t.held)
    }

    /// Moves a `kinematic` body or body-less entity smoothly toward `(pos, rot)` over `1/30 s`.
    pub fn drive(&mut self, id: &str, pos: [f64; 3], rot: [f64; 4]) -> bool {
        let (owner, last_heard_ms, current_pos) = {
            let Some(t) = self.by_id.get(id) else {
                return false;
            };
            if t.held || t.peer_held {
                return false;
            }
            if matches!(
                t.entity.body.as_ref().map(|b| b.body_type),
                Some(WorldBodyType::Dynamic) | Some(WorldBodyType::Fixed)
            ) {
                return false;
            }
            if !pos[0].is_finite() || !pos[1].is_finite() || !pos[2].is_finite() {
                return false;
            }
            (t.owner, t.last_heard_ms, t.pose.pos)
        };
        let len = (rot[0] * rot[0] + rot[1] * rot[1] + rot[2] * rot[2] + rot[3] * rot[3]).sqrt();
        if !len.is_finite() || len <= 0.0 {
            return false;
        }
        if owner != self.local_peer_id
            && (self.clock_ms - last_heard_ms < DRIVE_YIELD_MS || !self.take(id))
        {
            return false;
        }
        let Some(t) = self.by_id.get_mut(id) else {
            return false;
        };
        let goal_pos = [
            pos[0].clamp(-WORLD_BOUNDS_M, WORLD_BOUNDS_M),
            pos[1].clamp(-WORLD_BOUNDS_M, WORLD_BOUNDS_M),
            pos[2].clamp(-WORLD_BOUNDS_M, WORLD_BOUNDS_M),
        ];
        let goal_rot = [rot[0] / len, rot[1] / len, rot[2] / len, rot[3] / len];
        let far = hypot3([
            goal_pos[0] - current_pos[0],
            goal_pos[1] - current_pos[1],
            goal_pos[2] - current_pos[2],
        ]) > SNAP_M;
        if far {
            t.pose.pos = goal_pos;
            t.pose.rot = goal_rot;
            t.pose.linvel = [0.0; 3];
        }
        t.goal = Some(DriveGoal {
            pos: goal_pos,
            rot: goal_rot,
            left_sec: if far { 0.0 } else { DRIVE_GLIDE_SEC },
            idle_sec: 0.0,
        });
        t.driven = true;
        t.asleep = false;
        true
    }

    /// Advances physics, playback, contact reporting, rescue, and `30 Hz` outbound state packets.
    pub fn step(&mut self, dt_sec: f64, now_ms: f64) {
        self.clock_ms = now_ms;
        let dt = dt_sec.clamp(0.0, MAX_STEP_SEC);
        self.finish_swap();
        if self.by_id.is_empty() {
            let _ = self.backend.drain_contacts();
            self.settle_sec = 0.0;
            return;
        }
        self.contact_budget =
            (self.contact_budget + dt * MAX_FORWARDED_CONTACTS).min(MAX_FORWARDED_CONTACTS);

        let ids: Vec<String> = self.by_id.keys().cloned().collect();
        for id in &ids {
            let (held, driven, playing, predicted, sim) = {
                let t = &self.by_id[id];
                (t.held, t.driven, t.playing, t.predicted, self.simulates(t))
            };
            if held {
                let t = self.by_id.get_mut(id).unwrap();
                if dt > 0.0 {
                    for i in 0..3 {
                        t.pose.linvel[i] = (t.pose.pos[i] - t.held_from[i]) / dt;
                    }
                    t.held_from = t.pose.pos;
                }
                if t.in_backend {
                    self.backend.set_pose(id, t.pose.pos, t.pose.rot);
                }
            } else if driven {
                self.glide(id, dt);
            } else if playing && !predicted && !sim {
                self.play_back(id, now_ms);
            }
        }

        self.backend.step(dt);
        for contact in self.backend.drain_contacts() {
            self.on_contact(contact);
        }
        if self.settle_sec > 0.0 {
            self.settle_sec -= dt;
            if self.settle_sec <= 0.0 {
                self.end_settling();
            }
        }
        let ids: Vec<String> = self.by_id.keys().cloned().collect();
        for id in &ids {
            let (sim, predicted) = match self.by_id.get(id) {
                Some(t) => (self.simulates(t), t.predicted),
                None => continue,
            };
            if sim {
                self.read_back(id);
            } else if predicted {
                self.read_predicted(id);
            }
        }
        self.send_states(now_ms);
    }

    /// Feeds an inbound `world-state` (`0xB1`) packet into remote pose buffers.
    pub fn apply_remote_states(&mut self, incoming: &WorldStatePacket, now_ms: f64) {
        if incoming.peer_id == self.local_peer_id {
            return;
        }
        for state in &incoming.bodies {
            let Some(id) = self.by_nid.get(&state.nid).cloned() else {
                continue;
            };
            let (sim, predicted) = {
                let t = &self.by_id[&id];
                (self.simulates(t), t.predicted)
            };
            let t = self.by_id.get_mut(&id).unwrap();
            if sim || (!self.passive && t.owner != incoming.peer_id) {
                continue;
            }
            if now_ms - t.last_heard_ms < SEQ_RESET_MS {
                if let Some(last_seq) = t.last_seq {
                    if !is_newer_seq(incoming.seq, last_seq) {
                        continue;
                    }
                }
            }
            t.last_seq = Some(incoming.seq);
            t.last_heard_ms = now_ms;
            if predicted {
                self.reconcile(&id, state);
                continue;
            }
            if t.buffer.is_empty() {
                t.buffer.push(
                    now_ms - STATE_INTERVAL_MS,
                    t.pose.pos,
                    t.pose.rot,
                    t.pose.linvel,
                    t.pose.sleeping,
                );
            }
            let pos = [state.pos[0] as f64, state.pos[1] as f64, state.pos[2] as f64];
            let rot = [
                state.rot[0] as f64,
                state.rot[1] as f64,
                state.rot[2] as f64,
                state.rot[3] as f64,
            ];
            let linvel = [
                state.linvel[0] as f64,
                state.linvel[1] as f64,
                state.linvel[2] as f64,
            ];
            t.buffer.push(now_ms, pos, rot, linvel, state.sleeping);
            t.playing = true;
        }
    }

    pub fn snapshot(&self) -> WorldRuntimeSnapshot {
        let mut velocities = Vec::new();
        for t in self.by_id.values() {
            if !t.is_dynamic() || !self.simulates(t) || t.held || t.asleep {
                continue;
            }
            velocities.push(SavedVelocity {
                id: t.entity.id.clone(),
                linvel: t.pose.linvel,
                angvel: t.pose.angvel,
            });
        }
        WorldRuntimeSnapshot { velocities }
    }

    pub fn restore(&mut self, snapshot: &WorldRuntimeSnapshot) {
        for saved in &snapshot.velocities {
            let Some(t) = self.by_id.get(&saved.id) else {
                continue;
            };
            if !t.in_backend || !self.simulates(t) || t.held {
                continue;
            }
            let t = self.by_id.get_mut(&saved.id).unwrap();
            t.pose.linvel = saved.linvel;
            t.pose.angvel = saved.angvel;
            self.backend
                .set_velocity(&saved.id, t.pose.linvel, t.pose.angvel);
            t.stir();
        }
    }

    pub fn drain_outputs(&mut self) -> RuntimeOutputs {
        std::mem::take(&mut self.outputs)
    }

    // --- Internals ---

    #[inline]
    fn simulates(&self, t: &Tracked) -> bool {
        t.owner == self.local_peer_id && (!self.passive || t.held || t.driven)
    }

    /// The other side owns it, and this side's engine should simulate it too.
    #[inline]
    fn predictable(&self, t: &Tracked) -> bool {
        !self.passive
            && self.backend.engine() != "none"
            && self
                .peer_engines
                .as_ref()
                .is_none_or(|engines| engines.iter().any(|e| e == &self.physics.engine))
            && t.is_dynamic()
            && t.owner != self.local_peer_id
            && !t.held
            && !t.peer_held
    }

    fn sync_body(&mut self, id: &str) {
        let Some(t) = self.by_id.get(id) else {
            return;
        };
        let has_body_and_shape = t.entity.body.is_some() && t.entity.shape.is_some();
        let predicted = has_body_and_shape && self.predictable(t);
        let sim = self.simulates(t);
        let local_peer_id = self.local_peer_id;
        let clock_ms = self.clock_ms;

        let t = self.by_id.get_mut(id).unwrap();
        if predicted != t.predicted {
            t.predicted = predicted;
            t.remote_asleep = false;
            t.playing = false;
            t.buffer.clear();
            // Played back from now on: go on from where it is when the first packet comes.
            if !predicted && t.owner != local_peer_id {
                t.buffer.push(
                    clock_ms,
                    t.pose.pos,
                    t.pose.rot,
                    t.pose.linvel,
                    t.pose.sleeping,
                );
            }
        }
        let (Some(ref body), Some(ref shape)) = (&t.entity.body, &t.entity.shape) else {
            if t.in_backend {
                self.backend.remove_body(id);
                t.in_backend = false;
            }
            return;
        };
        // A fixed body of the other side stays fixed: it does not move there either.
        let body_type = if !t.held && (sim || predicted || body.body_type == WorldBodyType::Fixed) {
            body.body_type
        } else {
            WorldBodyType::Kinematic
        };
        let effective_body = WorldBody {
            body_type,
            ..body.clone()
        };
        let shape = shape.clone();
        let scale = t.entity.scale.unwrap_or(1.0) as f64;
        let pinned = predicted && t.remote_asleep;
        if pinned {
            t.pose.pos = t.rest_pos;
            t.pose.rot = t.rest_rot;
            t.pose.linvel = [0.0; 3];
            t.pose.angvel = [0.0; 3];
        }
        t.pose.sleeping = pinned;
        self.backend
            .add_body(id, &effective_body, &shape, scale, &t.pose);
        t.in_backend = true;
        if t.is_dynamic() {
            t.stir();
        }
        if pinned {
            t.asleep = true;
        }
    }

    /// Puts each body of the other side into the mode it should have now.
    fn remode(&mut self) {
        let to_sync: Vec<String> = self
            .by_id
            .values()
            .filter(|t| t.owner != self.local_peer_id && self.predictable(t) != t.predicted)
            .map(|t| t.entity.id.clone())
            .collect();
        for id in to_sync {
            self.sync_body(&id);
        }
    }

    fn track(&mut self, entity: WorldEntity) {
        let id = entity.id.clone();
        let nid = entity.nid;
        self.untrack(&id);
        let t = Tracked::new(entity);
        self.by_nid.insert(nid, id.clone());
        self.by_id.insert(id.clone(), t);
        self.sync_body(&id);
    }

    fn untrack(&mut self, id: &str) {
        if !self.by_id.contains_key(id) {
            return;
        }
        let keys: Vec<String> = self
            .overlaps
            .iter()
            .chain(self.unconfirmed.iter())
            .filter(|k| {
                let (a, b) = split_overlap_key(k);
                a == id || b == id
            })
            .cloned()
            .collect();
        for key in keys {
            let (a, b) = split_overlap_key(&key);
            let other_id = if a == id { b } else { a }.to_string();
            self.overlaps.remove(&key);
            self.unconfirmed.remove(&key);
            if self.by_id.contains_key(&other_id)
                && self.reporter(id, &other_id) == Some(self.local_peer_id)
            {
                self.report(PhysicsContactKind::Leave, id, &other_id);
            }
        }
        if let Some(t) = self.by_id.remove(id) {
            self.by_nid.remove(&t.entity.nid);
            if t.in_backend {
                self.backend.remove_body(id);
            }
        }
    }

    fn reset_entities(&mut self) {
        let ids: Vec<String> = self
            .by_id
            .iter()
            .filter(|(_, t)| t.in_backend)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.backend.remove_body(&id);
        }
        self.by_id.clear();
        self.by_nid.clear();
        self.overlaps.clear();
        self.unconfirmed.clear();
    }

    fn take(&mut self, id: &str) -> bool {
        let Some(t) = self.by_id.get_mut(id) else {
            return false;
        };
        let was_owner = t.entity.owner;
        if was_owner != self.local_peer_id {
            t.entity.owner = self.local_peer_id;
        }
        self.outputs.claims.push(id.to_string());
        if t.owner != t.entity.owner {
            self.on_owner(id);
        }
        self.by_id
            .get(id)
            .is_some_and(|t| t.owner == self.local_peer_id)
    }

    fn cover_for_peer(&mut self) {
        if self.passive {
            return;
        }
        let Some(ref peer_engines) = self.peer_engines else {
            return;
        };
        if peer_engines.iter().any(|e| e == &self.physics.engine) {
            return;
        }
        let to_claim: Vec<String> = self
            .by_id
            .values()
            .filter(|t| t.is_dynamic() && t.owner != self.local_peer_id && !t.peer_held)
            .map(|t| t.entity.id.clone())
            .collect();
        for id in to_claim {
            self.take(&id);
        }
    }

    fn resting(&self, t: &Tracked) -> bool {
        if t.peer_held {
            return false;
        }
        self.clock_ms - t.last_heard_ms > RESTING_AFTER_MS || (!t.playing && t.pose.sleeping)
    }

    fn on_owner(&mut self, id: &str) {
        let (had, has, was_predicted, in_backend, is_dynamic, was_held) = {
            let Some(t) = self.by_id.get(id) else {
                return;
            };
            let had = t.owner == self.local_peer_id;
            let has = t.entity.owner == self.local_peer_id;
            (had, has, t.predicted, t.in_backend, t.is_dynamic(), t.held)
        };
        if had == has {
            return;
        }
        let clock_ms = self.clock_ms;
        let passive = self.passive;
        {
            let t = self.by_id.get_mut(id).unwrap();
            t.owner = t.entity.owner;
            t.playing = false;
            t.peer_held = false;
            t.buffer.clear();
            t.last_seq = None;
            t.last_heard_ms = f64::NEG_INFINITY;
            t.remote_asleep = false;
        }
        if has {
            if was_predicted && in_backend {
                // The engine has simulated it all along: it goes on from there, spin included.
                let t = self.by_id.get_mut(id).unwrap();
                t.predicted = false;
                self.backend.read_body(id, &mut t.pose);
                // It may sleep where the other side had it rest, with nothing under it here.
                if t.pose.sleeping {
                    self.backend
                        .set_velocity(id, t.pose.linvel, t.pose.angvel);
                }
                t.stir();
                return;
            }
            self.by_id.get_mut(id).unwrap().pose.angvel = [0.0; 3];
        } else {
            let simulated = in_backend && is_dynamic && !was_held && !passive;
            {
                let t = self.by_id.get_mut(id).unwrap();
                t.held = false;
                t.driven = false;
                t.lost_ms = clock_ms;
                t.last_heard_ms = clock_ms;
            }
            if simulated && self.predictable(&self.by_id[id]) {
                // It stays in the engine as it is, and the new owner's packets correct it.
                self.by_id.get_mut(id).unwrap().predicted = true;
                return;
            }
            // Play on from where it is when the first packet comes.
            let t = self.by_id.get_mut(id).unwrap();
            t.buffer.push(
                clock_ms,
                t.pose.pos,
                t.pose.rot,
                t.pose.linvel,
                t.pose.sleeping,
            );
        }
        self.sync_body(id);
    }

    fn on_update(&mut self, entity: WorldEntity, patch: &WorldPatch, remote: bool) {
        let id = entity.id.clone();
        let Some(existing) = self.by_id.get_mut(&id) else {
            return;
        };
        existing.entity = entity;

        let needs_sync =
            !patch.body.is_absent() || !patch.shape.is_absent() || !patch.scale.is_absent();
        if needs_sync {
            self.sync_body(&id);
        }
        let moved = patch.pos.is_some() || patch.rot.is_some();
        let has_vel = patch.linvel.is_some() || patch.angvel.is_some();
        let held = self.by_id[&id].held;
        if (!moved && !has_vel) || held {
            return;
        }
        let should_take = {
            let t = &self.by_id[&id];
            !remote && t.is_dynamic() && t.owner != self.local_peer_id && !self.passive
        };
        if should_take {
            self.take(&id);
        }
        let t = self.by_id.get_mut(&id).unwrap();
        if moved {
            if patch.pos.is_some() {
                t.pose.pos = [
                    t.entity.pos[0] as f64,
                    t.entity.pos[1] as f64,
                    t.entity.pos[2] as f64,
                ];
            }
            if patch.rot.is_some() {
                t.pose.rot = [
                    t.entity.rot[0] as f64,
                    t.entity.rot[1] as f64,
                    t.entity.rot[2] as f64,
                    t.entity.rot[3] as f64,
                ];
            }
            t.buffer.clear();
            t.playing = false;
            t.driven = false;
        }
        // Its owner moved or launched it: it rests no longer where it did.
        t.remote_asleep = false;
        if let Some(lv) = patch.linvel {
            t.pose.linvel = [lv[0] as f64, lv[1] as f64, lv[2] as f64];
        }
        if let Some(av) = patch.angvel {
            t.pose.angvel = [av[0] as f64, av[1] as f64, av[2] as f64];
        }
        let live = {
            let t = &self.by_id[&id];
            (self.simulates(t) || t.predicted) && t.is_dynamic()
        };
        let t = self.by_id.get_mut(&id).unwrap();
        // The velocity first: an engine may place a moving body by the speed it has.
        if live && t.in_backend && has_vel {
            self.backend
                .set_velocity(&id, t.pose.linvel, t.pose.angvel);
        }
        if moved && t.in_backend {
            self.backend.set_pose(&id, t.pose.pos, t.pose.rot);
        }
        if live {
            t.stir();
        }
    }

    fn on_remote_event(&mut self, event: &WorldEvent) {
        if event.name != "grab" && event.name != "release" {
            return;
        }
        let Some(ref id) = event.id else {
            return;
        };
        let (owner, is_dynamic, was_predicted) = {
            let Some(t) = self.by_id.get(id) else {
                return;
            };
            (t.owner, t.is_dynamic(), t.predicted)
        };
        if owner == self.local_peer_id {
            return;
        }
        let grabbed = event.name == "grab";
        self.by_id.get_mut(id).unwrap().peer_held = grabbed;
        if !is_dynamic {
            return;
        }
        if grabbed {
            // In their hand it is no longer physics that moves it: play their poses back.
            if was_predicted {
                self.sync_body(id);
            }
            return;
        }
        if self.passive {
            return;
        }
        if let Some(ref data) = event.data {
            if let (
                Some(WorldScalar::Number(vx)),
                Some(WorldScalar::Number(vy)),
                Some(WorldScalar::Number(vz)),
            ) = (data.get("vx"), data.get("vy"), data.get("vz"))
            {
                self.by_id.get_mut(id).unwrap().pose.linvel = [*vx, *vy, *vz];
            }
        }
        let peer_lacks_engine = self
            .peer_engines
            .as_ref()
            .is_some_and(|engines| !engines.iter().any(|e| e == &self.physics.engine));
        if peer_lacks_engine {
            // They let go of something their side cannot simulate: carry the throw on here.
            self.take(id);
        } else if !was_predicted && self.predictable(&self.by_id[id]) {
            // Thrown: simulate it here from where it is shown, until their packets say otherwise.
            self.by_id.get_mut(id).unwrap().pose.angvel = [0.0; 3];
            self.sync_body(id);
        }
    }

    fn apply_physics(&mut self, config: &WorldPhysics) {
        self.backend.configure(config);
        if config.engine == self.requested && !self.passive {
            return;
        }
        self.requested = config.engine.clone();
        self.pending = None;
        self.outputs.statuses.push(WorldRuntimeStatus {
            state: RuntimeStatusState::Loading,
            engine: config.engine.clone(),
            message: None,
        });
        match (self.create_backend)(config) {
            Ok(next) => {
                self.pending = Some(PendingBackend {
                    backend: next,
                    failed: None,
                });
            }
            Err(err) => {
                log::warn!("physics engine {:?} unavailable: {err}", config.engine);
                self.pending = Some(PendingBackend {
                    backend: Box::new(NoneBackend::new()),
                    failed: Some(err.to_string()),
                });
            }
        }
    }

    fn finish_swap(&mut self) {
        let Some(mut pending) = self.pending.take() else {
            return;
        };
        let ids: Vec<String> = self.by_id.keys().cloned().collect();
        for id in &ids {
            let can_read = {
                let t = &self.by_id[id];
                t.in_backend && t.is_dynamic() && (self.simulates(t) || t.predicted) && !t.held
            };
            if can_read {
                let mut pose = self.by_id[id].pose.clone();
                if self.backend.read_body(id, &mut pose) {
                    self.by_id.get_mut(id).unwrap().pose = pose;
                }
            }
        }
        pending.backend.configure(&self.physics);
        self.backend = pending.backend;
        self.passive = pending.failed.is_some();
        for key in std::mem::take(&mut self.overlaps) {
            self.unconfirmed.insert(key);
        }
        self.settle_sec = SETTLE_SEC;
        for id in &ids {
            self.sync_body(id);
        }
        let status = match pending.failed {
            None => WorldRuntimeStatus {
                state: RuntimeStatusState::Ready,
                engine: self.physics.engine.clone(),
                message: None,
            },
            Some(msg) => WorldRuntimeStatus {
                state: RuntimeStatusState::Unavailable,
                engine: self.physics.engine.clone(),
                message: Some(msg),
            },
        };
        self.outputs.statuses.push(status);
        self.cover_for_peer();
    }

    fn reporter(&self, a_id: &str, b_id: &str) -> Option<u8> {
        let a = self.by_id.get(a_id)?;
        let b = self.by_id.get(b_id)?;
        if a.owner == b.owner {
            Some(a.owner)
        } else if a.is_dynamic() != b.is_dynamic() {
            Some(if a.is_dynamic() { a.owner } else { b.owner })
        } else {
            Some(a.owner.min(b.owner))
        }
    }

    fn report(&mut self, kind: PhysicsContactKind, a_id: &str, b_id: &str) {
        let (Some(a), Some(b)) = (self.by_id.get(a_id), self.by_id.get(b_id)) else {
            return;
        };
        let swap = if a.is_sensor() != b.is_sensor() {
            b.is_sensor()
        } else {
            !a.is_dynamic() && b.is_dynamic()
        };
        let (first, second) = if swap { (b_id, a_id) } else { (a_id, b_id) };
        let forward = kind != PhysicsContactKind::Contact || self.contact_budget >= 1.0;
        if forward && kind == PhysicsContactKind::Contact {
            self.contact_budget -= 1.0;
        }
        self.outputs.events.push(EmittedWorldEvent {
            event: WorldEvent {
                name: kind.as_str().to_string(),
                id: Some(first.to_string()),
                other: Some(second.to_string()),
                peer_id: None,
                data: None,
            },
            forward,
        });
    }

    fn on_contact(&mut self, contact: PhysicsContact) {
        if !self.by_id.contains_key(&contact.a) || !self.by_id.contains_key(&contact.b) {
            return;
        }
        if contact.kind == PhysicsContactKind::Contact {
            if self.settle_sec > 0.0 {
                return;
            }
            let claimed = self.claim_touch(&contact.a, &contact.b)
                || self.claim_touch(&contact.b, &contact.a)
                || self.claim_hit(&contact.a, &contact.b)
                || self.claim_hit(&contact.b, &contact.a);
            // The side that takes a body over reports the touch, so the side that loses it must not.
            if claimed
                || (self.reporter(&contact.a, &contact.b) == Some(self.local_peer_id)
                    && !self.yields(&contact.a, &contact.b)
                    && !self.yields(&contact.b, &contact.a))
            {
                self.report(PhysicsContactKind::Contact, &contact.a, &contact.b);
            }
            return;
        }
        let key = overlap_key(&contact.a, &contact.b);
        if contact.kind == PhysicsContactKind::Enter {
            if !self.overlaps.insert(key.clone()) {
                return;
            }
            if self.unconfirmed.remove(&key) {
                return;
            }
        } else if !self.overlaps.remove(&key) {
            return;
        }
        if self.reporter(&contact.a, &contact.b) == Some(self.local_peer_id) {
            self.report(contact.kind, &contact.a, &contact.b);
        }
    }

    fn end_settling(&mut self) {
        let gone = std::mem::take(&mut self.unconfirmed);
        for key in gone {
            let (a, b) = split_overlap_key(&key);
            if self.reporter(a, b) == Some(self.local_peer_id) {
                self.report(PhysicsContactKind::Leave, a, b);
            }
        }
    }

    /// `mine` is a body whose touch can take another over: one this side moves.
    fn hits(&self, mine: &Tracked, other: &Tracked) -> bool {
        if self.passive
            || !self.simulates(mine)
            || !other.predicted
            || mine.is_sensor()
            || other.is_sensor()
        {
            return false;
        }
        mine.is_dynamic() || mine.held || mine.driven
    }

    /// `mine` touched a body of the friend's that this side predicts: take it over if `mine` is
    /// the one that hit. Both are dynamic in the engine, which has resolved the collision already,
    /// so the other simply goes on from its state there.
    fn claim_touch(&mut self, mine_id: &str, other_id: &str) -> bool {
        let should_claim = {
            let (Some(mine), Some(other)) = (self.by_id.get(mine_id), self.by_id.get(other_id))
            else {
                return false;
            };
            if !self.hits(mine, other) {
                return false;
            }
            let fast = hypot3(mine.pose.linvel); // Both from before this step.
            if fast < HIT_MIN_MPS {
                return false;
            }
            // They have just taken it from this side: taking it back would go on for ever.
            if self.clock_ms - other.lost_ms < CLAIM_BACK_MS && !mine.held {
                return false;
            }
            let resting =
                other.remote_asleep || self.clock_ms - other.last_heard_ms > RESTING_AFTER_MS;
            resting || mine.held || mine.driven || fast > hypot3(other.pose.linvel)
        };
        should_claim && self.take(other_id)
    }

    /// `other`, the friend's, hit `mine` harder than `mine` hit it: their side takes `mine` over
    /// and reports the touch.
    fn yields(&self, mine_id: &str, other_id: &str) -> bool {
        let (Some(mine), Some(other)) = (self.by_id.get(mine_id), self.by_id.get(other_id)) else {
            return false;
        };
        if !self.hits(mine, other) || mine.held || mine.driven {
            return false;
        }
        let fast = hypot3(other.pose.linvel);
        fast >= HIT_MIN_MPS && fast > hypot3(mine.pose.linvel)
    }

    fn claim_hit(&mut self, mine_id: &str, other_id: &str) -> bool {
        if self.passive {
            return false;
        }
        let (mine_sim, mine_ok, other_ok, mine_held_or_driven, v_before, mine_pos, mine_rest, mine_mass, other_pos, other_rest, other_mass) = {
            let (Some(mine), Some(other)) = (self.by_id.get(mine_id), self.by_id.get(other_id)) else {
                return false;
            };
            let mine_sim = self.simulates(mine);
            let mine_ok = !mine.is_sensor() && (mine.is_dynamic() || mine.held || mine.driven);
            let other_ok = other.owner != self.local_peer_id
                && !other.predicted
                && other.is_dynamic()
                && !other.is_sensor()
                && self.resting(other);
            (
                mine_sim,
                mine_ok,
                other_ok,
                mine.held || mine.driven,
                mine.pose.linvel,
                mine.pose.pos,
                mine.entity.body.as_ref().and_then(|b| b.restitution).unwrap_or(0.3) as f64,
                mine.entity.body.as_ref().and_then(|b| b.mass).unwrap_or(1.0) as f64,
                other.pose.pos,
                other.entity.body.as_ref().and_then(|b| b.restitution).unwrap_or(0.3) as f64,
                other.entity.body.as_ref().and_then(|b| b.mass).unwrap_or(1.0) as f64,
            )
        };
        if !mine_sim || !mine_ok || !other_ok || hypot3(v_before) < HIT_MIN_MPS {
            return false;
        }
        let velocity = if mine_held_or_driven {
            let dx = other_pos[0] - mine_pos[0];
            let dy = other_pos[1] - mine_pos[1];
            let dz = other_pos[2] - mine_pos[2];
            let len = (dx * dx + dy * dy + dz * dz).sqrt();
            let len = if len > 0.0 { len } else { 1.0 };
            let bounce = mine_rest.max(other_rest);
            let along = ((v_before[0] * dx + v_before[1] * dy + v_before[2] * dz) / len).max(0.0);
            let k = (along * (1.0 + bounce)) / len;
            [dx * k, dy * k, dz * k]
        } else {
            let mut scratch = BodyPose::default();
            if !self.backend.read_body(mine_id, &mut scratch) {
                return false;
            }
            let share = mine_mass / (mine_mass + other_mass);
            let vel = [
                (v_before[0] - scratch.linvel[0]) * share,
                (v_before[1] - scratch.linvel[1]) * share,
                (v_before[2] - scratch.linvel[2]) * share,
            ];
            let back = other_mass / mine_mass;
            scratch.linvel = [
                v_before[0] - vel[0] * back,
                v_before[1] - vel[1] * back,
                v_before[2] - vel[2] * back,
            ];
            self.backend
                .set_velocity(mine_id, scratch.linvel, scratch.angvel);
            vel
        };
        self.by_id.get_mut(other_id).unwrap().pose.linvel = velocity;
        self.take(other_id)
    }

    fn show(&mut self, id: &str) {
        let Some(t) = self.by_id.get_mut(id) else {
            return;
        };
        let pos = t.pose.pos_f32();
        let rot = t.pose.rot_f32();
        t.entity.pos = pos;
        t.entity.rot = rot;
        self.outputs.pose_updates.push(PoseUpdate {
            id: id.to_string(),
            pos,
            rot,
        });
    }

    fn play_back(&mut self, id: &str, now_ms: f64) {
        let (done, pos, rot, in_backend) = {
            let t = self.by_id.get_mut(id).unwrap();
            let done = t.buffer.sample(now_ms - PLAYBACK_DELAY_MS, &mut t.pose);
            (done, t.pose.pos, t.pose.rot, t.in_backend)
        };
        if in_backend {
            self.backend.set_pose(id, pos, rot);
        }
        self.show(id);
        if done {
            self.by_id.get_mut(id).unwrap().playing = false;
        }
    }

    fn out_of_bounds(pos: [f64; 3]) -> bool {
        !(pos[0].abs() <= WORLD_BOUNDS_M
            && pos[2].abs() <= WORLD_BOUNDS_M
            && pos[1] <= WORLD_BOUNDS_M
            && pos[1] >= LOWEST_Y)
    }

    fn rescue(&mut self, id: &str) {
        let angle = self.rescues as f64 * 2.4;
        self.rescues += 1;
        let t = self.by_id.get_mut(id).unwrap();
        let radius = t
            .entity
            .shape
            .as_ref()
            .map(|s| shape_bounding_radius(s, t.entity.scale.unwrap_or(1.0) as f64))
            .unwrap_or(0.0);
        t.pose.pos = [
            0.5 * angle.cos(),
            (radius + 0.3).min(WORLD_BOUNDS_M),
            0.5 * angle.sin(),
        ];
        t.pose.linvel = [0.0; 3];
        t.pose.angvel = [0.0; 3];
        self.backend.set_velocity(id, t.pose.linvel, t.pose.angvel);
        self.backend.set_pose(id, t.pose.pos, t.pose.rot);
    }

    fn glide(&mut self, id: &str, dt: f64) {
        if dt <= 0.0 {
            return;
        }
        let (done, pos, rot, in_backend) = {
            let t = self.by_id.get_mut(id).unwrap();
            let Some(ref mut goal) = t.goal else {
                return;
            };
            goal.idle_sec += dt;
            let k = if goal.left_sec > dt {
                dt / goal.left_sec
            } else {
                1.0
            };
            goal.left_sec -= dt;
            let moving = t.pose.pos != goal.pos;
            if moving {
                for i in 0..3 {
                    let d = goal.pos[i] - t.pose.pos[i];
                    t.pose.linvel[i] = (d * k) / dt;
                    t.pose.pos[i] = if k == 1.0 {
                        goal.pos[i]
                    } else {
                        t.pose.pos[i] + d * k
                    };
                }
            } else if goal.idle_sec > DRIVE_GLIDE_SEC * 2.0 {
                t.pose.linvel = [0.0; 3];
            }
            let same = t.pose.rot[0] * goal.rot[0]
                + t.pose.rot[1] * goal.rot[1]
                + t.pose.rot[2] * goal.rot[2]
                + t.pose.rot[3] * goal.rot[3];
            let u = if same < 0.0 { -k } else { k };
            let mut len_sq = 0.0;
            for i in 0..4 {
                t.pose.rot[i] = t.pose.rot[i] * (1.0 - k) + goal.rot[i] * u;
                len_sq += t.pose.rot[i] * t.pose.rot[i];
            }
            let len = len_sq.sqrt();
            let inv = if len > 0.0 { 1.0 / len } else { 1.0 };
            for r in &mut t.pose.rot {
                *r *= inv;
            }
            (goal.idle_sec > DRIVE_REST_SEC, t.pose.pos, t.pose.rot, t.in_backend)
        };
        if in_backend {
            self.backend.set_pose(id, pos, rot);
        }
        if !done {
            return;
        }
        let t = self.by_id.get_mut(id).unwrap();
        t.driven = false;
        t.pose.linvel = [0.0; 3];
        t.asleep = true;
        t.final_sends = FINAL_SENDS;
        self.show(id);
    }

    fn read_back(&mut self, id: &str) {
        let (held, driven, in_backend, is_dynamic) = {
            let t = &self.by_id[id];
            (t.held, t.driven, t.in_backend, t.is_dynamic())
        };
        if held || driven {
            self.show(id);
            return;
        }
        if !in_backend || !is_dynamic {
            self.by_id.get_mut(id).unwrap().asleep = true;
            return;
        }
        let mut pose = self.by_id[id].pose.clone();
        self.backend.read_body(id, &mut pose);
        let was_asleep = self.by_id[id].asleep;
        self.by_id.get_mut(id).unwrap().pose = pose;
        if self.by_id[id].pose.sleeping && was_asleep {
            return;
        }
        if Self::out_of_bounds(self.by_id[id].pose.pos) {
            self.rescue(id);
        }
        let t = self.by_id.get_mut(id).unwrap();
        if t.pose.sleeping {
            t.asleep = true;
        } else {
            t.stir();
        }
        self.show(id);
    }

    /// A body of the friend's that this side's engine simulates as well.
    fn read_predicted(&mut self, id: &str) {
        let (in_backend, remote_asleep, rest_pos, rest_rot) = {
            let t = &self.by_id[id];
            (t.in_backend, t.remote_asleep, t.rest_pos, t.rest_rot)
        };
        if !in_backend {
            return;
        }
        if remote_asleep {
            // Shown where its owner says it rests. Its support may differ here, or something pushed it.
            let mut scratch = BodyPose::default();
            self.backend.read_body(id, &mut scratch);
            let away = hypot3([
                scratch.pos[0] - rest_pos[0],
                scratch.pos[1] - rest_pos[1],
                scratch.pos[2] - rest_pos[2],
            ]);
            let same = scratch.rot[0] * rest_rot[0]
                + scratch.rot[1] * rest_rot[1]
                + scratch.rot[2] * rest_rot[2]
                + scratch.rot[3] * rest_rot[3];
            if !(away <= PIN_M && same.abs() >= PIN_ROT_DOT) {
                self.sync_body(id);
            }
            return;
        }
        let mut pose = self.by_id[id].pose.clone();
        self.backend.read_body(id, &mut pose);
        let was_asleep = self.by_id[id].asleep;
        if pose.sleeping && was_asleep {
            self.by_id.get_mut(id).unwrap().pose = pose;
            return;
        }
        if Self::out_of_bounds(pose.pos) {
            // Its owner brings it back. Until then it waits where it was last shown.
            let t = self.by_id.get_mut(id).unwrap();
            t.pose.pos = [
                t.entity.pos[0] as f64,
                t.entity.pos[1] as f64,
                t.entity.pos[2] as f64,
            ];
            t.pose.rot = [
                t.entity.rot[0] as f64,
                t.entity.rot[1] as f64,
                t.entity.rot[2] as f64,
                t.entity.rot[3] as f64,
            ];
            t.pose.linvel = [0.0; 3];
            t.pose.angvel = [0.0; 3];
            self.backend.set_velocity(id, t.pose.linvel, t.pose.angvel);
            self.backend.set_pose(id, t.pose.pos, t.pose.rot);
            return;
        }
        let t = self.by_id.get_mut(id).unwrap();
        t.pose = pose;
        t.asleep = t.pose.sleeping;
        self.show(id);
    }

    /// The owner's word on a body this side predicts. Its state is one latency old, and so is the
    /// body here once it has been set to it: both engines then make the same motion, so no time is
    /// estimated.
    fn reconcile(&mut self, id: &str, state: &WorldBodyState) {
        let s_pos = [state.pos[0] as f64, state.pos[1] as f64, state.pos[2] as f64];
        let s_rot = [
            state.rot[0] as f64,
            state.rot[1] as f64,
            state.rot[2] as f64,
            state.rot[3] as f64,
        ];
        let s_linvel = [
            state.linvel[0] as f64,
            state.linvel[1] as f64,
            state.linvel[2] as f64,
        ];
        if state.sleeping {
            let t = self.by_id.get_mut(id).unwrap();
            let known = t.remote_asleep && t.rest_pos == s_pos && t.rest_rot == s_rot;
            if known {
                return;
            }
            t.rest_pos = s_pos;
            t.rest_rot = s_rot;
            t.remote_asleep = true;
            self.sync_body(id);
            self.show(id);
            return;
        }
        self.by_id.get_mut(id).unwrap().remote_asleep = false;
        let mut scratch = BodyPose::default();
        if !self.backend.read_body(id, &mut scratch) {
            return;
        }
        let dx = s_pos[0] - scratch.pos[0];
        let dy = s_pos[1] - scratch.pos[1];
        let dz = s_pos[2] - scratch.pos[2];
        let k = if hypot3([dx, dy, dz]) > PREDICT_SNAP_M {
            1.0
        } else {
            PREDICT_BLEND
        };
        let pos = [
            scratch.pos[0] + dx * k,
            scratch.pos[1] + dy * k,
            scratch.pos[2] + dz * k,
        ];
        let same = scratch.rot[0] * s_rot[0]
            + scratch.rot[1] * s_rot[1]
            + scratch.rot[2] * s_rot[2]
            + scratch.rot[3] * s_rot[3];
        let u = if same < 0.0 { -k } else { k };
        let mut rot = [
            scratch.rot[0] * (1.0 - k) + s_rot[0] * u,
            scratch.rot[1] * (1.0 - k) + s_rot[1] * u,
            scratch.rot[2] * (1.0 - k) + s_rot[2] * u,
            scratch.rot[3] * (1.0 - k) + s_rot[3] * u,
        ];
        let len_sq = rot[0] * rot[0] + rot[1] * rot[1] + rot[2] * rot[2] + rot[3] * rot[3];
        let len = len_sq.sqrt();
        let inv = if len > 0.0 { 1.0 / len } else { 1.0 };
        for r in &mut rot {
            *r *= inv;
        }
        // Neither call may stop it: the pose keeps both velocities, and the spin is not on the wire.
        self.backend.set_velocity(id, s_linvel, scratch.angvel);
        self.backend.set_pose(id, pos, rot);
    }

    fn send_states(&mut self, now_ms: f64) {
        if now_ms < self.next_send_ms {
            return;
        }
        self.next_send_ms = (self.next_send_ms + STATE_INTERVAL_MS).max(now_ms);
        if !self.can_send {
            return;
        }
        let mut bodies = Vec::new();
        let ids: Vec<String> = self.by_id.keys().cloned().collect();
        for id in ids {
            let sim = self.simulates(&self.by_id[&id]);
            if !sim {
                continue;
            }
            let t = self.by_id.get_mut(&id).unwrap();
            let still = !t.held && t.asleep;
            if still {
                if t.final_sends == 0 {
                    continue;
                }
                t.final_sends -= 1;
            }
            bodies.push(WorldBodyState {
                nid: t.entity.nid,
                pos: t.pose.pos_f32(),
                rot: t.pose.rot_f32(),
                linvel: if still { [0.0; 3] } else { t.pose.linvel_f32() },
                sleeping: still,
            });
        }
        if bodies.is_empty() {
            return;
        }
        for chunk in bodies.chunks(WORLD_STATE_MAX_BODIES) {
            let pkt = WorldStatePacket {
                peer_id: self.local_peer_id,
                seq: self.seq,
                bodies: chunk.to_vec(),
            };
            match encode_world_state_packet(&pkt) {
                Ok(bytes) => {
                    self.outputs.state_packets.push(bytes);
                    self.seq = self.seq.wrapping_add(1);
                }
                Err(err) => {
                    log::warn!("failed to encode world-state packet: {err}");
                }
            }
        }
    }
}
