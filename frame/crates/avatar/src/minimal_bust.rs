//! Minimal procedural voxel bust renderer mirroring `web/src/avatar/minimalBustRenderer.ts`,
//! outputting positioned box/sphere/cylinder primitives for the Vulkan renderer.

use glam::{Quat, Vec3};
use vr_lobby_proto::arkit;

use crate::hands::{HandPose, HAND_BONES};
use crate::types::{AvatarRenderer, AvatarRendererState, PrimitiveKind, RenderPrimitive};

/// Converts an sRGB hex color (0xRRGGBB) into linear RGBA floats for Vulkan sRGB targets.
pub fn srgb_hex_to_linear(hex: u32, alpha: f32) -> [f32; 4] {
    fn ch(c: u8) -> f32 {
        let s = c as f32 / 255.0;
        if s <= 0.04045 {
            s / 12.92
        } else {
            ((s + 0.055) / 1.055).powf(2.4)
        }
    }
    [
        ch(((hex >> 16) & 0xFF) as u8),
        ch(((hex >> 8) & 0xFF) as u8),
        ch((hex & 0xFF) as u8),
        alpha,
    ]
}

const JOINT_RADIUS_M: f32 = 0.0085;
const BONE_RADIUS_M: f32 = 0.006;

/// Appends world-space primitives for a hand skeleton or controller mitt.
pub fn push_hand_primitives(
    out: &mut Vec<RenderPrimitive>,
    pose: &HandPose,
    color_hex: u32,
) {
    let wrist_pos = Vec3::from_array(pose.wrist_pos);
    let wrist_rot = Quat::from_xyzw(
        pose.wrist_quat[0],
        pose.wrist_quat[1],
        pose.wrist_quat[2],
        pose.wrist_quat[3],
    )
    .normalize();
    let color = srgb_hex_to_linear(color_hex, 1.0);

    let Some(ref joints) = pose.joints else {
        out.push(RenderPrimitive {
            kind: PrimitiveKind::Sphere,
            position: wrist_pos.to_array(),
            rotation: wrist_rot.to_array(),
            scale: [0.076, 0.044, 0.11], // diameter matching Three.js r=1 scale (0.038,0.022,0.055)
            color,
            emissive: [0.0; 4],
            alpha_blend: false,
        });
        return;
    };

    let mut world_joints = [Vec3::ZERO; 25];
    world_joints[0] = wrist_pos;
    for j in 0..24 {
        let local = Vec3::new(joints[j * 3], joints[j * 3 + 1], joints[j * 3 + 2]);
        world_joints[j + 1] = wrist_pos + wrist_rot * local;
    }

    for (j, &pos) in world_joints.iter().enumerate() {
        let r = if j == 0 {
            JOINT_RADIUS_M * 1.5
        } else {
            JOINT_RADIUS_M
        };
        let d = r * 2.0;
        out.push(RenderPrimitive {
            kind: PrimitiveKind::Sphere,
            position: pos.to_array(),
            rotation: [0.0, 0.0, 0.0, 1.0],
            scale: [d, d, d],
            color,
            emissive: [0.0; 4],
            alpha_blend: false,
        });
    }

    let y_axis = Vec3::Y;
    for &(a, b) in &HAND_BONES {
        let pa = world_joints[a];
        let pb = world_joints[b];
        let diff = pb - pa;
        let len = diff.length();
        let mid = (pa + pb) * 0.5;
        let rot = if len > 1e-5 {
            Quat::from_rotation_arc(y_axis, diff / len)
        } else {
            Quat::IDENTITY
        };
        out.push(RenderPrimitive {
            kind: PrimitiveKind::Cylinder,
            position: mid.to_array(),
            rotation: rot.to_array(),
            scale: [BONE_RADIUS_M * 2.0, len.max(1e-5), BONE_RADIUS_M * 2.0],
            color,
            emissive: [0.0; 4],
            alpha_blend: false,
        });
    }
}

pub struct MinimalVoxelBustRenderer {
    primitives: Vec<RenderPrimitive>,
    mouth_world: [f32; 3],
    body_yaw: f32,
    smooth_jaw: f32,
    smooth_smile: f32,
    smooth_funnel: f32,
    smooth_brow: f32,
    smooth_openness: f32,
    speaking_hold_sec: f32,
}

impl Default for MinimalVoxelBustRenderer {
    fn default() -> Self {
        Self::new()
    }
}

impl MinimalVoxelBustRenderer {
    pub fn new() -> Self {
        Self {
            primitives: Vec::with_capacity(128),
            mouth_world: [0.0, 1.5, 1.95],
            body_yaw: 0.0,
            smooth_jaw: 0.0,
            smooth_smile: 0.0,
            smooth_funnel: 0.0,
            smooth_brow: 0.0,
            smooth_openness: 1.0,
            speaking_hold_sec: 0.0,
        }
    }

    fn push_head_box(
        &mut self,
        head_pos: Vec3,
        head_rot: Quat,
        local_pos: Vec3,
        local_rot: Quat,
        size: Vec3,
        color: [f32; 4],
    ) {
        self.primitives.push(RenderPrimitive {
            kind: PrimitiveKind::Box,
            position: (head_pos + head_rot * local_pos).to_array(),
            rotation: (head_rot * local_rot).to_array(),
            scale: size.to_array(),
            color,
            emissive: [0.0; 4],
            alpha_blend: false,
        });
    }
}

impl AvatarRenderer for MinimalVoxelBustRenderer {
    fn id(&self) -> &'static str {
        "minimal-voxel-bust-v1"
    }

    fn update(&mut self, state: &AvatarRendererState, dt_sec: f32) {
        self.primitives.clear();
        let dt = dt_sec.clamp(0.001, 0.1);
        let k = 1.0 - (-dt / 0.045).exp();

        let head_pos = Vec3::from_array(state.pose.position);
        let head_rot = Quat::from_xyzw(
            state.pose.quaternion[0],
            state.pose.quaternion[1],
            state.pose.quaternion[2],
            state.pose.quaternion[3],
        )
        .normalize();

        self.mouth_world = (head_pos + head_rot * Vec3::new(0.0, -0.045, -0.11)).to_array();

        let fwd = head_rot * Vec3::new(0.0, 0.0, -1.0);
        if fwd.x.hypot(fwd.z) > 0.2 {
            let target_yaw = (-fwd.x).atan2(-fwd.z);
            let diff = (target_yaw - self.body_yaw).sin().atan2((target_yaw - self.body_yaw).cos());
            self.body_yaw += diff * (1.0 - (-dt / 0.18).exp());
        }
        let body_rot = Quat::from_rotation_y(self.body_yaw);

        let w = &state.face.arkit52;
        let jaw_t = w[arkit::JAW_OPEN] as f32 / 255.0;
        let smile_t = (w[arkit::MOUTH_SMILE_LEFT] as f32 + w[arkit::MOUTH_SMILE_RIGHT] as f32) / 510.0;
        let funnel_t = (w[arkit::MOUTH_FUNNEL] as f32 + w[arkit::MOUTH_PUCKER] as f32) / 510.0;
        let brow_t = w[arkit::BROW_INNER_UP] as f32 / 255.0;
        let open_t = if state.face.left_blink || state.face.right_blink {
            0.0
        } else {
            state.face.openness
        };

        self.smooth_jaw += (jaw_t - self.smooth_jaw) * k;
        self.smooth_smile += (smile_t - self.smooth_smile) * k;
        self.smooth_funnel += (funnel_t - self.smooth_funnel) * k;
        self.smooth_brow += (brow_t - self.smooth_brow) * k;
        self.smooth_openness += (open_t - self.smooth_openness) * (k * 2.2).min(1.0);

        if state.face.speaking && !state.muted {
            self.speaking_hold_sec = 0.35;
        } else {
            self.speaking_hold_sec = (self.speaking_hold_sec - dt).max(0.0);
        }

        let skin = srgb_hex_to_linear(0xdce6f2, 1.0);
        let shell = srgb_hex_to_linear(state.accent_color_hex, 1.0);
        let dark = srgb_hex_to_linear(0x161d29, 1.0);
        let eye_white = srgb_hex_to_linear(0xf4f8fc, 1.0);
        let brow_col = srgb_hex_to_linear(0x2a3548, 1.0);
        let neck_col = srgb_hex_to_linear(0xc2d1e4, 0.78);
        let sh_top = srgb_hex_to_linear(state.accent_color_hex, 0.72);
        let sh_fade = srgb_hex_to_linear(state.accent_color_hex, 0.24);

        // Skull, non-coplanar overhanging hair cap, nose wedge.
        self.push_head_box(head_pos, head_rot, Vec3::new(0.0, 0.025, 0.005), Quat::IDENTITY, Vec3::new(0.19, 0.18, 0.21), skin);
        self.push_head_box(head_pos, head_rot, Vec3::new(0.0, 0.125, 0.005), Quat::IDENTITY, Vec3::new(0.206, 0.05, 0.226), shell);
        self.push_head_box(head_pos, head_rot, Vec3::new(0.0, -0.005, -0.105), Quat::IDENTITY, Vec3::new(0.028, 0.048, 0.028), skin);

        // Hinged lower jaw.
        let jaw_pivot = Vec3::new(0.0, -0.042, -0.02);
        let jaw_rot = Quat::from_rotation_x(self.smooth_jaw * 0.24);
        let jaw_local = jaw_pivot + jaw_rot * Vec3::new(0.0, -0.032, -0.004);
        self.push_head_box(head_pos, head_rot, jaw_local, jaw_rot, Vec3::new(0.16, 0.072, 0.16), skin);

        // Mouth cavity bar.
        let mouth_w = (1.0 + self.smooth_smile * 0.42 - self.smooth_funnel * 0.36).max(0.45);
        let mouth_h = 0.65 + self.smooth_jaw * 2.6 + self.smooth_funnel * 0.55;
        self.push_head_box(
            head_pos,
            head_rot,
            Vec3::new(0.0, -0.045 - self.smooth_jaw * 0.012, -0.101),
            Quat::IDENTITY,
            Vec3::new(0.068 * mouth_w, 0.016 * mouth_h, 0.014),
            dark,
        );

        // Eyes, pupils, blinking eyelids, brows.
        let gaze_x = (state.face.eye_gaze_deg[0] / 60.0) * 0.011;
        let gaze_y = (state.face.eye_gaze_deg[1] / 60.0) * 0.006;
        let closed_frac = (1.0 - self.smooth_openness).max(0.03);
        let lid_y = 0.049 - closed_frac * 0.017;
        let brow_off = self.smooth_brow * 0.018;

        for x_sign in [-1.0f32, 1.0f32] {
            let ex = x_sign * 0.046;
            self.push_head_box(head_pos, head_rot, Vec3::new(ex, 0.032, -0.098), Quat::IDENTITY, Vec3::new(0.044, 0.03, 0.012), eye_white);
            self.push_head_box(head_pos, head_rot, Vec3::new(ex + gaze_x, 0.032 + gaze_y, -0.101), Quat::IDENTITY, Vec3::new(0.018, 0.018, 0.014), dark);
            self.push_head_box(head_pos, head_rot, Vec3::new(ex, lid_y, -0.103), Quat::IDENTITY, Vec3::new(0.048, 0.034 * closed_frac, 0.016), skin);
            let brow_rot = Quat::from_rotation_z(-x_sign * -brow_off * 2.2);
            self.push_head_box(
                head_pos,
                head_rot,
                Vec3::new(x_sign * 0.047, 0.068 + brow_off, -0.101),
                brow_rot,
                Vec3::new(0.052, 0.012, 0.016),
                brow_col,
            );
        }

        // Translucent speaking indicator bar above head (lit green when speaking, red when muted).
        let speaking = self.speaking_hold_sec > 0.0 && !state.muted;
        let badge_col = if speaking {
            srgb_hex_to_linear(0x4ade80, 0.92)
        } else if state.muted {
            srgb_hex_to_linear(0xf87171, 0.78)
        } else {
            srgb_hex_to_linear(0x7dd3fc, 0.45)
        };
        self.primitives.push(RenderPrimitive {
            kind: PrimitiveKind::Box,
            position: (head_pos + Vec3::new(0.0, 0.24, 0.0)).to_array(),
            rotation: body_rot.to_array(),
            scale: [0.22, 0.016, 0.016],
            color: badge_col,
            emissive: [0.0; 4],
            alpha_blend: true,
        });

        // Level yaw-eased neck & two-stage translucent shoulders.
        for (offset, size, color) in [
            (Vec3::new(0.0, -0.125, 0.01), Vec3::new(0.082, 0.075, 0.082), neck_col),
            (Vec3::new(0.0, -0.215, 0.015), Vec3::new(0.36, 0.11, 0.16), sh_top),
            (Vec3::new(0.0, -0.305, 0.015), Vec3::new(0.33, 0.075, 0.145), sh_fade),
        ] {
            self.primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Box,
                position: (head_pos + body_rot * offset).to_array(),
                rotation: body_rot.to_array(),
                scale: size.to_array(),
                color,
                emissive: [0.0; 4],
                alpha_blend: true,
            });
        }

        // Remote hands inside AvatarRenderer boundary.
        if let Some(ref left) = state.hands.left {
            push_hand_primitives(&mut self.primitives, left, state.accent_color_hex);
        }
        if let Some(ref right) = state.hands.right {
            push_hand_primitives(&mut self.primitives, right, state.accent_color_hex);
        }
    }

    fn mouth_world_position(&self) -> [f32; 3] {
        self.mouth_world
    }

    fn primitives(&self) -> &[RenderPrimitive] {
        &self.primitives
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{AvatarHandsWorldState, AvatarWorldPose, FaceFrame};

    #[test]
    fn bust_emits_mouth_anchor_and_hand_primitives() {
        let mut r = MinimalVoxelBustRenderer::new();
        let state = AvatarRendererState {
            pose: AvatarWorldPose {
                position: [0.62, 1.5, 1.95],
                quaternion: [0.0, 0.0, 0.0, 1.0],
            },
            face: FaceFrame::neutral(10),
            display_name: "Friend".into(),
            muted: false,
            is_local: false,
            accent_color_hex: 0xa78bfa,
            hands: AvatarHandsWorldState {
                left: Some(HandPose {
                    wrist_pos: [0.4, 1.2, 1.7],
                    wrist_quat: [0.0, 0.0, 0.0, 1.0],
                    joints: None,
                }),
                right: Some(HandPose {
                    wrist_pos: [0.8, 1.2, 1.7],
                    wrist_quat: [0.0, 0.0, 0.0, 1.0],
                    joints: Some([0.0; 72]),
                }),
            },
        };
        r.update(&state, 0.016);
        let m = r.mouth_world_position();
        assert!((m[0] - 0.62).abs() < 1e-4);
        assert!((m[1] - 1.455).abs() < 1e-4);
        assert!((m[2] - 1.84).abs() < 1e-4);
        // Body/head primitives + 1 controller mitt + 25 joints + 24 bones.
        assert!(r.primitives().len() > 60);
    }
}
