//! Hand skeleton conversion between OpenXR 26-joint `XR_EXT_hand_tracking`,
//! WebXR 25-joint order, and compact `vr-lobby` wire packets.

use glam::{Quat, Vec3};
use vr_lobby_proto::{WireHand, HAND_FINGER_JOINT_COUNT, HAND_JOINTS_BYTES, HAND_JOINT_COUNT, HAND_JOINT_UNIT_MM};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Handedness {
    Left,
    Right,
}

#[derive(Clone, Debug, PartialEq)]
pub struct HandPose {
    pub wrist_pos: [f32; 3],
    pub wrist_quat: [f32; 4],
    /// 24 finger joints × (x, y, z) metres in the wrist's own frame.
    /// `None` represents a controller without a finger skeleton.
    pub joints: Option<[f32; HAND_JOINTS_BYTES]>,
}

/// 24 bones connecting the 25-joint WebXR skeleton (0 = wrist).
pub const HAND_BONES: [(usize, usize); 24] = [
    // Thumb (1..4)
    (0, 1),
    (1, 2),
    (2, 3),
    (3, 4),
    // Index (5..9)
    (0, 5),
    (5, 6),
    (6, 7),
    (7, 8),
    (8, 9),
    // Middle (10..14)
    (0, 10),
    (10, 11),
    (11, 12),
    (12, 13),
    (13, 14),
    // Ring (15..19)
    (0, 15),
    (15, 16),
    (16, 17),
    (17, 18),
    (18, 19),
    // Pinky (20..24)
    (0, 20),
    (20, 21),
    (21, 22),
    (22, 23),
    (23, 24),
];

/// Converts 25 joint positions (flat xyz, 75 floats) + wrist quaternion into
/// 24 wrist-local finger offsets (72 floats).
pub fn joints_relative_to_wrist(
    positions_25: &[f32; HAND_JOINT_COUNT * 3],
    wrist_quat: [f32; 4],
    out: &mut [f32; HAND_JOINTS_BYTES],
) {
    let inv_q = Quat::from_xyzw(wrist_quat[0], wrist_quat[1], wrist_quat[2], wrist_quat[3])
        .normalize()
        .inverse();
    let wrist = Vec3::new(positions_25[0], positions_25[1], positions_25[2]);
    for j in 1..HAND_JOINT_COUNT {
        let p = Vec3::new(
            positions_25[j * 3],
            positions_25[j * 3 + 1],
            positions_25[j * 3 + 2],
        );
        let rel = inv_q * (p - wrist);
        let base = (j - 1) * 3;
        out[base] = rel.x;
        out[base + 1] = rel.y;
        out[base + 2] = rel.z;
    }
}

/// Maps OpenXR `XR_EXT_hand_tracking` 26 joints (`0 = PALM_EXT`, `1 = WRIST_EXT`, `2..=25 = fingers`)
/// into a WebXR-compatible `HandPose` by skipping `PALM_EXT`.
pub fn openxr_joints_to_hand_pose(
    positions_26: &[[f32; 3]; 26],
    wrist_quat_xr: [f32; 4],
) -> HandPose {
    let mut flat = [0.0f32; HAND_JOINT_COUNT * 3];
    for i in 0..HAND_JOINT_COUNT {
        let p = positions_26[i + 1];
        flat[i * 3] = p[0];
        flat[i * 3 + 1] = p[1];
        flat[i * 3 + 2] = p[2];
    }
    let mut joints = [0.0f32; HAND_JOINTS_BYTES];
    joints_relative_to_wrist(&flat, wrist_quat_xr, &mut joints);
    HandPose {
        wrist_pos: positions_26[1],
        wrist_quat: wrist_quat_xr,
        joints: Some(joints),
    }
}

pub fn hand_pose_to_wire(pose: &HandPose) -> WireHand {
    let wrist_pos_mm = [
        (pose.wrist_pos[0] * 1000.0).round().clamp(-32768.0, 32767.0) as i16,
        (pose.wrist_pos[1] * 1000.0).round().clamp(-32768.0, 32767.0) as i16,
        (pose.wrist_pos[2] * 1000.0).round().clamp(-32768.0, 32767.0) as i16,
    ];
    let joints = pose.joints.map(|src| {
        let mut q = [0i8; HAND_JOINTS_BYTES];
        for (dst, v) in q.iter_mut().zip(src.iter()) {
            *dst = (((v * 1000.0) / HAND_JOINT_UNIT_MM) + 0.5)
                .floor()
                .clamp(-127.0, 127.0) as i8;
        }
        q
    });
    WireHand {
        wrist_pos_mm,
        wrist_rot_quat: pose.wrist_quat,
        joints,
    }
}

pub fn wire_to_hand_pose(wire: &WireHand) -> HandPose {
    let joints = wire.joints.map(|src| {
        let mut out = [0.0f32; HAND_JOINTS_BYTES];
        for (dst, &v) in out.iter_mut().zip(src.iter()) {
            *dst = (v as f32 * HAND_JOINT_UNIT_MM) / 1000.0;
        }
        out
    });
    HandPose {
        wrist_pos: [
            wire.wrist_pos_mm[0] as f32 / 1000.0,
            wire.wrist_pos_mm[1] as f32 / 1000.0,
            wire.wrist_pos_mm[2] as f32 / 1000.0,
        ],
        wrist_quat: wire.wrist_rot_quat,
        joints,
    }
}

pub fn finger_joint_count() -> usize {
    HAND_FINGER_JOINT_COUNT
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openxr_26_joint_skips_palm_and_transforms_into_wrist_frame() {
        let mut joints_26 = [[0.0f32; 3]; 26];
        joints_26[0] = [9.0, 9.0, 9.0]; // PALM_EXT must be ignored
        joints_26[1] = [1.0, 1.5, 2.0]; // WRIST_EXT
        // Finger joint 0 (thumb metacarpal) sits +0.05 m along world +X from wrist
        joints_26[2] = [1.05, 1.5, 2.0];

        // 90° yaw around +Y maps wrist +X to world -Z, so world +X is wrist +Z.
        let half = std::f32::consts::FRAC_PI_4;
        let q = [0.0, half.sin(), 0.0, half.cos()];
        let pose = openxr_joints_to_hand_pose(&joints_26, q);
        assert_eq!(pose.wrist_pos, [1.0, 1.5, 2.0]);
        let j = pose.joints.unwrap();
        assert!(j[0].abs() < 1e-4);
        assert!(j[1].abs() < 1e-4);
        assert!((j[2] - 0.05).abs() < 1e-4);

        let wire = hand_pose_to_wire(&pose);
        let back = wire_to_hand_pose(&wire);
        let bj = back.joints.unwrap();
        assert!((bj[2] - 0.05).abs() <= 0.0021);
    }
}
