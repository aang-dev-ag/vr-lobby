//! When a wrist panel shows: its face turned to the eyes, the eyes turned to it, and the hand near enough, for long
//! enough. All of it is set on the dashboard's *Visibility* page.

use crate::Mat34;

/// How much each limit gives once the panel shows, so it does not flicker at an edge.
const KEEP_DEG: f64 = 8.0;
const KEEP_M: f64 = 0.08;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WristShow {
    /// How far the wrist may be turned from its showing pose, degrees.
    pub face_deg: f64,
    /// How far from the middle of the view the panel may be, degrees.
    pub look_deg: f64,
    /// How far from the eyes, metres.
    pub distance_m: f64,
    /// How long all of it has to hold before the panel appears, seconds.
    pub delay_s: f64,
    /// Where the eyes are in the showing pose, as a direction in the panel's own axes. `[0, 0, 1]` is straight at its
    /// face; "Record my pose" puts the player's own there.
    pub face_dir: [f64; 3],
}

impl Default for WristShow {
    fn default() -> Self {
        Self { face_deg: 35.0, look_deg: 30.0, distance_m: 0.6, delay_s: 0.2, face_dir: [0.0, 0.0, 1.0] }
    }
}

/// What the three limits are held against.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Reading {
    pub face_deg: f64,
    pub look_deg: f64,
    pub distance_m: f64,
}

fn unit(v: [f64; 3]) -> Option<[f64; 3]> {
    let length = v.iter().map(|c| c * c).sum::<f64>().sqrt();
    (length.is_finite() && length > 1e-4).then(|| v.map(|c| c / length))
}

fn angle(a: [f64; 3], b: [f64; 3]) -> f64 {
    (0..3).map(|i| a[i] * b[i]).sum::<f64>().clamp(-1.0, 1.0).acos().to_degrees()
}

/// The direction from the panel to the head, in the panel's axes.
pub fn face_direction(panel: &Mat34, head: &Mat34) -> Option<[f64; 3]> {
    let to_head = unit(std::array::from_fn(|i| f64::from(head[i][3] - panel[i][3])))?;
    unit(std::array::from_fn(|axis| (0..3).map(|row| f64::from(panel[row][axis]) * to_head[row]).sum()))
}

pub fn reading(panel: &Mat34, head: &Mat34, face_dir: [f64; 3]) -> Option<Reading> {
    let to_panel: [f64; 3] = std::array::from_fn(|i| f64::from(panel[i][3] - head[i][3]));
    let distance_m = to_panel.iter().map(|c| c * c).sum::<f64>().sqrt();
    // The head looks along its -z.
    let forward = std::array::from_fn(|i| -f64::from(head[i][2]));
    Some(Reading {
        face_deg: angle(face_direction(panel, head)?, unit(face_dir)?),
        look_deg: angle(unit(forward)?, unit(to_panel)?),
        distance_m,
    })
}

/// Room around a recorded pose, and the tightest it sets a limit.
const POSE_SLACK_DEG: f64 = 15.0;
const POSE_SLACK_M: f64 = 0.15;
const POSE_LEAST_LOOK_DEG: f64 = 35.0;
const POSE_LEAST_DISTANCE_M: f64 = 0.6;

impl WristShow {
    /// Makes the pose held now one that shows the panel: the wrist's turn, and how far down it is looked at and how
    /// far it is held, each with some room. Returns what was measured.
    pub fn take_pose(&mut self, panel: &Mat34, head: &Mat34) -> Option<Reading> {
        let dir = face_direction(panel, head)?;
        let at = reading(panel, head, dir)?;
        self.face_dir = dir;
        self.look_deg = (at.look_deg + POSE_SLACK_DEG).ceil().clamp(POSE_LEAST_LOOK_DEG, 90.0);
        self.distance_m =
            ((at.distance_m + POSE_SLACK_M) * 100.0).ceil().clamp(POSE_LEAST_DISTANCE_M * 100.0, 200.0) / 100.0;
        Some(at)
    }

    pub fn met(&self, at: Reading, shown: bool) -> bool {
        let (deg, m) = if shown { (KEEP_DEG, KEEP_M) } else { (0.0, 0.0) };
        at.face_deg <= self.face_deg + deg && at.look_deg <= self.look_deg + deg && at.distance_m <= self.distance_m + m
    }
}

/// The limits over time.
#[derive(Default)]
pub struct Glance {
    since: Option<f64>,
    shown: bool,
}

impl Glance {
    /// `held` keeps a shown panel up whatever the limits say (the laser is on it).
    pub fn update(&mut self, show: &WristShow, at: Option<Reading>, held: bool, now: f64) -> bool {
        let met = at.is_some_and(|at| show.met(at, self.shown));
        if met {
            let since = *self.since.get_or_insert(now);
            self.shown |= now - since >= show.delay_s - 1e-6;
        } else {
            self.since = None;
            self.shown &= held;
        }
        self.shown
    }

    /// Waiting out the delay.
    pub fn pending(&self) -> bool {
        self.since.is_some() && !self.shown
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEAD: Mat34 = [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0]];
    /// Half a metre ahead, face towards the head.
    const AHEAD: Mat34 = [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, -0.5]];

    #[test]
    fn every_limit_has_to_hold() {
        let show = WristShow::default();
        let at = reading(&AHEAD, &HEAD, show.face_dir).unwrap();
        assert!(at.face_deg < 0.1 && at.look_deg < 0.1 && (at.distance_m - 0.5).abs() < 1e-6, "{at:?}");
        assert!(show.met(at, false));
        assert!(!show.met(Reading { face_deg: 40.0, ..at }, false));
        assert!(show.met(Reading { face_deg: 40.0, ..at }, true));
        assert!(!show.met(Reading { look_deg: 45.0, ..at }, true));
        assert!(!show.met(Reading { distance_m: 0.9, ..at }, true));
    }

    #[test]
    fn a_recorded_pose_is_what_shows() {
        // Turned a quarter: the head is off the panel's side.
        let turned: Mat34 = [[0.0, 0.0, -1.0, 0.0], [0.0, 1.0, 0.0, 0.0], [1.0, 0.0, 0.0, -0.5]];
        assert!(reading(&turned, &HEAD, [0.0, 0.0, 1.0]).unwrap().face_deg > 80.0);
        let own = face_direction(&turned, &HEAD).unwrap();
        assert!(reading(&turned, &HEAD, own).unwrap().face_deg < 0.1);
    }

    #[test]
    fn a_recorded_pose_meets_every_limit() {
        // Low and far, seen out of the bottom of the view.
        let low: Mat34 = [[1.0, 0.0, 0.0, 0.0], [0.0, 0.0, 1.0, -0.6], [0.0, -1.0, 0.0, -0.4]];
        let mut show = WristShow::default();
        assert!(!show.met(reading(&low, &HEAD, show.face_dir).unwrap(), false));
        show.take_pose(&low, &HEAD).unwrap();
        assert!(show.met(reading(&low, &HEAD, show.face_dir).unwrap(), false), "{show:?}");
    }

    #[test]
    fn it_waits_and_the_laser_holds_it() {
        let show = WristShow::default();
        let good = reading(&AHEAD, &HEAD, show.face_dir);
        let mut glance = Glance::default();
        assert!(!glance.update(&show, good, false, 0.0));
        assert!(glance.pending());
        assert!(glance.update(&show, good, false, 0.25));
        assert!(glance.update(&show, None, true, 0.3));
        assert!(!glance.update(&show, None, false, 0.4));
    }
}
