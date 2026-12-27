//! Pluggable avatar subsystem traits and canonical state structures.

use vr_lobby_proto::ARKIT52_COUNT;

use crate::hands::HandPose;

#[derive(Clone, Debug, PartialEq)]
pub struct FaceFrame {
    pub arkit52: [u8; ARKIT52_COUNT],
    pub eye_gaze_deg: [f32; 2],
    pub has_eye_gaze: bool,
    pub left_blink: bool,
    pub right_blink: bool,
    pub openness: f32,
    pub rms: f32,
    pub speaking: bool,
    pub media_ts_ms: u32,
    pub has_face: bool,
}

impl Default for FaceFrame {
    fn default() -> Self {
        Self::neutral(0)
    }
}

impl FaceFrame {
    pub fn neutral(media_ts_ms: u32) -> Self {
        Self {
            arkit52: [0u8; ARKIT52_COUNT],
            eye_gaze_deg: [0.0, 0.0],
            has_eye_gaze: true,
            left_blink: false,
            right_blink: false,
            openness: 1.0,
            rms: 0.0,
            speaking: false,
            media_ts_ms,
            has_face: true,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AvatarWorldPose {
    pub position: [f32; 3],
    pub quaternion: [f32; 4],
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AvatarHandsWorldState {
    pub left: Option<HandPose>,
    pub right: Option<HandPose>,
}

#[derive(Clone, Debug)]
pub struct AvatarRendererState {
    pub pose: AvatarWorldPose,
    pub face: FaceFrame,
    pub display_name: String,
    pub muted: bool,
    pub is_local: bool,
    pub accent_color_hex: u32,
    pub hands: AvatarHandsWorldState,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrimitiveKind {
    Box,
    Sphere,
    Cylinder,
    Cone,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RenderPrimitive {
    pub kind: PrimitiveKind,
    pub position: [f32; 3],
    pub rotation: [f32; 4],
    pub scale: [f32; 3],
    /// Linear RGBA color for Vulkan rendering.
    pub color: [f32; 4],
    /// Linear RGB emissive added after lighting (alpha unused).
    pub emissive: [f32; 4],
    pub alpha_blend: bool,
}

pub trait FaceDriver: Send {
    fn id(&self) -> &'static str;
    fn push_pcm(&mut self, samples_48k: &[f32]);
    fn set_eye_gaze(&mut self, yaw_deg: f32, pitch_deg: f32, tracked: bool);
    fn update(&mut self, dt_ms: f32, now_ms: u32) -> FaceFrame;
}

pub trait AvatarRenderer: Send {
    fn id(&self) -> &'static str;
    fn update(&mut self, state: &AvatarRendererState, dt_sec: f32);
    fn mouth_world_position(&self) -> [f32; 3];
    fn primitives(&self) -> &[RenderPrimitive];
}
