//! SteamVR's transforms as the lobby's poses.

use comm_lobby::pose::{LocalPose, Pose, Seat};
use comm_openvr::{Hand, Matrix34, Vr, DEVICE_HMD};

/// Position and rotation of a rigid transform.
pub fn pose(m: &Matrix34) -> Pose {
    let pos = [m[0][3], m[1][3], m[2][3]];
    let trace = m[0][0] + m[1][1] + m[2][2];
    // The largest of the four is found first, so that nothing is divided by almost nothing.
    let rot = if trace > 0.0 {
        let s = (trace + 1.0).sqrt() * 2.0;
        [(m[2][1] - m[1][2]) / s, (m[0][2] - m[2][0]) / s, (m[1][0] - m[0][1]) / s, s / 4.0]
    } else if m[0][0] > m[1][1] && m[0][0] > m[2][2] {
        let s = (1.0 + m[0][0] - m[1][1] - m[2][2]).sqrt() * 2.0;
        [s / 4.0, (m[0][1] + m[1][0]) / s, (m[0][2] + m[2][0]) / s, (m[2][1] - m[1][2]) / s]
    } else if m[1][1] > m[2][2] {
        let s = (1.0 + m[1][1] - m[0][0] - m[2][2]).sqrt() * 2.0;
        [(m[0][1] + m[1][0]) / s, s / 4.0, (m[1][2] + m[2][1]) / s, (m[0][2] - m[2][0]) / s]
    } else {
        let s = (1.0 + m[2][2] - m[0][0] - m[1][1]).sqrt() * 2.0;
        [(m[0][2] + m[2][0]) / s, (m[1][2] + m[2][1]) / s, s / 4.0, (m[1][0] - m[0][1]) / s]
    };
    Pose { pos, rot }
}

/// Head and hands relative to the seat, which is where the head was the first time it was seen. `None` without a
/// head pose.
pub fn local_pose(vr: &Vr, seat: &mut Option<Seat>, speaking: bool) -> Option<LocalPose> {
    let hands = [vr.controller(Hand::Left), vr.controller(Hand::Right)];
    let count = hands.iter().flatten().max().copied().unwrap_or(DEVICE_HMD) + 1;
    let poses = vr.device_poses(count);
    let at = |device: u32| poses.get(device as usize).copied().flatten();
    let head = pose(&at(DEVICE_HMD)?);
    let seat = *seat.get_or_insert_with(|| Seat::at_head(head));
    let hand = |device: Option<u32>| device.and_then(at).map(|m| seat.local(pose(&m)));
    Some(LocalPose { head: seat.local(head), left: hand(hands[0]), right: hand(hands[1]), speaking })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quarter_turn() {
        // Turned left: forward (-z) becomes -x.
        let m: Matrix34 = [[0.0, 0.0, 1.0, 1.0], [0.0, 1.0, 0.0, 2.0], [-1.0, 0.0, 0.0, 3.0]];
        let p = pose(&m);
        assert_eq!(p.pos, [1.0, 2.0, 3.0]);
        let h = std::f32::consts::FRAC_1_SQRT_2;
        assert!((p.rot[1] - h).abs() < 1e-6 && (p.rot[3] - h).abs() < 1e-6, "{p:?}");
        let half_turn: Matrix34 = [[-1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, -1.0, 0.0]];
        assert!((pose(&half_turn).rot[1].abs() - 1.0).abs() < 1e-6);
    }
}
