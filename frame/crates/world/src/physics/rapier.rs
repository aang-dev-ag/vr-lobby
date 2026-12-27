//! Native Rapier 3D (`rapier3d 0.36`) backend matching `web/src/world/physics/rapierBackend.ts`.

use std::collections::HashMap;
use std::f32::consts::{FRAC_1_SQRT_2, PI};
use std::sync::mpsc::{self, Receiver};

use rapier3d::prelude::*;
use vr_lobby_proto::world::{
    WorldBody, WorldBodyType, WorldPhysics, WorldScalar, WorldShape, WorldShapeKind,
};

use super::{BodyPose, PhysicsBackend, PhysicsContact, PhysicsContactKind};

const MAX_STEP_SEC: f64 = 1.0 / 90.0;
/// Shorter steps (deep slow motion) are accumulated until they reach this threshold.
const MIN_STEP_SEC: f64 = 1.0 / 2000.0;
const MAX_STEPS: usize = 8;
/// A kinematic body that jumps further than this in one call was teleported, not swung.
const TELEPORT_M: f64 = 0.75;
const TORUS_SEGMENTS: usize = 12;
const FLOOR_HALF_THICKNESS_M: f32 = 5.0;
const FLOOR_HALF_SIZE_M: f32 = 500.0;

struct RapierEntry {
    id: String,
    body_type: WorldBodyType,
    body: RigidBodyHandle,
    collider: ColliderHandle,
    shape_key: String,
    sensor: bool,
    has_target: bool,
    from: [f64; 3],
    from_rot: [f64; 4],
    target: [f64; 3],
    target_rot: [f64; 4],
}

#[inline]
fn finite3(v: [f64; 3]) -> bool {
    v[0].is_finite() && v[1].is_finite() && v[2].is_finite()
}

#[inline]
fn finite4(v: [f64; 4]) -> bool {
    v[0].is_finite() && v[1].is_finite() && v[2].is_finite() && v[3].is_finite()
}

#[inline]
fn to_vec(v: [f64; 3]) -> Vector {
    Vector::new(v[0] as f32, v[1] as f32, v[2] as f32)
}

#[inline]
fn to_rot(q: [f64; 4]) -> Rotation {
    Rotation::from_xyzw(q[0] as f32, q[1] as f32, q[2] as f32, q[3] as f32)
}

fn rapier_body_type(bt: WorldBodyType) -> RigidBodyType {
    match bt {
        WorldBodyType::Dynamic => RigidBodyType::Dynamic,
        WorldBodyType::Fixed => RigidBodyType::Fixed,
        WorldBodyType::Kinematic => RigidBodyType::KinematicPositionBased,
    }
}

fn collider_for(shape: &WorldShape, scale: f64) -> ColliderBuilder {
    let s = scale as f32;
    let a = shape.size.first().copied().unwrap_or(0.1) * s;
    let b = shape.size.get(1).copied().map(|v| v * s).unwrap_or(a);
    let c = shape.size.get(2).copied().map(|v| v * s).unwrap_or(a);
    match shape.kind {
        WorldShapeKind::Box => ColliderBuilder::cuboid(a / 2.0, b / 2.0, c / 2.0),
        WorldShapeKind::Sphere => ColliderBuilder::ball(a),
        WorldShapeKind::Cylinder => ColliderBuilder::cylinder(b / 2.0, a),
        WorldShapeKind::Cone => ColliderBuilder::cone(b / 2.0, a),
        WorldShapeKind::Capsule => {
            if b / 2.0 > a {
                ColliderBuilder::capsule_y(b / 2.0 - a, a)
            } else {
                ColliderBuilder::ball(a)
            }
        }
        WorldShapeKind::Torus => torus_collider(a, b),
    }
}

fn torus_collider(radius: f32, tube: f32) -> ColliderBuilder {
    let half = PI / TORUS_SEGMENTS as f32;
    let seg_half_len = radius * half.sin();
    let mid = radius * half.cos();
    let mut parts = Vec::with_capacity(TORUS_SEGMENTS);
    for i in 0..TORUS_SEGMENTS {
        let angle = 2.0 * half * i as f32;
        let pos = Vector::new(mid * angle.cos(), 0.0, mid * angle.sin());
        // Turns the capsule's +Y axis onto the ring tangent (-sin, 0, cos).
        let rot = Rotation::from_xyzw(
            angle.cos() * FRAC_1_SQRT_2,
            0.0,
            angle.sin() * FRAC_1_SQRT_2,
            FRAC_1_SQRT_2,
        );
        parts.push((
            Pose::from_parts(pos, rot),
            SharedShape::capsule_y(seg_half_len, tube),
        ));
    }
    ColliderBuilder::compound(parts)
}

fn shape_key(shape: &WorldShape, scale: f64, sensor: bool) -> String {
    let sizes = shape
        .size
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join(",");
    format!("{:?}:{sizes}:{scale}:{sensor}", shape.kind)
}

/// Native Rapier 3D backend implementing `PhysicsBackend`.
pub struct RapierBackend {
    world: PhysicsWorld,
    event_handler: ChannelEventCollector,
    collision_recv: Receiver<CollisionEvent>,
    by_id: HashMap<String, RapierEntry>,
    by_collider: HashMap<ColliderHandle, String>,
    floor_collider: Option<ColliderHandle>,
    contacts: Vec<PhysicsContact>,
    time_scale: f64,
    pending_sec: f64,
}

impl RapierBackend {
    pub fn new(config: &WorldPhysics) -> Self {
        let (col_tx, col_rx) = mpsc::channel();
        let (force_tx, _force_rx) = mpsc::channel();
        let (tear_tx, _tear_rx) = mpsc::channel();
        let event_handler = ChannelEventCollector::new(col_tx, force_tx, tear_tx);
        let mut backend = Self {
            world: PhysicsWorld::default(),
            event_handler,
            collision_recv: col_rx,
            by_id: HashMap::new(),
            by_collider: HashMap::new(),
            floor_collider: None,
            contacts: Vec::new(),
            time_scale: 1.0,
            pending_sec: 0.0,
        };
        backend.configure(config);
        backend
    }

    fn drain_rapier_events(&mut self) {
        while let Ok(event) = self.collision_recv.try_recv() {
            let (h1, h2, started) = match event {
                CollisionEvent::Started(a, b, _) => (a, b, true),
                CollisionEvent::Stopped(a, b, _) => (a, b, false),
            };
            let (Some(id_a), Some(id_b)) =
                (self.by_collider.get(&h1), self.by_collider.get(&h2))
            else {
                continue; // Floor or removed body.
            };
            let (Some(a), Some(b)) = (self.by_id.get(id_a), self.by_id.get(id_b)) else {
                continue;
            };
            if a.sensor || b.sensor {
                self.contacts.push(PhysicsContact {
                    kind: if started {
                        PhysicsContactKind::Enter
                    } else {
                        PhysicsContactKind::Leave
                    },
                    a: a.id.clone(),
                    b: b.id.clone(),
                });
            } else if started {
                self.contacts.push(PhysicsContact {
                    kind: PhysicsContactKind::Contact,
                    a: a.id.clone(),
                    b: b.id.clone(),
                });
            }
        }
    }

    fn drive_kinematics(&mut self, t: f64) {
        let s = 1.0 - t;
        for entry in self.by_id.values() {
            if !entry.has_target {
                continue;
            }
            let Some(body) = self.world.bodies.get_mut(entry.body) else {
                continue;
            };
            body.set_next_kinematic_translation(Vector::new(
                (entry.from[0] * s + entry.target[0] * t) as f32,
                (entry.from[1] * s + entry.target[1] * t) as f32,
                (entry.from[2] * s + entry.target[2] * t) as f32,
            ));
            let x = entry.from_rot[0] * s + entry.target_rot[0] * t;
            let y = entry.from_rot[1] * s + entry.target_rot[1] * t;
            let z = entry.from_rot[2] * s + entry.target_rot[2] * t;
            let w = entry.from_rot[3] * s + entry.target_rot[3] * t;
            let len = (x * x + y * y + z * z + w * w).sqrt();
            let inv = if len > 0.0 { 1.0 / len } else { 1.0 };
            body.set_next_kinematic_rotation(Rotation::from_xyzw(
                (x * inv) as f32,
                (y * inv) as f32,
                (z * inv) as f32,
                (w * inv) as f32,
            ));
        }
    }
}

impl PhysicsBackend for RapierBackend {
    fn engine(&self) -> &str {
        "rapier"
    }

    fn configure(&mut self, config: &WorldPhysics) {
        self.world.gravity = Vector::new(config.gravity[0], config.gravity[1], config.gravity[2]);
        self.time_scale = (config.time_scale.unwrap_or(1.0) as f64).max(0.0);
        let iterations = match config.params.as_ref().and_then(|p| p.get("iterations")) {
            Some(WorldScalar::Number(v)) if v.is_finite() => {
                v.round().clamp(1.0, 32.0) as usize
            }
            _ => 4,
        };
        self.world.integration_parameters.num_solver_iterations = iterations;

        if config.floor.unwrap_or(true) {
            if self.floor_collider.is_none() {
                let floor = ColliderBuilder::cuboid(
                    FLOOR_HALF_SIZE_M,
                    FLOOR_HALF_THICKNESS_M,
                    FLOOR_HALF_SIZE_M,
                )
                .translation(Vector::new(0.0, -FLOOR_HALF_THICKNESS_M, 0.0))
                .restitution(0.0)
                .friction(2.0)
                .friction_combine_rule(CoefficientCombineRule::Min)
                .restitution_combine_rule(CoefficientCombineRule::Max);
                self.floor_collider = Some(self.world.colliders.insert(floor));
            }
        } else if let Some(handle) = self.floor_collider.take() {
            self.world.colliders.remove(
                handle,
                &mut self.world.islands,
                &mut self.world.bodies,
                &mut self.world.soft_bodies,
                true,
            );
        }

        for entry in self.by_id.values() {
            if entry.body_type == WorldBodyType::Dynamic {
                if let Some(body) = self.world.bodies.get_mut(entry.body) {
                    body.wake_up(true);
                }
            }
        }
    }

    fn add_body(
        &mut self,
        id: &str,
        spec: &WorldBody,
        shape: &WorldShape,
        scale: f64,
        pose: &BodyPose,
    ) {
        let sensor = spec.sensor.unwrap_or(false);
        let key = shape_key(shape, scale, sensor);
        let rb_type = rapier_body_type(spec.body_type);

        let needs_recreate = self
            .by_id
            .get(id)
            .is_some_and(|existing| existing.shape_key != key);
        if needs_recreate {
            self.remove_body(id);
        }

        if let Some(entry) = self.by_id.get_mut(id) {
            if entry.body_type != spec.body_type {
                if let Some(body) = self.world.bodies.get_mut(entry.body) {
                    body.set_body_type(rb_type, true);
                }
            }
            entry.body_type = spec.body_type;
            entry.has_target = false;
        } else {
            let body_handle = self.world.bodies.insert(
                RigidBodyBuilder::new(rb_type).ccd_enabled(spec.body_type == WorldBodyType::Dynamic),
            );
            let active_types = ActiveCollisionTypes::default()
                | ActiveCollisionTypes::KINEMATIC_KINEMATIC
                | ActiveCollisionTypes::KINEMATIC_FIXED;
            let collider_desc = collider_for(shape, scale)
                .sensor(sensor)
                .active_events(ActiveEvents::COLLISION_EVENTS)
                .active_collision_types(active_types)
                .friction_combine_rule(CoefficientCombineRule::Min)
                .restitution_combine_rule(CoefficientCombineRule::Max);
            let collider_handle = self.world.colliders.insert_with_parent(
                collider_desc,
                body_handle,
                &mut self.world.bodies,
            );
            self.by_collider.insert(collider_handle, id.to_string());
            self.by_id.insert(
                id.to_string(),
                RapierEntry {
                    id: id.to_string(),
                    body_type: spec.body_type,
                    body: body_handle,
                    collider: collider_handle,
                    shape_key: key,
                    sensor,
                    has_target: false,
                    from: [0.0; 3],
                    from_rot: [0.0, 0.0, 0.0, 1.0],
                    target: [0.0; 3],
                    target_rot: [0.0, 0.0, 0.0, 1.0],
                },
            );
        }

        let entry = &self.by_id[id];
        if let Some(collider) = self.world.colliders.get_mut(entry.collider) {
            collider.set_mass(spec.mass.unwrap_or(1.0).max(1e-6));
            collider.set_restitution(spec.restitution.unwrap_or(0.3));
            collider.set_friction(spec.friction.unwrap_or(0.6));
        }
        if let Some(body) = self.world.bodies.get_mut(entry.body) {
            body.set_linear_damping(spec.linear_damping.unwrap_or(0.05));
            body.set_angular_damping(spec.angular_damping.unwrap_or(0.05));
            body.set_gravity_scale(spec.gravity_scale.unwrap_or(1.0), true);
            body.enable_ccd(spec.body_type == WorldBodyType::Dynamic);
            body.set_translation(to_vec(pose.pos), true);
            body.set_rotation(to_rot(pose.rot), true);
            body.recompute_mass_properties_from_colliders(&self.world.colliders);
            if spec.body_type == WorldBodyType::Dynamic {
                body.set_linvel(to_vec(pose.linvel), true);
                body.set_angvel(to_vec(pose.angvel), true);
                let moving = pose.linvel.iter().any(|&v| v != 0.0)
                    || pose.angvel.iter().any(|&v| v != 0.0);
                if pose.sleeping && !moving {
                    body.sleep();
                }
            }
        }
    }

    fn remove_body(&mut self, id: &str) {
        let Some(entry) = self.by_id.remove(id) else {
            return;
        };
        self.by_collider.remove(&entry.collider);
        self.world.bodies.remove(
            entry.body,
            &mut self.world.islands,
            &mut self.world.colliders,
            &mut self.world.impulse_joints,
            &mut self.world.multibody_joints,
            &mut self.world.soft_bodies,
            true,
        );
    }

    fn set_pose(&mut self, id: &str, pos: [f64; 3], rot: [f64; 4]) {
        if !finite3(pos) || !finite4(rot) {
            return;
        }
        let Some(entry) = self.by_id.get_mut(id) else {
            return;
        };
        let Some(body) = self.world.bodies.get_mut(entry.body) else {
            return;
        };
        if entry.body_type == WorldBodyType::Kinematic {
            let at = body.translation();
            let far = (pos[0] - at.x as f64)
                .abs()
                .max((pos[1] - at.y as f64).abs())
                .max((pos[2] - at.z as f64).abs());
            if far <= TELEPORT_M && self.time_scale > 0.0 {
                entry.target = pos;
                entry.target_rot = rot;
                entry.has_target = true;
                return;
            }
            entry.has_target = false;
        }
        body.set_translation(to_vec(pos), true);
        body.set_rotation(to_rot(rot), true);
    }

    fn set_velocity(&mut self, id: &str, linvel: [f64; 3], angvel: [f64; 3]) {
        if !finite3(linvel) || !finite3(angvel) {
            return;
        }
        let Some(entry) = self.by_id.get(id) else {
            return;
        };
        if entry.body_type != WorldBodyType::Dynamic {
            return;
        }
        if let Some(body) = self.world.bodies.get_mut(entry.body) {
            body.set_linvel(to_vec(linvel), true);
            body.set_angvel(to_vec(angvel), true);
        }
    }

    fn apply_impulse(&mut self, id: &str, impulse: [f64; 3]) {
        if !finite3(impulse) {
            return;
        }
        let Some(entry) = self.by_id.get(id) else {
            return;
        };
        if entry.body_type != WorldBodyType::Dynamic {
            return;
        }
        if let Some(body) = self.world.bodies.get_mut(entry.body) {
            body.apply_impulse(to_vec(impulse), true);
        }
    }

    fn step(&mut self, dt_sec: f64) {
        if dt_sec <= 0.0 || dt_sec.is_nan() {
            return;
        }
        self.pending_sec = (self.pending_sec + dt_sec * self.time_scale).min(MAX_STEPS as f64 * MAX_STEP_SEC);
        if self.pending_sec < MIN_STEP_SEC {
            return;
        }
        let steps = ((self.pending_sec / MAX_STEP_SEC - 1e-6).ceil() as usize).max(1);
        self.world.integration_parameters.dt = (self.pending_sec / steps as f64) as f32;
        self.pending_sec = 0.0;

        for entry in self.by_id.values_mut() {
            if !entry.has_target {
                continue;
            }
            let Some(body) = self.world.bodies.get(entry.body) else {
                continue;
            };
            let at = body.translation();
            entry.from = [at.x as f64, at.y as f64, at.z as f64];
            let r = body.rotation();
            let same = r.x as f64 * entry.target_rot[0]
                + r.y as f64 * entry.target_rot[1]
                + r.z as f64 * entry.target_rot[2]
                + r.w as f64 * entry.target_rot[3];
            let sign = if same < 0.0 { -1.0 } else { 1.0 };
            entry.from_rot = [
                r.x as f64 * sign,
                r.y as f64 * sign,
                r.z as f64 * sign,
                r.w as f64 * sign,
            ];
        }

        for i in 1..=steps {
            self.drive_kinematics(i as f64 / steps as f64);
            self.world.step_with_events(&(), &self.event_handler);
            self.drain_rapier_events();
        }
        for entry in self.by_id.values_mut() {
            entry.has_target = false;
        }
    }

    fn read_body(&self, id: &str, out: &mut BodyPose) -> bool {
        let Some(entry) = self.by_id.get(id) else {
            return false;
        };
        let Some(body) = self.world.bodies.get(entry.body) else {
            return false;
        };
        if entry.has_target {
            out.pos = entry.target;
            out.rot = entry.target_rot;
        } else {
            let p = body.translation();
            out.pos = [p.x as f64, p.y as f64, p.z as f64];
            let r = body.rotation();
            out.rot = [r.x as f64, r.y as f64, r.z as f64, r.w as f64];
        }
        let v = body.linvel();
        out.linvel = [v.x as f64, v.y as f64, v.z as f64];
        let w = body.angvel();
        out.angvel = [w.x as f64, w.y as f64, w.z as f64];
        out.sleeping = if entry.body_type == WorldBodyType::Dynamic {
            body.is_sleeping()
        } else {
            !entry.has_target
        };
        true
    }

    fn drain_contacts(&mut self) -> Vec<PhysicsContact> {
        std::mem::take(&mut self.contacts)
    }
}
