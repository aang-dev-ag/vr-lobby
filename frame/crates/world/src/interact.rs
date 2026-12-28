//! Pointing at, picking up, pulling, carrying, and throwing grabbable world entities.
//! Exact Rust port of `web/src/world/worldInteract.ts`.

use std::collections::{BTreeMap, BTreeSet};

use glam::{Quat, Vec3};
use vr_lobby_proto::world::{WorldEvent, WorldScalar, WorldScalars};

use crate::runtime::WorldRuntime;
use crate::shape_math::{distance_to_shape, ray_to_shape, shape_bounding_radius};

/// A hand this close to a thing's surface takes that thing, whatever its ray points at.
pub const REACH_M: f64 = 0.08;
const THROW_WINDOW_MS: f64 = 100.0;
/// Faster than anyone throws: above this it is a tracking glitch.
const MAX_THROW_MPS: f64 = 20.0;
const MAX_THROW_RPS: f64 = 40.0;
/// How quickly something picked up from afar comes to the hand.
pub const PULL_RATE: f64 = 14.0;
const FOLLOW_RATE: f64 = 30.0;
/// The mouse carries things at the distance they were picked up, within reason.
const FLAT_MIN_M: f32 = 0.6;
const FLAT_MAX_M: f32 = 5.0;
/// The mouse has to rest on a thing this long to count as pointing at it.
const POINTED_MS: f64 = 200.0;

const THROW_SAMPLES: usize = 24;

/// Interaction input source (`left` hand, `right` hand, or `flat` desktop pointer).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum InteractSource {
    Left,
    Right,
    Flat,
}

impl InteractSource {
    pub const ALL: [Self; 3] = [Self::Left, Self::Right, Self::Flat];
}

/// Local VR hand slot.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum InteractHand {
    Left,
    Right,
}

impl InteractHand {
    pub fn as_source(self) -> InteractSource {
        match self {
            Self::Left => InteractSource::Left,
            Self::Right => InteractSource::Right,
        }
    }
}

/// Linear regression throw velocity and angular velocity estimator over the last `100 ms`.
#[derive(Clone, Debug)]
pub struct ThrowEstimator {
    times: [f64; THROW_SAMPLES],
    poses: [[f64; 7]; THROW_SAMPLES],
    head: usize,
    count: usize,
}

impl Default for ThrowEstimator {
    fn default() -> Self {
        Self::new()
    }
}

impl ThrowEstimator {
    pub fn new() -> Self {
        Self {
            times: [0.0; THROW_SAMPLES],
            poses: [[0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0]; THROW_SAMPLES],
            head: 0,
            count: 0,
        }
    }

    pub fn reset(&mut self) {
        self.count = 0;
    }

    pub fn push(&mut self, now_ms: f64, pos: [f64; 3], rot: [f64; 4]) {
        if self.count > 0 && now_ms <= self.times[(self.head + THROW_SAMPLES - 1) % THROW_SAMPLES] {
            return;
        }
        self.times[self.head] = now_ms;
        self.poses[self.head] = [pos[0], pos[1], pos[2], rot[0], rot[1], rot[2], rot[3]];
        self.head = (self.head + 1) % THROW_SAMPLES;
        self.count = (self.count + 1).min(THROW_SAMPLES);
    }

    /// Returns `(linvel, angvel)` in m/s and rad/s; zeros without enough recent movement.
    pub fn estimate(&self, now_ms: f64) -> ([f64; 3], [f64; 3]) {
        let mut linvel = [0.0; 3];
        let mut angvel = [0.0; 3];
        let mut n = 0usize;
        let mut mean_t = 0.0;
        while n < self.count {
            let i = (self.head + THROW_SAMPLES - 1 - n) % THROW_SAMPLES;
            if now_ms - self.times[i] > THROW_WINDOW_MS {
                break;
            }
            mean_t += self.times[i];
            n += 1;
        }
        if n < 2 {
            return (linvel, angvel);
        }
        mean_t /= n as f64;
        let mut spread = 0.0;
        for k in 0..n {
            let i = (self.head + THROW_SAMPLES - 1 - k) % THROW_SAMPLES;
            let t = (self.times[i] - mean_t) / 1000.0;
            spread += t * t;
            for c in 0..3 {
                linvel[c] += t * self.poses[i][c];
            }
        }
        if spread > 0.0 {
            for c in &mut linvel {
                *c /= spread;
            }
        } else {
            linvel = [0.0; 3];
        }

        let newest = (self.head + THROW_SAMPLES - 1) % THROW_SAMPLES;
        let oldest = (self.head + THROW_SAMPLES - n) % THROW_SAMPLES;
        let [_, _, _, ax, ay, az, aw] = self.poses[oldest];
        let [_, _, _, bx, by, bz, bw] = self.poses[newest];
        let x = -bw * ax + bx * aw - by * az + bz * ay;
        let y = -bw * ay + bx * az + by * aw - bz * ax;
        let z = -bw * az - bx * ay + by * ax + bz * aw;
        let w = bw * aw + bx * ax + by * ay + bz * az;
        let s = (x * x + y * y + z * z).sqrt();
        let dt_ms = self.times[newest] - self.times[oldest];
        if s > 1e-6 && dt_ms > 0.0 {
            let rate = (2.0 * s.atan2(w.abs()) * 1000.0) / dt_ms;
            let k = (if w < 0.0 { -1.0 } else { 1.0 } * rate) / s;
            angvel = [x * k, y * k, z * k];
        }
        limit_vec3(&mut linvel, MAX_THROW_MPS);
        limit_vec3(&mut angvel, MAX_THROW_RPS);
        (linvel, angvel)
    }
}

fn limit_vec3(v: &mut [f64; 3], most: f64) {
    let len = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    if len <= most {
        return;
    }
    let scale = most / len;
    v[0] *= scale;
    v[1] *= scale;
    v[2] *= scale;
}

/// Default ray pick against the runtime's non-sensor primitive shapes.
pub fn pick_entity(origin: Vec3, direction: Vec3, runtime: &WorldRuntime) -> Option<(String, f32)> {
    let o = [origin.x as f64, origin.y as f64, origin.z as f64];
    let d = [direction.x as f64, direction.y as f64, direction.z as f64];
    let mut best: Option<(String, f64)> = None;
    for entity in runtime.entities() {
        let Some(ref shape) = entity.shape else {
            continue;
        };
        if entity.body.as_ref().is_some_and(|b| b.sensor == Some(true)) {
            continue;
        }
        let pose = runtime.pose(&entity.id);
        let (pos, rot) = match pose {
            Some(p) => (p.pos, p.rot),
            None => (
                [entity.pos[0] as f64, entity.pos[1] as f64, entity.pos[2] as f64],
                [
                    entity.rot[0] as f64,
                    entity.rot[1] as f64,
                    entity.rot[2] as f64,
                    entity.rot[3] as f64,
                ],
            ),
        };
        let dist = ray_to_shape(o, d, shape, entity.scale.unwrap_or(1.0) as f64, pos, rot, 0.0);
        if dist < 0.0 {
            continue;
        }
        if best.as_ref().is_none_or(|(_, b)| dist < *b) {
            best = Some((entity.id.clone(), dist));
        }
    }
    best.map(|(id, d)| (id, d as f32))
}

#[derive(Clone, Copy, Debug, Default)]
struct HandState {
    tracked: bool,
    pos: Vec3,
    quat: Quat,
}

struct Hold {
    id: String,
    offset: Vec3,
    turn: Quat,
    pulling: bool,
    distance: f32,
    throwing: ThrowEstimator,
}

struct LookState {
    id: Option<String>,
    since_ms: f64,
    last_ms: f64,
}

struct RestedState {
    id: Option<String>,
    at_ms: f64,
}

/// Grab, pull, carry, hover-highlight, and throw state machine driven before `WorldRuntime::step`.
pub struct WorldInteract {
    aims: BTreeMap<InteractSource, String>,
    holds: BTreeMap<InteractSource, Hold>,
    hands: [HandState; 2],
    flat_origin: Vec3,
    flat_dir: Vec3,
    highlighted: BTreeSet<String>,
    now_ms: f64,
    look: LookState,
    rested: RestedState,
    events: Vec<WorldEvent>,
}

impl Default for WorldInteract {
    fn default() -> Self {
        Self::new()
    }
}

impl WorldInteract {
    pub fn new() -> Self {
        Self {
            aims: BTreeMap::new(),
            holds: BTreeMap::new(),
            hands: [
                HandState {
                    tracked: false,
                    pos: Vec3::ZERO,
                    quat: Quat::IDENTITY,
                },
                HandState {
                    tracked: false,
                    pos: Vec3::ZERO,
                    quat: Quat::IDENTITY,
                },
            ],
            flat_origin: Vec3::ZERO,
            flat_dir: Vec3::NEG_Z,
            highlighted: BTreeSet::new(),
            now_ms: 0.0,
            look: LookState {
                id: None,
                since_ms: 0.0,
                last_ms: 0.0,
            },
            rested: RestedState {
                id: None,
                at_ms: f64::NEG_INFINITY,
            },
            events: Vec::new(),
        }
    }

    pub fn is_holding(&self, source: InteractSource) -> bool {
        self.holds.contains_key(&source)
    }

    /// Set of entity IDs currently hovered by an empty hand or ray (refreshed by `update`).
    pub fn highlighted(&self) -> &BTreeSet<String> {
        &self.highlighted
    }

    /// Drains locally generated `grab` and `release` events (all meant to be forwarded).
    pub fn drain_events(&mut self) -> Vec<WorldEvent> {
        std::mem::take(&mut self.events)
    }

    /// Entity a source is holding, else reaching for, else pointing at.
    pub fn focus(&self, source: InteractSource, runtime: &WorldRuntime) -> Option<String> {
        self.holds
            .get(&source)
            .map(|h| h.id.clone())
            .or_else(|| self.in_reach(source, runtime))
            .or_else(|| self.aims.get(&source).cloned())
    }

    /// Entity the mouse last rested on (grabbable or not) at `since_ms` or later.
    pub fn recently_pointed_at(&self, since_ms: f64, runtime: &WorldRuntime) -> Option<String> {
        let on_look = self.look.id.is_some()
            && self.look.last_ms - self.look.since_ms >= POINTED_MS
            && self.look.last_ms >= since_ms;
        let id = if on_look {
            self.look.id.as_deref()
        } else if self.rested.at_ms >= since_ms {
            self.rested.id.as_deref()
        } else {
            None
        };
        id.filter(|id| runtime.entity(id).is_some())
            .map(|s| s.to_string())
    }

    pub fn aim(&mut self, source: InteractSource, origin: Vec3, direction: Vec3, runtime: &WorldRuntime) -> Option<f32> {
        self.aim_with_pick(source, origin, direction, runtime, |o, d| {
            pick_entity(o, d, runtime)
        })
    }

    pub fn aim_with_pick<F>(
        &mut self,
        source: InteractSource,
        origin: Vec3,
        direction: Vec3,
        runtime: &WorldRuntime,
        pick: F,
    ) -> Option<f32>
    where
        F: FnOnce(Vec3, Vec3) -> Option<(String, f32)>,
    {
        self.aims.remove(&source);
        if source == InteractSource::Flat {
            self.flat_origin = origin;
            self.flat_dir = direction;
        }
        if let Some(hold) = self.holds.get(&source) {
            if source != InteractSource::Flat {
                return None;
            }
            let id = hold.id.clone();
            let dist = hold.distance;
            self.note_look(Some(id));
            return Some(dist);
        }
        if self.in_reach(source, runtime).is_some() {
            return Some(0.0);
        }
        let hit = pick(origin, direction);
        if source == InteractSource::Flat {
            self.note_look(hit.as_ref().map(|(id, _)| id.clone()));
        }
        let (id, distance) = hit?;
        if runtime.entity(&id)?.grabbable != Some(true) {
            return None;
        }
        self.aims.insert(source, id);
        Some(distance)
    }

    pub fn clear_aim(&mut self, source: InteractSource) {
        self.aims.remove(&source);
    }

    pub fn set_local_hand(&mut self, hand: InteractHand, position: Option<Vec3>, quaternion: Option<Quat>) {
        let idx = match hand {
            InteractHand::Left => 0,
            InteractHand::Right => 1,
        };
        let state = &mut self.hands[idx];
        match (position, quaternion) {
            (Some(pos), Some(quat)) => {
                state.tracked = true;
                state.pos = pos;
                state.quat = quat;
            }
            _ => {
                state.tracked = false;
            }
        }
    }

    pub fn press(&mut self, source: InteractSource, runtime: &mut WorldRuntime) -> bool {
        if self.holds.contains_key(&source) {
            if source == InteractSource::Flat {
                self.release(source, runtime);
            }
            return true;
        }
        let near = self.in_reach(source, runtime);
        let Some(id) = near.clone().or_else(|| self.aims.get(&source).cloned()) else {
            return false;
        };
        let (grabbable, radius, obj_pos, obj_rot) = {
            let Some(entity) = runtime.entity(&id) else {
                return false;
            };
            let radius = entity
                .shape
                .as_ref()
                .map(|s| shape_bounding_radius(s, entity.scale.unwrap_or(1.0) as f64) as f32)
                .unwrap_or(0.0);
            let (pos, rot) = match runtime.pose(&id) {
                Some(p) => (
                    Vec3::new(p.pos[0] as f32, p.pos[1] as f32, p.pos[2] as f32),
                    Quat::from_xyzw(
                        p.rot[0] as f32,
                        p.rot[1] as f32,
                        p.rot[2] as f32,
                        p.rot[3] as f32,
                    ),
                ),
                None => (Vec3::from_array(entity.pos), Quat::from_array(entity.rot)),
            };
            (entity.grabbable == Some(true), radius, pos, rot)
        };
        if !grabbable {
            return false;
        }
        // Hand-to-hand transfer without dropping the entity.
        self.holds.retain(|_, hold| hold.id != id);
        if !runtime.grab(&id) {
            return false;
        }
        let mut hold = Hold {
            id: id.clone(),
            offset: Vec3::ZERO,
            turn: obj_rot,
            pulling: near.is_none(),
            distance: 0.0,
            throwing: ThrowEstimator::new(),
        };
        match source {
            InteractSource::Flat => {
                hold.distance = obj_pos.distance(self.flat_origin).clamp(FLAT_MIN_M, FLAT_MAX_M);
            }
            InteractSource::Left | InteractSource::Right => {
                let hand = self.hand_state(source);
                let inv_hand = hand.quat.inverse();
                hold.turn = inv_hand * hold.turn;
                if near.is_some() {
                    hold.offset = inv_hand * (obj_pos - hand.pos);
                } else {
                    hold.offset = Vec3::new(0.0, 0.03, -0.08 - radius);
                }
            }
        }
        self.holds.insert(source, hold);
        self.aims.remove(&source);
        self.events.push(WorldEvent {
            name: "grab".to_string(),
            id: Some(id),
            other: None,
            peer_id: Some(runtime.local_peer_id()),
            data: None,
        });
        true
    }

    pub fn release(&mut self, source: InteractSource, runtime: &mut WorldRuntime) {
        self.let_go(source, true, runtime);
    }

    /// Puts everything down without throwing it (session ended, tracking lost).
    pub fn release_all(&mut self, runtime: &mut WorldRuntime) {
        for source in InteractSource::ALL {
            self.let_go(source, false, runtime);
        }
    }

    /// Moves held entities and refreshes the hover highlight set. Call before `WorldRuntime::step`.
    pub fn update(&mut self, dt_sec: f64, now_ms: f64, runtime: &mut WorldRuntime) {
        self.now_ms = now_ms;
        self.highlighted.clear();
        for source in InteractSource::ALL {
            if let Some(hold_id) = self.holds.get(&source).map(|h| h.id.clone()) {
                if runtime.is_held(&hold_id) {
                    self.carry(source, dt_sec, runtime);
                } else {
                    self.holds.remove(&source);
                }
                continue;
            }
            if let Some(id) = self
                .in_reach(source, runtime)
                .or_else(|| self.aims.get(&source).cloned())
            {
                self.highlighted.insert(id);
            }
        }
    }

    fn note_look(&mut self, id: Option<String>) {
        if id != self.look.id {
            if let Some(prev) = self.look.id.take() {
                if self.now_ms - self.look.since_ms >= POINTED_MS {
                    self.rested.id = Some(prev);
                    self.rested.at_ms = self.now_ms;
                }
            }
            self.look.id = id;
            self.look.since_ms = self.now_ms;
        }
        self.look.last_ms = self.now_ms;
    }

    fn hand_state(&self, source: InteractSource) -> HandState {
        match source {
            InteractSource::Left => self.hands[0],
            InteractSource::Right => self.hands[1],
            InteractSource::Flat => HandState::default(),
        }
    }

    fn let_go(&mut self, source: InteractSource, thrown: bool, runtime: &mut WorldRuntime) {
        let Some(hold) = self.holds.remove(&source) else {
            return;
        };
        if !runtime.is_held(&hold.id) {
            return;
        }
        let (linvel, angvel) = if thrown {
            hold.throwing.estimate(self.now_ms)
        } else {
            ([0.0; 3], [0.0; 3])
        };
        runtime.release(&hold.id, linvel, angvel);
        let mut data = WorldScalars::new();
        data.insert("vx".to_string(), WorldScalar::Number(linvel[0]));
        data.insert("vy".to_string(), WorldScalar::Number(linvel[1]));
        data.insert("vz".to_string(), WorldScalar::Number(linvel[2]));
        self.events.push(WorldEvent {
            name: "release".to_string(),
            id: Some(hold.id),
            other: None,
            peer_id: Some(runtime.local_peer_id()),
            data: Some(data),
        });
    }

    fn carry(&mut self, source: InteractSource, dt_sec: f64, runtime: &mut WorldRuntime) {
        let flat_origin = self.flat_origin;
        let flat_dir = self.flat_dir;
        let hand = self.hand_state(source);
        let now_ms = self.now_ms;
        let Some(hold) = self.holds.get_mut(&source) else {
            return;
        };
        let Some(pose) = runtime.pose(&hold.id) else {
            return;
        };
        let current_pos = Vec3::new(pose.pos[0] as f32, pose.pos[1] as f32, pose.pos[2] as f32);
        let (mut target, turn) = if source == InteractSource::Flat {
            (flat_dir * hold.distance + flat_origin, hold.turn)
        } else {
            if !hand.tracked {
                return;
            }
            (hand.quat * hold.offset + hand.pos, hand.quat * hold.turn)
        };
        // The throw follows the hand itself, not the smoothing below.
        let raw_pos = [target.x as f64, target.y as f64, target.z as f64];
        let raw_rot = [turn.x as f64, turn.y as f64, turn.z as f64, turn.w as f64];
        hold.throwing.push(now_ms, raw_pos, raw_rot);
        if hold.pulling || source == InteractSource::Flat {
            let rate = if hold.pulling && source != InteractSource::Flat {
                PULL_RATE
            } else {
                FOLLOW_RATE
            };
            let k = (1.0 - (-rate * dt_sec).exp()) as f32;
            if hold.pulling && current_pos.distance(target) < 0.02 {
                hold.pulling = false;
            }
            target = current_pos.lerp(target, k);
        }
        let smoothed_pos = [target.x as f64, target.y as f64, target.z as f64];
        let id = hold.id.clone();
        runtime.move_held(&id, smoothed_pos, raw_rot);
    }

    fn in_reach(&self, source: InteractSource, runtime: &WorldRuntime) -> Option<String> {
        if source == InteractSource::Flat || self.holds.contains_key(&source) {
            return None;
        }
        let hand = self.hand_state(source);
        if !hand.tracked {
            return None;
        }
        let point = [hand.pos.x as f64, hand.pos.y as f64, hand.pos.z as f64];
        let mut best: Option<String> = None;
        let mut best_dist = REACH_M;
        for entity in runtime.entities() {
            if entity.grabbable != Some(true) {
                continue;
            }
            let Some(ref shape) = entity.shape else {
                continue;
            };
            let (pos, rot) = match runtime.pose(&entity.id) {
                Some(p) => (p.pos, p.rot),
                None => (
                    [entity.pos[0] as f64, entity.pos[1] as f64, entity.pos[2] as f64],
                    [
                        entity.rot[0] as f64,
                        entity.rot[1] as f64,
                        entity.rot[2] as f64,
                        entity.rot[3] as f64,
                    ],
                ),
            };
            let d = distance_to_shape(point, shape, entity.scale.unwrap_or(1.0) as f64, pos, rot);
            if d < best_dist {
                best_dist = d;
                best = Some(entity.id.clone());
            }
        }
        best
    }
}
