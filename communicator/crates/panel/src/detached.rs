//! The panel pinned in the room: placing it, moving it with the dashboard's buttons and grabbing it with the laser.

use crate::config::DetachedPose;
use crate::placement::compose;
use crate::Mat34;

/// How far "bring it in front of me" puts it, metres.
pub const FRONT_DISTANCE_M: f64 = 1.0;
/// The move buttons' step, along the panel's own axes.
pub const NUDGE_M: f64 = 0.02;
/// The near / far buttons' step.
pub const DEPTH_STEP_M: f64 = 0.05;
pub const CURVE_MAX_DEG: u32 = 90;
pub const CURVE_STEP_DEG: u32 = 10;

/// 0, 10, …, 90 (NaN is 0).
pub fn clamp_curve_deg(degrees: f64) -> u32 {
    if degrees.is_nan() || degrees <= 0.0 {
        return 0;
    }
    let step = f64::from(CURVE_STEP_DEG);
    (degrees.min(f64::from(CURVE_MAX_DEG)) / step).round() as u32 * CURVE_STEP_DEG
}

/// `SetOverlayCurvature`'s value for an arc: the fraction of a full cylinder, so a wider layout wraps a bigger circle.
pub fn curvature(degrees: u32) -> f32 {
    clamp_curve_deg(f64::from(degrees)) as f32 / 360.0
}

type Vec3 = [f64; 3];

fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

fn dot(a: Vec3, b: Vec3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn normalize(v: Vec3) -> Option<Vec3> {
    let len = dot(v, v).sqrt();
    (len >= 1e-6).then(|| v.map(|c| c / len))
}

fn minus_along(v: Vec3, axis: Vec3) -> Vec3 {
    let d = dot(v, axis);
    [v[0] - d * axis[0], v[1] - d * axis[1], v[2] - d * axis[2]]
}

fn column(m: &Mat34, c: usize) -> Vec3 {
    [f64::from(m[0][c]), f64::from(m[1][c]), f64::from(m[2][c])]
}

fn pose_from(x: Vec3, y: Vec3, z: Vec3, p: Vec3) -> DetachedPose {
    DetachedPose { valid: true, m: std::array::from_fn(|r| [x[r], y[r], z[r], p[r]]) }
}

pub fn to_mat(pose: &DetachedPose) -> Mat34 {
    pose.m.map(|row| row.map(|v| v as f32))
}

/// Gram-Schmidt on the z then y column, x = y × z, so rounding never builds up. A degenerate rotation is identity.
pub fn orthonormalize(m: &mut Mat34) {
    let Some(z) = normalize(column(m, 2)) else {
        for (r, row) in m.iter_mut().enumerate() {
            for (c, v) in row.iter_mut().take(3).enumerate() {
                *v = if r == c { 1.0 } else { 0.0 };
            }
        }
        return;
    };
    let y = normalize(minus_along(column(m, 1), z)).unwrap_or_else(|| {
        // y was parallel to z: any perpendicular will do.
        let other = if z[1].abs() < 0.9 { [0.0, 1.0, 0.0] } else { [1.0, 0.0, 0.0] };
        normalize(cross(z, cross(other, z))).unwrap_or([0.0, 1.0, 0.0])
    });
    let x = cross(y, z);
    for r in 0..3 {
        (m[r][0], m[r][1], m[r][2]) = (x[r] as f32, y[r] as f32, z[r] as f32);
    }
}

pub fn from_mat(mut m: Mat34) -> DetachedPose {
    orthonormalize(&mut m);
    DetachedPose { valid: true, m: m.map(|row| row.map(f64::from)) }
}

/// The inverse of a rotation and translation.
pub fn invert_rigid(m: &Mat34) -> Mat34 {
    std::array::from_fn(|r| {
        let turned: [f32; 3] = std::array::from_fn(|c| m[c][r]);
        let back = -(turned[0] * m[0][3] + turned[1] * m[1][3] + turned[2] * m[2][3]);
        [turned[0], turned[1], turned[2], back]
    })
}

/// Turns the front (+z) to the point, keeping the x axis level. Unchanged if the point is on the panel.
pub fn face_towards(pose: &DetachedPose, target: Vec3) -> DetachedPose {
    let p = [pose.m[0][3], pose.m[1][3], pose.m[2][3]];
    let Some(z) = normalize([target[0] - p[0], target[1] - p[1], target[2] - p[2]]) else { return *pose };
    // Straight above or below, keep the x axis it had.
    let x = normalize(cross([0.0, 1.0, 0.0], z))
        .or_else(|| normalize(minus_along([pose.m[0][0], pose.m[1][0], pose.m[2][0]], z)))
        .unwrap_or([1.0, 0.0, 0.0]);
    pose_from(x, cross(z, x), z, p)
}

/// One metre ahead along the gaze flattened onto the floor plane, at eye height, upright and facing the head.
pub fn place_in_front(hmd: &Mat34) -> DetachedPose {
    let eye = column(hmd, 3);
    let back = column(hmd, 2);
    let forward = normalize([-back[0], 0.0, -back[2]]).unwrap_or_else(|| {
        // Looking straight down the top of the head points forward, straight up it points backward.
        let up = column(hmd, 1);
        let sign = if -back[1] < 0.0 { 1.0 } else { -1.0 };
        normalize([sign * up[0], 0.0, sign * up[2]]).unwrap_or([0.0, 0.0, -1.0])
    });
    let mut at = DetachedPose { valid: true, ..DetachedPose::default() };
    at.m[0][3] = eye[0] + forward[0] * FRONT_DISTANCE_M;
    at.m[1][3] = eye[1];
    at.m[2][3] = eye[2] + forward[2] * FRONT_DISTANCE_M;
    face_towards(&at, eye)
}

/// Along the panel's own axis: 0 right, 1 up, 2 towards the viewer.
pub fn nudge(pose: &DetachedPose, axis: usize, metres: f64) -> DetachedPose {
    let mut out = *pose;
    for r in 0..3 {
        out.m[r][3] += pose.m[r][axis] * metres;
    }
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Turn {
    Pitch,
    Yaw,
    Roll,
}

/// About the panel's own centre, with the head panel's signs: yaw + turns the face right, pitch + up, roll + counter-
/// clockwise seen from the front.
pub fn rotate(pose: &DetachedPose, turn: Turn, degrees: f64) -> DetachedPose {
    // The plane that turns: x→(y,z), y→(z,x), z→(x,y). Pitch is Rx(−pitch).
    let (angle, i, j) = match turn {
        Turn::Pitch => (-degrees, 1, 2),
        Turn::Yaw => (degrees, 2, 0),
        Turn::Roll => (degrees, 0, 1),
    };
    let (s, c) = angle.to_radians().sin_cos();
    let mut local: Mat34 = [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0]];
    local[i][i] = c as f32;
    local[i][j] = -s as f32;
    local[j][i] = s as f32;
    local[j][j] = c as f32;
    from_mat(compose(&to_mat(pose), &local))
}

/// The laser pressing or releasing on the panel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GrabInput {
    pub down: bool,
    pub device: u32,
}

/// One grab: while held, the panel follows the pointing device rigidly.
#[derive(Default)]
pub struct Grab {
    /// The device and the panel relative to it.
    held: Option<(u32, Mat34)>,
}

/// What one pass of [`Grab::step`] did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct GrabStep {
    /// A grab ended: save the pose.
    pub released: bool,
    /// It ended because the dashboard's laser went to another controller.
    pub laser_moved: bool,
    /// The pose follows the laser: show it there now.
    pub moved: bool,
}

/// What a pass of the main loop knows about the laser.
pub struct LaserPass<'a> {
    pub inputs: &'a [GrabInput],
    /// End any grab now: the dashboard closed, or a setting already changed the pose or the attachment.
    pub end: bool,
    /// The panel takes the laser now; only then does a press grab.
    pub interactive: bool,
    /// The controller holding the dashboard's laser, `None` if unknown.
    pub laser_device: Option<u32>,
}

impl Grab {
    pub fn active(&self) -> bool {
        self.held.is_some()
    }

    fn release(&mut self, step: &mut GrabStep) {
        step.released |= self.held.take().is_some();
    }

    /// The end first (nothing after it is followed), then presses and releases as they came, then the laser check (a
    /// grip moves the laser and then no mouse-up ever comes), then the follow.
    pub fn step(
        &mut self,
        pass: LaserPass,
        device_pose: impl Fn(u32) -> Option<Mat34>,
        pose: &mut DetachedPose,
    ) -> GrabStep {
        let mut step = GrabStep::default();
        if pass.end {
            self.release(&mut step);
        }
        let interactive = pass.interactive && !pass.end;
        for input in pass.inputs {
            if !input.down {
                self.release(&mut step);
            } else if self.held.is_none() && interactive && pose.valid {
                if let Some(device) = device_pose(input.device) {
                    self.held = Some((input.device, compose(&invert_rigid(&device), &to_mat(pose))));
                }
            }
        }
        if let (Some((held, _)), Some(laser)) = (self.held, pass.laser_device) {
            if held != laser {
                self.release(&mut step);
                step.laser_moved = true;
            }
        }
        if let Some((device, offset)) = self.held {
            if let Some(device) = device_pose(device) {
                *pose = from_mat(compose(&device, &offset));
                step.moved = true;
            }
        }
        step
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEAD: Mat34 = [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 1.6], [0.0, 0.0, 1.0, 0.0]];

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-5
    }

    #[test]
    fn in_front_faces_the_head() {
        let pose = place_in_front(&HEAD);
        assert!(close(pose.m[2][3], -1.0) && close(pose.m[1][3], f64::from(1.6f32)));
        assert!(close(pose.m[2][2], 1.0), "{pose:?}");
        // Looking straight down.
        let down: Mat34 = [[1.0, 0.0, 0.0, 0.0], [0.0, 0.0, 1.0, 1.6], [0.0, -1.0, 0.0, 0.0]];
        assert!(close(place_in_front(&down).m[2][3], -1.0));
    }

    #[test]
    fn buttons_move_and_turn_about_the_panel() {
        let pose = place_in_front(&HEAD);
        assert!(close(nudge(&pose, 0, 0.5).m[0][3], 0.5));
        let turned = rotate(&pose, Turn::Yaw, 90.0);
        assert!(close(turned.m[0][2], 1.0), "{turned:?}");
        assert!(close(turned.m[2][3], pose.m[2][3]));
        assert!(close(rotate(&pose, Turn::Pitch, 90.0).m[1][2], 1.0));
        assert!(close(rotate(&pose, Turn::Roll, 90.0).m[1][0], 1.0));
        assert_eq!(clamp_curve_deg(44.0), 40);
        assert_eq!(clamp_curve_deg(f64::NAN), 0);
        assert_eq!(curvature(200), 0.25);
    }

    #[test]
    fn a_grab_follows_until_released_or_the_laser_moves() {
        let mut grab = Grab::default();
        let mut pose = place_in_front(&HEAD);
        let start = pose;
        let hand = |x: f32| -> Mat34 { [[1.0, 0.0, 0.0, x], [0.0, 1.0, 0.0, 1.0], [0.0, 0.0, 1.0, 0.0]] };
        let press = [GrabInput { down: true, device: 3 }];
        let pass = |inputs, laser| LaserPass { inputs, end: false, interactive: true, laser_device: laser };
        let step = grab.step(pass(&press, Some(3)), |_| Some(hand(0.0)), &mut pose);
        assert!(step.moved && grab.active());
        grab.step(pass(&[], None), |_| Some(hand(0.3)), &mut pose);
        assert!(close(pose.m[0][3], start.m[0][3] + f64::from(0.3f32)));
        let step = grab.step(pass(&[], Some(4)), |_| Some(hand(0.9)), &mut pose);
        assert!(step.released && step.laser_moved && !step.moved);
        let step = grab.step(
            LaserPass { inputs: &press, end: true, interactive: true, laser_device: None },
            |_| Some(hand(0.0)),
            &mut pose,
        );
        assert_eq!(step, GrabStep::default());
    }
}
