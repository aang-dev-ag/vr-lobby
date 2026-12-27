//! Shared 2-person SpatialTemplate, unified seat rig math, fixed per-seat screens,
//! and thumbstick locomotion / snap-turn / hold-to-recenter state.
//! Mirrors `web/src/avatar/spatialTemplate.ts` and `web/src/scene/lobbyScene.ts`.

use std::f32::consts::PI;

use vr_lobby_proto::{normalize_quat, LobbyLayout};

pub const SHARED_EYE_HEIGHT_M: f32 = 1.5;
pub const ARENA_RADIUS_M: f32 = 8.0;
pub const SCREEN_WIDTH_M: f32 = 1.92;
pub const SCREEN_HEIGHT_M: f32 = 1.08;

pub const MOVE_SPEED_MPS: f32 = 2.0;
pub const STICK_DEADZONE: f32 = 0.18;
pub const SNAP_TURN_RAD: f32 = PI / 6.0;
pub const SNAP_TURN_ARM: f32 = 0.6;
pub const SNAP_TURN_REARM: f32 = 0.3;
pub const RECENTER_HOLD_SEC: f32 = 0.5;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SeatAnchor {
    pub seat_index: usize,
    pub position: [f32; 3],
    pub yaw_rad: f32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RigPose {
    pub position: [f32; 3],
    pub yaw_rad: f32,
}

pub const IDENTITY_RIG: RigPose = RigPose {
    position: [0.0, 0.0, 0.0],
    yaw_rad: 0.0,
};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScreenTransform {
    pub position: [f32; 3],
    pub yaw_rad: f32,
    pub width_m: f32,
    pub height_m: f32,
}

const CO_WATCH_SEATS: [SeatAnchor; 2] = [
    SeatAnchor {
        seat_index: 0,
        position: [-0.62, SHARED_EYE_HEIGHT_M, 1.95],
        yaw_rad: -0.14,
    },
    SeatAnchor {
        seat_index: 1,
        position: [0.62, SHARED_EYE_HEIGHT_M, 1.95],
        yaw_rad: 0.14,
    },
];

const CONVERSATIONAL_SEATS: [SeatAnchor; 2] = [
    SeatAnchor {
        seat_index: 0,
        position: [-0.78, SHARED_EYE_HEIGHT_M, 1.72],
        yaw_rad: -0.68,
    },
    SeatAnchor {
        seat_index: 1,
        position: [0.78, SHARED_EYE_HEIGHT_M, 1.72],
        yaw_rad: 0.68,
    },
];

pub fn get_all_seats(layout: LobbyLayout) -> &'static [SeatAnchor; 2] {
    match layout {
        LobbyLayout::CoWatch => &CO_WATCH_SEATS,
        LobbyLayout::Conversational => &CONVERSATIONAL_SEATS,
    }
}

pub fn get_seat_anchor(layout: LobbyLayout, seat_index: usize) -> SeatAnchor {
    let seats = get_all_seats(layout);
    seats[seat_index.min(seats.len() - 1)]
}

/// Fixed per-seat screen positions matching `web/src/scene/lobbyScene.ts::applyLayout`:
/// host (seat 0) screen is on the left; guest (seat 1) screen is on the right.
pub fn get_seat_screen_transform(layout: LobbyLayout, seat_index: usize) -> ScreenTransform {
    let is_left = seat_index == 0;
    let (position, yaw_rad) = match (layout, is_left) {
        (LobbyLayout::CoWatch, true) => ([-1.05, SHARED_EYE_HEIGHT_M, -0.35], 0.14),
        (LobbyLayout::CoWatch, false) => ([1.05, SHARED_EYE_HEIGHT_M, -0.35], -0.14),
        (LobbyLayout::Conversational, true) => ([-1.25, SHARED_EYE_HEIGHT_M + 0.04, -0.55], 0.36),
        (LobbyLayout::Conversational, false) => ([1.25, SHARED_EYE_HEIGHT_M + 0.04, -0.55], -0.36),
    };
    ScreenTransform {
        position,
        yaw_rad,
        width_m: SCREEN_WIDTH_M,
        height_m: SCREEN_HEIGHT_M,
    }
}

pub fn yaw_from_quat(q: [f32; 4]) -> f32 {
    let [x, y, z, w] = normalize_quat(q);
    let fx = -2.0 * (x * z + w * y);
    let fz = -(1.0 - 2.0 * (x * x + y * y));
    (-fx).atan2(-fz)
}

pub fn quat_from_yaw(yaw_rad: f32) -> [f32; 4] {
    let half = yaw_rad * 0.5;
    [0.0, half.sin(), 0.0, half.cos()]
}

pub fn mul_quat(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    normalize_quat([
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ])
}

pub fn rotate_y(v: [f32; 3], yaw_rad: f32) -> [f32; 3] {
    let c = yaw_rad.cos();
    let s = yaw_rad.sin();
    [c * v[0] + s * v[2], v[1], -s * v[0] + c * v[2]]
}

pub fn apply_rig_to_point(rig: RigPose, p: [f32; 3]) -> [f32; 3] {
    let r = rotate_y(p, rig.yaw_rad);
    [
        r[0] + rig.position[0],
        r[1] + rig.position[1],
        r[2] + rig.position[2],
    ]
}

pub fn apply_rig_to_quat(rig: RigPose, q: [f32; 4]) -> [f32; 4] {
    mul_quat(quat_from_yaw(rig.yaw_rad), q)
}

/// Rig transform that places `head_pos` / `head_yaw_rad` directly on the seat anchor.
pub fn recenter_rig(head_pos: [f32; 3], head_yaw_rad: f32) -> RigPose {
    let inv = rotate_y(head_pos, -head_yaw_rad);
    RigPose {
        position: [-inv[0], -inv[1], -inv[2]],
        yaw_rad: -head_yaw_rad,
    }
}

/// Translates the rig by a seat-local offset while keeping it within `ARENA_RADIUS_M`.
pub fn move_rig(rig: RigPose, delta: [f32; 3]) -> RigPose {
    let mut x = rig.position[0] + delta[0];
    let mut z = rig.position[2] + delta[2];
    let r = x.hypot(z);
    if r > ARENA_RADIUS_M {
        let s = ARENA_RADIUS_M / r;
        x *= s;
        z *= s;
    }
    RigPose {
        position: [x, rig.position[1] + delta[1], z],
        yaw_rad: rig.yaw_rad,
    }
}

/// Rotates the rig around a vertical axis through `pivot` (seat-local head).
pub fn turn_rig_around(rig: RigPose, pivot: [f32; 3], angle_rad: f32) -> RigPose {
    let rel = [rig.position[0] - pivot[0], 0.0, rig.position[2] - pivot[2]];
    let r = rotate_y(rel, angle_rad);
    RigPose {
        position: [r[0] + pivot[0], rig.position[1], r[2] + pivot[2]],
        yaw_rad: rig.yaw_rad + angle_rad,
    }
}

pub fn rig_to_world(seat: SeatAnchor, rig: RigPose) -> RigPose {
    let r = rotate_y(rig.position, seat.yaw_rad);
    RigPose {
        position: [
            seat.position[0] + r[0],
            seat.position[1] + r[1],
            seat.position[2] + r[2],
        ],
        yaw_rad: seat.yaw_rad + rig.yaw_rad,
    }
}

/// Radial deadzone rescaling matching `web/src/scene/lobbyScene.ts::readThumbstick`.
pub fn read_thumbstick(x: f32, y: f32) -> [f32; 2] {
    let mag = x.hypot(y);
    if mag < STICK_DEADZONE {
        return [0.0, 0.0];
    }
    let scale = ((mag - STICK_DEADZONE) / (1.0 - STICK_DEADZONE)).min(1.0) / mag;
    [x * scale, y * scale]
}

/// Fires once when `pressed` is held continuously for at least `threshold_sec`.
pub fn step_hold_trigger(
    pressed: bool,
    dt_sec: f32,
    held_sec: f32,
    triggered: bool,
    threshold_sec: f32,
) -> (f32, bool, bool) {
    if !pressed {
        return (0.0, false, false);
    }
    let next_held = held_sec + dt_sec.max(0.0);
    if !triggered && next_held >= threshold_sec {
        (next_held, true, true)
    } else {
        (next_held, triggered, false)
    }
}

#[derive(Clone, Debug)]
pub struct SpatialTemplate {
    pub layout: LobbyLayout,
}

impl Default for SpatialTemplate {
    fn default() -> Self {
        Self {
            layout: LobbyLayout::CoWatch,
        }
    }
}

impl SpatialTemplate {
    pub fn new(layout: LobbyLayout) -> Self {
        Self { layout }
    }

    pub fn to_world_pose(
        &self,
        seat_index: usize,
        delta_pos: [f32; 3],
        delta_rot: [f32; 4],
    ) -> ([f32; 3], [f32; 4]) {
        let seat = get_seat_anchor(self.layout, seat_index);
        let rotated = rotate_y(delta_pos, seat.yaw_rad);
        (
            [
                seat.position[0] + rotated[0],
                seat.position[1] + rotated[1],
                seat.position[2] + rotated[2],
            ],
            mul_quat(quat_from_yaw(seat.yaw_rad), delta_rot),
        )
    }
}

#[derive(Clone, Debug)]
pub struct LocomotionState {
    pub rig: RigPose,
    pub needs_recenter: bool,
    snap_turn_armed: bool,
    recenter_hold_sec: f32,
    recenter_triggered: bool,
}

impl Default for LocomotionState {
    fn default() -> Self {
        Self {
            rig: RigPose {
                position: [0.0, -SHARED_EYE_HEIGHT_M, 0.0],
                yaw_rad: 0.0,
            },
            needs_recenter: true,
            snap_turn_armed: true,
            recenter_hold_sec: 0.0,
            recenter_triggered: false,
        }
    }
}

impl LocomotionState {
    /// Applies initial recenter, thumbstick movement/snap-turn, and hold-to-recalibrate.
    /// OpenXR thumbstick Y is positive-up (opposite to WebXR gamepad Y positive-down).
    pub fn update(
        &mut self,
        head_local_pos: [f32; 3],
        head_local_quat: [f32; 4],
        left_stick_xr: [f32; 2],
        right_stick_xr: [f32; 2],
        recenter_pressed: bool,
        dt_sec: f32,
    ) -> bool {
        let mut changed = false;
        let head_yaw = yaw_from_quat(head_local_quat);

        let (held, trig, fired) = step_hold_trigger(
            recenter_pressed,
            dt_sec,
            self.recenter_hold_sec,
            self.recenter_triggered,
            RECENTER_HOLD_SEC,
        );
        self.recenter_hold_sec = held;
        self.recenter_triggered = trig;
        if fired {
            self.needs_recenter = true;
        }

        if self.needs_recenter {
            self.rig = recenter_rig(head_local_pos, head_yaw);
            self.needs_recenter = false;
            return true;
        }

        let turn_x = read_thumbstick(right_stick_xr[0], right_stick_xr[1])[0];
        if turn_x.abs() > SNAP_TURN_ARM && self.snap_turn_armed {
            self.snap_turn_armed = false;
            let seat_head = apply_rig_to_point(self.rig, head_local_pos);
            let angle = if turn_x > 0.0 {
                -SNAP_TURN_RAD
            } else {
                SNAP_TURN_RAD
            };
            self.rig = turn_rig_around(self.rig, seat_head, angle);
            changed = true;
        } else if turn_x.abs() < SNAP_TURN_REARM {
            self.snap_turn_armed = true;
        }

        let move_stick = read_thumbstick(left_stick_xr[0], left_stick_xr[1]);
        if move_stick[0] != 0.0 || move_stick[1] != 0.0 {
            let yaw = self.rig.yaw_rad + head_yaw;
            let step = MOVE_SPEED_MPS * dt_sec.max(0.0);
            // OpenXR stick forward is +Y.
            let fwd = move_stick[1].clamp(-1.0, 1.0) * step;
            let strafe = move_stick[0].clamp(-1.0, 1.0) * step;
            self.rig = move_rig(
                self.rig,
                [
                    -yaw.sin() * fwd + yaw.cos() * strafe,
                    0.0,
                    -yaw.cos() * fwd - yaw.sin() * strafe,
                ],
            );
            changed = true;
        }

        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recenter_places_head_at_seat_origin_and_eye_height() {
        let head_pos = [0.8, 1.72, -0.45];
        let head_yaw = 0.7;
        let rig = recenter_rig(head_pos, head_yaw);
        let placed = apply_rig_to_point(rig, head_pos);
        assert!(placed[0].abs() < 1e-4);
        assert!(placed[1].abs() < 1e-4);
        assert!(placed[2].abs() < 1e-4);

        let seat = get_seat_anchor(LobbyLayout::CoWatch, 0);
        let world = rig_to_world(seat, rig);
        let world_head = apply_rig_to_point(world, head_pos);
        assert!((world_head[0] - seat.position[0]).abs() < 1e-4);
        assert!((world_head[1] - SHARED_EYE_HEIGHT_M).abs() < 1e-4);
        assert!((world_head[2] - seat.position[2]).abs() < 1e-4);
    }

    #[test]
    fn move_rig_clamps_to_arena_radius() {
        let r = move_rig(IDENTITY_RIG, [20.0, 0.0, 0.0]);
        assert!((r.position[0].hypot(r.position[2]) - ARENA_RADIUS_M).abs() < 1e-4);
    }

    #[test]
    fn hold_trigger_fires_once_after_half_second() {
        let (h, t, f) = step_hold_trigger(true, 0.3, 0.0, false, RECENTER_HOLD_SEC);
        assert!(!f && !t);
        let (h, t, f) = step_hold_trigger(true, 0.25, h, t, RECENTER_HOLD_SEC);
        assert!(f && t);
        let (_h, t2, f2) = step_hold_trigger(true, 0.2, h, t, RECENTER_HOLD_SEC);
        assert!(!f2 && t2);
        let (h3, t3, f3) = step_hold_trigger(false, 0.01, h, t2, RECENTER_HOLD_SEC);
        assert_eq!(h3, 0.0);
        assert!(!t3 && !f3);
    }
}
