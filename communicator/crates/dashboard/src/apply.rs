//! What a press changes in the config. Ported from `applySettingsAction` of frame-perf-overlay (MIT, © sasaken1102r
//! and contributors).

use comm_panel::config::{to_json, Attachment, Config, DetachedPose, WristPose};
use comm_panel::detached::{clamp_curve_deg, nudge, rotate, Turn, CURVE_STEP_DEG, DEPTH_STEP_M, NUDGE_M};
use comm_panel::placement::wrist_transform;
use comm_panel::rotation::face_head;
use comm_panel::WristShow;

use crate::action::{Action, Facing, Nudge, Spot};

/// The head panel's side and height step, metres.
const HEAD_NUDGE_M: f64 = 0.02;
const HEAD_DEPTH_STEP_M: f64 = 0.05;
/// The distance the spots' positions are given at.
const SPOT_DISTANCE_M: f64 = 0.5;
const WRIST_NUDGE_M: f64 = 0.01;
/// How far from the controller a wrist panel may go, each way.
const WRIST_LIMIT_M: f64 = 0.5;
const LIMIT_STEP_DEG: f64 = 5.0;
const DISTANCE_STEP_M: f64 = 0.05;
const DELAY_STEP_S: f64 = 0.1;

fn step_limit(value: &mut f64, by: i8, step: f64, (min, max): (f64, f64)) {
    *value = (((*value + f64::from(by) * step) * 100.0).round() / 100.0).clamp(min, max);
}

fn round_mm(metres: f64) -> f64 {
    (metres * 1000.0).round() / 1000.0 + 0.0
}

/// Spots stretch with the distance, so they stay in the same direction.
fn distance_scale(config: &Config) -> f64 {
    (-config.pos_z).max(0.1) / SPOT_DISTANCE_M
}

pub fn matches_spot(spot: Spot, config: &Config) -> bool {
    let (x, y) = spot.position();
    let scale = distance_scale(config);
    (config.pos_x - x * scale).abs() < 0.004 && (config.pos_y - y * scale).abs() < 0.004
}

pub fn matches_wrist_default(pose: &WristPose) -> bool {
    let d = WristPose::default();
    let near = |a: f64, b: f64, by: f64| (a - b).abs() < by;
    near(pose.x, d.x, 0.0005)
        && near(pose.y, d.y, 0.0005)
        && near(pose.z, d.z, 0.0005)
        && near(pose.pitch, d.pitch, 0.05)
        && near(pose.yaw, d.yaw, 0.05)
        && near(pose.roll, d.roll, 0.05)
}

pub fn wrist_distance_from_default(pose: &WristPose) -> f64 {
    let d = WristPose::default();
    ((pose.x - d.x).powi(2) + (pose.y - d.y).powi(2) + (pose.z - d.z).powi(2)).sqrt()
}

/// To the next multiple of `step` in the direction, within ±`limit`.
fn step_angle(degrees: f64, direction: f64, limit: f64, step: f64) -> f64 {
    let steps = degrees / step;
    let next = if direction > 0.0 { (steps + 1e-6).floor() + 1.0 } else { (steps - 1e-6).ceil() - 1.0 };
    (next * step + 0.0).clamp(-limit, limit)
}

/// Along the panel's own axes (0 right, 1 up, 2 towards the viewer): with the controller's axes it was hard to tell
/// which way a press would move it.
fn nudge_wrist(pose: &mut WristPose, axis: usize, direction: f64) {
    let m = wrist_transform(pose);
    let by = |at: f64, row: usize| {
        round_mm(at + f64::from(m[row][axis]) * direction * WRIST_NUDGE_M).clamp(-WRIST_LIMIT_M, WRIST_LIMIT_M)
    };
    (pose.x, pose.y, pose.z) = (by(pose.x, 0), by(pose.y, 1), by(pose.z, 2));
}

/// Which way a move button goes: the panel's axis and the sign.
fn axis_of(nudge: Nudge) -> (usize, f64) {
    match nudge {
        Nudge::Left => (0, -1.0),
        Nudge::Right => (0, 1.0),
        Nudge::Up => (1, 1.0),
        Nudge::Down => (1, -1.0),
        Nudge::Near => (2, 1.0),
        Nudge::Far => (2, -1.0),
    }
}

fn move_head(config: &mut Config, to: Nudge) {
    match to {
        Nudge::Left => config.pos_x = round_mm(config.pos_x - HEAD_NUDGE_M),
        Nudge::Right => config.pos_x = round_mm(config.pos_x + HEAD_NUDGE_M),
        Nudge::Up => config.pos_y = round_mm(config.pos_y + HEAD_NUDGE_M),
        Nudge::Down => config.pos_y = round_mm(config.pos_y - HEAD_NUDGE_M),
        Nudge::Near | Nudge::Far => {
            // Only the distance: x/z and y/z stay, so it looks the same way.
            let old = config.pos_z;
            let step = if to == Nudge::Near { HEAD_DEPTH_STEP_M } else { -HEAD_DEPTH_STEP_M };
            let new = round_mm(old + step).clamp(-3.0, -0.2);
            if old < 0.0 {
                config.pos_x = round_mm(config.pos_x * new / old);
                config.pos_y = round_mm(config.pos_y * new / old);
            }
            config.pos_z = new;
        }
    }
}

/// Positive turns the face right, up, and counter-clockwise seen from the front.
fn turn_sign(facing: Facing) -> (Turn, f64) {
    match facing {
        Facing::YawLeft => (Turn::Yaw, -1.0),
        Facing::YawRight => (Turn::Yaw, 1.0),
        Facing::PitchUp => (Turn::Pitch, 1.0),
        Facing::PitchDown => (Turn::Pitch, -1.0),
        Facing::RollLeft => (Turn::Roll, 1.0),
        Facing::RollRight => (Turn::Roll, -1.0),
    }
}

fn turn(config: &mut Config, facing: Facing, step: f64) {
    let (kind, sign) = turn_sign(facing);
    match config.attachment {
        Attachment::Detached => {
            if config.detached_pose.valid {
                config.detached_pose = rotate(&config.detached_pose, kind, sign * step);
            }
        }
        Attachment::Head => match kind {
            Turn::Yaw => config.yaw_deg = step_angle(config.yaw_deg, sign, 180.0, step),
            Turn::Pitch => config.pitch_deg = step_angle(config.pitch_deg, sign, 90.0, step),
            Turn::Roll => config.roll_deg = step_angle(config.roll_deg, sign, 180.0, step),
        },
        Attachment::LeftWrist | Attachment::RightWrist => {
            let pose = config.selected_wrist_mut();
            match kind {
                Turn::Yaw => pose.yaw = step_angle(pose.yaw, sign, 180.0, step),
                // A wrist panel's pitch goes around "flat on the wrist".
                Turn::Pitch => pose.pitch = step_angle(pose.pitch + 90.0, sign, 90.0, step) - 90.0,
                Turn::Roll => pose.roll = step_angle(pose.roll, sign, 180.0, step),
            }
        }
    }
}

fn move_panel(config: &mut Config, to: Nudge) {
    let (axis, sign) = axis_of(to);
    match config.attachment {
        Attachment::Head => move_head(config, to),
        Attachment::LeftWrist | Attachment::RightWrist => nudge_wrist(config.selected_wrist_mut(), axis, sign),
        Attachment::Detached => {
            let pose: DetachedPose = config.detached_pose;
            if pose.valid {
                let step = if axis == 2 { DEPTH_STEP_M } else { NUDGE_M };
                config.detached_pose = nudge(&pose, axis, sign * step);
            }
        }
    }
}

/// Returns whether the config changed, so it should be saved.
pub fn apply(config: &mut Config, action: Action, angle_step: f64) -> bool {
    let before = to_json(config);
    let on_head = config.attachment == Attachment::Head;
    let on_wrist = matches!(config.attachment, Attachment::LeftWrist | Attachment::RightWrist);
    match action {
        Action::Show(on) => config.visible = on,
        Action::Attach(to) => config.attachment = to,
        Action::Curve(by) => {
            let degrees = f64::from(config.detached_curve_deg) + f64::from(by) * f64::from(CURVE_STEP_DEG);
            config.detached_curve_deg = clamp_curve_deg(degrees);
        }
        // Spots, facing forward and "face me" are the head panel's. A room panel's "face me" needs the head's pose,
        // which the app has.
        Action::Spot(spot) if on_head => {
            let (x, y) = spot.position();
            let scale = distance_scale(config);
            (config.pos_x, config.pos_y) = (round_mm(x * scale), round_mm(y * scale));
            // A corner would be seen at a slant, so it turns to the head.
            face_head(config);
        }
        Action::FaceMe if on_head => face_head(config),
        Action::FaceForward if on_head => (config.yaw_deg, config.pitch_deg, config.roll_deg) = (0.0, 0.0, 0.0),
        Action::WristDefault if on_wrist => *config.selected_wrist_mut() = WristPose::default(),
        Action::Move(to) => move_panel(config, to),
        Action::Turn(facing) => turn(config, facing, angle_step),
        Action::Fade(on) => config.wrist_fade = on,
        Action::FaceLimit(by) => step_limit(&mut config.wrist_show.face_deg, by, LIMIT_STEP_DEG, (10.0, 90.0)),
        Action::LookLimit(by) => step_limit(&mut config.wrist_show.look_deg, by, LIMIT_STEP_DEG, (10.0, 90.0)),
        Action::DistanceLimit(by) => step_limit(&mut config.wrist_show.distance_m, by, DISTANCE_STEP_M, (0.2, 2.0)),
        Action::Delay(by) => step_limit(&mut config.wrist_show.delay_s, by, DELAY_STEP_S, (0.0, 2.0)),
        Action::ForgetPose => {
            let d = WristShow::default();
            let show = &mut config.wrist_show;
            (show.face_dir, show.look_deg, show.distance_m) = (d.face_dir, d.look_deg, d.distance_m);
        }
        Action::MuteWhenAway(on) => config.mute_when_away = on,
        Action::Warnings(on) => config.warning_colors = on,
        Action::Transparent(on) => config.transparent = on,
        Action::Size(by) => config.width_m = round_mm(config.width_m + f64::from(by) * 0.02).clamp(0.06, 1.0),
        Action::Opacity(by) => {
            config.alpha = (((config.alpha + f64::from(by) * 0.1) * 20.0).round() / 20.0).clamp(0.2, 1.0);
        }
        Action::Clock(format) => config.clock_format = format,
        Action::Reset => config.reset_display_settings(),
        Action::SessionLogs(on) => config.session_logs = on,
        Action::CrashRecorder(on) => config.crash_recorder = on,
        Action::VoiceEnabled(on) => config.lobby.enabled = on,
        Action::Mute(on) => config.lobby.muted = on,
        Action::ForgetInvite => config.lobby.invite.clear(),
        _ => {}
    }
    to_json(config) != before
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::action::Page;

    #[test]
    fn head_moves_keep_the_direction_and_spots_follow_the_distance() {
        let mut config = Config { attachment: Attachment::Head, ..Config::default() };
        assert!(apply(&mut config, Action::Spot(Spot::RightTop), 5.0));
        assert!(matches_spot(Spot::RightTop, &config));
        let ratio = config.pos_x / config.pos_z;
        assert!(apply(&mut config, Action::Move(Nudge::Far), 5.0));
        assert!((config.pos_z + 0.55).abs() < 1e-9);
        assert!((config.pos_x / config.pos_z - ratio).abs() < 0.01);
        assert!(!apply(&mut config, Action::Page(Page::Logs), 5.0));
    }

    #[test]
    fn angles_snap_to_the_step_and_wrist_pitch_goes_around_flat() {
        assert_eq!(step_angle(7.0, 1.0, 180.0, 5.0), 10.0);
        assert_eq!(step_angle(7.0, -1.0, 180.0, 5.0), 5.0);
        assert_eq!(step_angle(10.0, -1.0, 180.0, 5.0), 5.0);
        let mut config = Config { attachment: Attachment::LeftWrist, ..Config::default() };
        assert!(apply(&mut config, Action::Turn(Facing::PitchUp), 5.0));
        assert_eq!(config.left_wrist.pitch, -85.0);
        assert!(apply(&mut config, Action::WristDefault, 5.0));
        assert!(matches_wrist_default(&config.left_wrist));
    }

    #[test]
    fn a_room_panel_not_yet_placed_does_not_move() {
        let mut config = Config { attachment: Attachment::Detached, ..Config::default() };
        assert!(!apply(&mut config, Action::Move(Nudge::Left), 5.0));
        assert!(!apply(&mut config, Action::Spot(Spot::LeftTop), 5.0));
        config.detached_pose.valid = true;
        assert!(apply(&mut config, Action::Move(Nudge::Near), 5.0));
        assert!((config.detached_pose.m[2][3] - DEPTH_STEP_M).abs() < 1e-9);
    }
}
