//! Pluggable physics backend trait and built-in engine registry (`none`, `simple`, `rapier`).

pub mod none;
pub mod rapier;
pub mod simple;

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use vr_lobby_proto::world::{WorldBody, WorldPhysics, WorldShape};

pub use none::NoneBackend;
pub use rapier::RapierBackend;
pub use simple::{SimpleBackend, SIMPLE_SUBSTEP_SEC};

/// Pose and velocity of a rigid body in room space (`f64` for solver precision).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BodyPose {
    pub pos: [f64; 3],
    pub rot: [f64; 4],
    pub linvel: [f64; 3],
    pub angvel: [f64; 3],
    pub sleeping: bool,
}

impl Default for BodyPose {
    fn default() -> Self {
        Self {
            pos: [0.0, 0.0, 0.0],
            rot: [0.0, 0.0, 0.0, 1.0],
            linvel: [0.0, 0.0, 0.0],
            angvel: [0.0, 0.0, 0.0],
            sleeping: false,
        }
    }
}

impl BodyPose {
    pub fn from_f32(pos: [f32; 3], rot: [f32; 4]) -> Self {
        Self {
            pos: [pos[0] as f64, pos[1] as f64, pos[2] as f64],
            rot: [rot[0] as f64, rot[1] as f64, rot[2] as f64, rot[3] as f64],
            ..Self::default()
        }
    }

    pub fn pos_f32(&self) -> [f32; 3] {
        [self.pos[0] as f32, self.pos[1] as f32, self.pos[2] as f32]
    }

    pub fn rot_f32(&self) -> [f32; 4] {
        [
            self.rot[0] as f32,
            self.rot[1] as f32,
            self.rot[2] as f32,
            self.rot[3] as f32,
        ]
    }

    pub fn linvel_f32(&self) -> [f32; 3] {
        [
            self.linvel[0] as f32,
            self.linvel[1] as f32,
            self.linvel[2] as f32,
        ]
    }
}

/// Kind of contact reported by a physics backend.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PhysicsContactKind {
    Contact,
    Enter,
    Leave,
}

impl PhysicsContactKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Contact => "contact",
            Self::Enter => "enter",
            Self::Leave => "leave",
        }
    }
}

/// A newly begun contact or sensor overlap change between two bodies (never the floor).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhysicsContact {
    pub kind: PhysicsContactKind,
    pub a: String,
    pub b: String,
}

/// One pluggable physics engine behind `WorldRuntime`.
pub trait PhysicsBackend: Send {
    fn engine(&self) -> &str;
    fn configure(&mut self, config: &WorldPhysics);
    fn add_body(
        &mut self,
        id: &str,
        body: &WorldBody,
        shape: &WorldShape,
        scale: f64,
        pose: &BodyPose,
    );
    fn remove_body(&mut self, id: &str);
    fn set_pose(&mut self, id: &str, pos: [f64; 3], rot: [f64; 4]);
    fn set_velocity(&mut self, id: &str, linvel: [f64; 3], angvel: [f64; 3]);
    fn apply_impulse(&mut self, id: &str, impulse: [f64; 3]);
    fn step(&mut self, dt_sec: f64);
    fn read_body(&self, id: &str, out: &mut BodyPose) -> bool;
    fn drain_contacts(&mut self) -> Vec<PhysicsContact>;
}

/// Built-in engines advertised in `world_hello` / `world_engines`.
pub fn available_engines() -> Vec<String> {
    vec!["none".to_string(), "simple".to_string(), "rapier".to_string()]
}

/// Instantiates one of the built-in physics engines.
pub fn create_physics_backend(config: &WorldPhysics) -> Result<Box<dyn PhysicsBackend>> {
    match config.engine.as_str() {
        "none" => Ok(Box::new(NoneBackend::new())),
        "simple" => Ok(Box::new(SimpleBackend::new(config))),
        "rapier" => Ok(Box::new(RapierBackend::new(config))),
        other => bail!("unknown physics engine \"{other}\""),
    }
}
