//! Velocity-preserving no-op physics backend. Exact port of `web/src/world/physics/noneBackend.ts`.

use std::collections::HashMap;

use vr_lobby_proto::world::{WorldBody, WorldPhysics, WorldShape};

use super::{BodyPose, PhysicsBackend, PhysicsContact};

/// No simulation: bodies stay where they are put. Velocities are remembered (not acted on) so
/// swapping to `none` and back lets a body carry on where it stopped. Everything reads as
/// sleeping, and nothing is ever reported as touching.
#[derive(Default)]
pub struct NoneBackend {
    bodies: HashMap<String, BodyPose>,
}

impl NoneBackend {
    pub fn new() -> Self {
        Self::default()
    }
}

impl PhysicsBackend for NoneBackend {
    fn engine(&self) -> &str {
        "none"
    }

    fn configure(&mut self, _config: &WorldPhysics) {}

    fn add_body(
        &mut self,
        id: &str,
        _body: &WorldBody,
        _shape: &WorldShape,
        _scale: f64,
        pose: &BodyPose,
    ) {
        let mut own = pose.clone();
        own.sleeping = true;
        self.bodies.insert(id.to_string(), own);
    }

    fn remove_body(&mut self, id: &str) {
        self.bodies.remove(id);
    }

    fn set_pose(&mut self, id: &str, pos: [f64; 3], rot: [f64; 4]) {
        if let Some(body) = self.bodies.get_mut(id) {
            body.pos = pos;
            body.rot = rot;
        }
    }

    fn set_velocity(&mut self, id: &str, linvel: [f64; 3], angvel: [f64; 3]) {
        if let Some(body) = self.bodies.get_mut(id) {
            body.linvel = linvel;
            body.angvel = angvel;
        }
    }

    fn apply_impulse(&mut self, _id: &str, _impulse: [f64; 3]) {}

    fn step(&mut self, _dt_sec: f64) {}

    fn read_body(&self, id: &str, out: &mut BodyPose) -> bool {
        let Some(body) = self.bodies.get(id) else {
            return false;
        };
        *out = body.clone();
        true
    }

    fn drain_contacts(&mut self) -> Vec<PhysicsContact> {
        Vec::new()
    }
}
