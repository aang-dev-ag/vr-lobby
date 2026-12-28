//! Pluggable physics engines (`none`, `simple`, `rapier`), `WorldRuntime`, and grab/throw interaction.

pub mod interact;
pub mod physics;
pub mod runtime;
pub mod shape_math;

pub use interact::{
    pick_entity, InteractHand, InteractSource, ThrowEstimator, WorldInteract, PULL_RATE, REACH_M,
};
pub use physics::{
    available_engines, create_physics_backend, BodyPose, NoneBackend, PhysicsBackend,
    PhysicsContact, PhysicsContactKind, RapierBackend, SimpleBackend, SIMPLE_SUBSTEP_SEC,
};
pub use runtime::{
    BackendFactory, EmittedWorldEvent, PoseBuffer, PoseUpdate, RuntimeOutputs, RuntimeStatusState,
    SavedVelocity, WorldRuntime, WorldRuntimeSnapshot, WorldRuntimeStatus, PLAYBACK_DELAY_MS,
};
pub use shape_math::{
    distance_to_shape, ray_to_shape, rotate, shape_bounding_radius, shape_half_extents, unrotate,
};
