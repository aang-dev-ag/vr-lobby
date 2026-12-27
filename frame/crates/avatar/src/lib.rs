pub mod dsp_face;
pub mod hands;
pub mod jitter;
pub mod minimal_bust;
pub mod spatial;
pub mod types;

pub use dsp_face::MinimalDspFaceDriver;
pub use hands::{
    hand_pose_to_wire, joints_relative_to_wrist, openxr_joints_to_hand_pose, wire_to_hand_pose,
    HandPose, Handedness, HAND_BONES,
};
pub use jitter::{slerp_quat, PoseJitterBuffer, SampledAvatarState, SampledHands};
pub use minimal_bust::{srgb_hex_to_linear, MinimalVoxelBustRenderer};
pub use spatial::{
    apply_rig_to_point, apply_rig_to_quat, get_all_seats, get_seat_anchor,
    get_seat_screen_transform, move_rig, mul_quat, quat_from_yaw, read_thumbstick, recenter_rig,
    rig_to_world, rotate_y, step_hold_trigger, turn_rig_around, yaw_from_quat, LocomotionState,
    RigPose, ScreenTransform, SeatAnchor, SpatialTemplate, ARENA_RADIUS_M, IDENTITY_RIG,
    MOVE_SPEED_MPS, RECENTER_HOLD_SEC, SCREEN_HEIGHT_M, SCREEN_WIDTH_M, SHARED_EYE_HEIGHT_M,
    SNAP_TURN_ARM, SNAP_TURN_RAD, SNAP_TURN_REARM, STICK_DEADZONE,
};
pub use types::{
    AvatarHandsWorldState, AvatarRenderer, AvatarRendererState, AvatarWorldPose, FaceDriver,
    FaceFrame, PrimitiveKind, RenderPrimitive,
};
