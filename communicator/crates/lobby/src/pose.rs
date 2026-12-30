//! Head and hands on the wire: the `avatar` channel's packet (`protocol/README.md` §3).
//!
//! The wire carries a pose relative to the sender's seat. The web page puts a player on their seat by recentring on
//! their head ([`Seat`], `recenterRig` in `web/src/avatar/spatialTemplate.ts`).

use vr_lobby_proto::{
    decode_avatar_packet, encode_avatar_packet, pack_blink_flags, AvatarPacket, WireHand, WireHands,
    AVATAR_FLAG_HAS_HANDS, AVATAR_FLAG_SPEAKING,
};

/// How far from their seat a player is shown; a player who walks off in their game stays at the table.
const MAX_FROM_SEAT_M: f32 = 1.2;
const MAX_HEIGHT_OFF_M: f32 = 1.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Pose {
    pub pos: [f32; 3],
    /// x, y, z, w
    pub rot: [f32; 4],
}

impl Default for Pose {
    fn default() -> Self {
        Self { pos: [0.0; 3], rot: [0.0, 0.0, 0.0, 1.0] }
    }
}

/// The player now, relative to their seat.
#[derive(Clone, Copy, Debug, Default)]
pub struct LocalPose {
    pub head: Pose,
    pub left: Option<Pose>,
    pub right: Option<Pose>,
    pub speaking: bool,
}

/// The friend now, relative to their seat.
#[derive(Clone, Copy, Debug)]
pub struct FriendPose {
    pub head: Pose,
    pub speaking: bool,
}

/// Turns tracked poses into seat-relative ones: the head's position and heading when it was taken are the seat.
#[derive(Clone, Copy, Debug)]
pub struct Seat {
    origin: [f32; 3],
    yaw: f32,
}

impl Seat {
    pub fn at_head(head: Pose) -> Self {
        let forward = rotate(head.rot, [0.0, 0.0, -1.0]);
        Self { origin: head.pos, yaw: (-forward[0]).atan2(-forward[2]) }
    }

    pub fn local(&self, tracked: Pose) -> Pose {
        let turn = [0.0, (-self.yaw / 2.0).sin(), 0.0, (-self.yaw / 2.0).cos()];
        let offset = [
            tracked.pos[0] - self.origin[0],
            tracked.pos[1] - self.origin[1],
            tracked.pos[2] - self.origin[2],
        ];
        let mut pos = rotate(turn, offset);
        let flat = pos[0].hypot(pos[2]);
        if flat > MAX_FROM_SEAT_M {
            pos[0] *= MAX_FROM_SEAT_M / flat;
            pos[2] *= MAX_FROM_SEAT_M / flat;
        }
        pos[1] = pos[1].clamp(-MAX_HEIGHT_OFF_M, MAX_HEIGHT_OFF_M);
        Pose { pos, rot: multiply(turn, tracked.rot) }
    }
}

pub fn multiply(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ]
}

pub fn rotate(q: [f32; 4], v: [f32; 3]) -> [f32; 3] {
    let p = multiply(multiply(q, [v[0], v[1], v[2], 0.0]), [-q[0], -q[1], -q[2], q[3]]);
    [p[0], p[1], p[2]]
}

fn millimetres(pos: [f32; 3]) -> [i16; 3] {
    pos.map(|v| (v * 1000.0).round().clamp(f32::from(i16::MIN), f32::from(i16::MAX)) as i16)
}

fn wire_hand(pose: Pose) -> WireHand {
    WireHand { wrist_pos_mm: millimetres(pose.pos), wrist_rot_quat: pose.rot, joints: None }
}

pub(crate) fn encode(pose: &LocalPose, peer_id: u8, seq: u16, ms: u32) -> Option<Vec<u8>> {
    let mut flags = 0;
    if pose.speaking {
        flags |= AVATAR_FLAG_SPEAKING;
    }
    let hands = (pose.left.is_some() || pose.right.is_some())
        .then(|| WireHands { left: pose.left.map(wire_hand), right: pose.right.map(wire_hand) });
    if hands.is_some() {
        flags |= AVATAR_FLAG_HAS_HANDS;
    }
    encode_avatar_packet(&AvatarPacket {
        peer_id,
        flags,
        seq,
        media_ts_ms: ms,
        delta_pos_mm: millimetres(pose.head.pos),
        delta_rot_quat: pose.head.rot,
        eye_gaze: [0, 0],
        blink_flags: pack_blink_flags(false, false, 1.0),
        arkit52: None,
        hands,
    })
    .ok()
}

pub(crate) fn decode(bytes: &[u8]) -> Option<FriendPose> {
    let packet = decode_avatar_packet(bytes)?;
    Some(FriendPose {
        head: Pose {
            pos: packet.delta_pos_mm.map(|v| f32::from(v) / 1000.0),
            rot: packet.delta_rot_quat,
        },
        speaking: packet.flags & AVATAR_FLAG_SPEAKING != 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: [f32; 3], b: [f32; 3]) -> bool {
        a.iter().zip(b).all(|(x, y)| (x - y).abs() < 0.01)
    }

    #[test]
    fn a_recentred_head_sits_on_the_seat_facing_forward() {
        // Standing at (2, 1.7, -1), turned a quarter to the left (looking along -x).
        let half = std::f32::consts::FRAC_PI_4;
        let head = Pose { pos: [2.0, 1.7, -1.0], rot: [0.0, half.sin(), 0.0, half.cos()] };
        let seat = Seat::at_head(head);
        let local = seat.local(head);
        assert!(close(local.pos, [0.0; 3]));
        assert!(close(rotate(local.rot, [0.0, 0.0, -1.0]), [0.0, 0.0, -1.0]));
        // Half a metre ahead of where they looked is half a metre towards the middle of the room.
        let ahead = seat.local(Pose { pos: [1.5, 1.7, -1.0], rot: head.rot });
        assert!(close(ahead.pos, [0.0, 0.0, -0.5]), "{:?}", ahead.pos);
    }

    #[test]
    fn a_player_who_walks_off_stays_at_the_table() {
        let seat = Seat::at_head(Pose::default());
        let far = seat.local(Pose { pos: [6.0, -3.0, 8.0], ..Pose::default() });
        assert!(close(far.pos, [0.72, -1.0, 0.96]));
    }

    #[test]
    fn a_pose_survives_the_wire() {
        let sent = LocalPose {
            head: Pose { pos: [0.1, -0.2, 0.3], ..Pose::default() },
            right: Some(Pose { pos: [0.3, -0.5, -0.2], ..Pose::default() }),
            speaking: true,
            ..LocalPose::default()
        };
        let got = decode(&encode(&sent, 1, 7, 33).unwrap()).unwrap();
        assert!(close(got.head.pos, sent.head.pos));
        assert!(got.speaking);
    }
}
