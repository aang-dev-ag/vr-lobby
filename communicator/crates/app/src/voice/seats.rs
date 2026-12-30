//! Where the two players sit in the room, so the friend is heard from their side. The seats are the web page's
//! (`LAYOUT_SEATS` in `web/src/avatar/spatialTemplate.ts`); a pose on the wire is relative to its sender's seat.

use comm_lobby::pose::{multiply, rotate, Pose};
use comm_lobby::LobbyLayout;

/// How far below the eyes the mouth is.
const MOUTH_BELOW_M: f32 = 0.08;
const EYE_HEIGHT_M: f32 = 1.5;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Ears {
    pub position: [f32; 3],
    pub forward: [f32; 3],
    pub up: [f32; 3],
    /// The friend's mouth.
    pub mouth: [f32; 3],
}

/// The seat of the host (0) or the guest (1): its place and its turn about the vertical.
fn seat(layout: LobbyLayout, guest: bool) -> Pose {
    let (x, z, yaw): (f32, f32, f32) = match layout {
        LobbyLayout::CoWatch => (0.62, 1.95, 0.14),
        LobbyLayout::Conversational => (0.78, 1.72, 0.68),
    };
    let side = if guest { 1.0 } else { -1.0 };
    let half = side * yaw / 2.0;
    Pose { pos: [side * x, EYE_HEIGHT_M, z], rot: [0.0, half.sin(), 0.0, half.cos()] }
}

fn in_room(seat: Pose, local: Pose) -> Pose {
    let p = rotate(seat.rot, local.pos);
    Pose { pos: [seat.pos[0] + p[0], seat.pos[1] + p[1], seat.pos[2] + p[2]], rot: multiply(seat.rot, local.rot) }
}

/// `guest` says which seat is ours.
pub fn ears(layout: LobbyLayout, guest: bool, mine: Pose, friend: Pose) -> Ears {
    let me = in_room(seat(layout, guest), mine);
    let them = in_room(seat(layout, !guest), friend);
    let below = rotate(them.rot, [0.0, -MOUTH_BELOW_M, 0.0]);
    Ears {
        position: me.pos,
        forward: rotate(me.rot, [0.0, 0.0, -1.0]),
        up: rotate(me.rot, [0.0, 1.0, 0.0]),
        mouth: [them.pos[0] + below[0], them.pos[1] + below[1], them.pos[2] + below[2]],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_host_hears_the_guest_on_the_right() {
        let heard = ears(LobbyLayout::CoWatch, false, Pose::default(), Pose::default());
        assert!(heard.mouth[0] > heard.position[0] + 1.0, "{heard:?}");
        assert!(heard.forward[2] < -0.9);
        let other = ears(LobbyLayout::CoWatch, true, Pose::default(), Pose::default());
        assert!(other.mouth[0] < other.position[0] - 1.0);
    }
}
