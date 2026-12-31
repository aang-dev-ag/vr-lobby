//! Where the panel is and how much of it shows.

use comm_openvr::{Hand, Matrix34, DEVICE_HMD};
use comm_panel::config::{Attachment, Config, DetachedPose};
use comm_panel::detached::{curvature, to_mat};
use comm_panel::placement::{attachment_transform, compose, pointing_at, wrist_poll_interval, Presentation, WristFade};
use comm_panel::show::{reading, Glance};

use super::{check, Screen};

const RETRY_S: f64 = 0.1;
/// Which device a hand is, is asked again this often (a reconnect can change it).
const ROLE_CHECK_S: f64 = 1.0;
/// Stands for "fixed in the room" where a device number is expected.
const ROOM: u32 = u32::MAX - 1;

pub(crate) struct Placement {
    width_m: f64,
    columns: u32,
    /// The panel relative to its device.
    transform: Matrix34,
    dirty: bool,
    attached: Option<u32>,
    room: DetachedPose,
    curvature: f32,
    fade: WristFade,
    glance: Glance,
    presentation: Presentation,
    wrist: Option<(Hand, f64, Option<u32>)>,
    next: f64,
}

impl Default for Placement {
    fn default() -> Self {
        Self {
            width_m: 0.0,
            columns: 0,
            transform: [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0]],
            dirty: true,
            attached: None,
            room: DetachedPose::default(),
            curvature: 0.0,
            fade: WristFade::default(),
            glance: Glance::default(),
            presentation: Presentation::default(),
            wrist: None,
            next: 0.0,
        }
    }
}

impl Placement {
    /// The overlay's width: `width_m` is one column's, so the text keeps its size whatever the layout.
    pub(crate) fn width_m(&self) -> f32 {
        (self.width_m * f64::from(self.columns.max(1))) as f32
    }

    /// True if the number of columns changed.
    pub(crate) fn set_columns(&mut self, columns: u32) -> bool {
        std::mem::replace(&mut self.columns, columns) != columns
    }
}

impl Screen {
    /// Takes on a changed config: size, place, opacity, shown.
    pub fn apply_config(&mut self, config: &Config, now: f64) {
        self.placement.width_m = config.width_m;
        check("panel width", self.vr.set_width(self.panel, self.placement.width_m()));
        self.placement.transform = attachment_transform(config);
        self.placement.dirty = true;
        self.update_placement(config, now);
    }

    /// Moves the panel without applying anything else (while it is grabbed).
    pub fn show_in_room(&mut self, pose: &DetachedPose) {
        if pose.valid && check("placing in the room", self.vr.place_in_room(self.panel, &to_mat(pose))) {
            self.placement.attached = Some(ROOM);
            self.placement.room = *pose;
        }
    }

    pub fn set_preview(&mut self, preview: bool, now: f64) {
        if preview != self.preview {
            self.preview = preview;
            self.placement.next = now;
        }
    }

    /// Where the wrist panel and the head are now.
    pub fn wrist_and_head(&mut self, config: &Config, now: f64) -> Option<(Matrix34, Matrix34)> {
        let hand = match config.attachment {
            Attachment::LeftWrist => Hand::Left,
            Attachment::RightWrist => Hand::Right,
            _ => return None,
        };
        let device = self.wrist_device(hand, now)?;
        let controller = self.vr.device_pose(device)?;
        Some((compose(&controller, &self.placement.transform), self.vr.device_pose(DEVICE_HMD)?))
    }

    /// The other controller is aimed at the wrist panel, which holds it up.
    pub fn pointed(&self) -> bool {
        self.pointed
    }

    /// The panel is kept up whatever the glance says, because it is being adjusted.
    pub fn forced(&self) -> bool {
        self.preview
    }

    pub fn panel_shown(&self) -> bool {
        self.placement.presentation.shown()
    }

    /// When [`Screen::update_placement`] is wanted again; infinite if nothing is pending.
    pub fn next_placement_at(&self) -> f64 {
        self.placement.next
    }

    fn wrist_device(&mut self, hand: Hand, now: f64) -> Option<u32> {
        match self.placement.wrist {
            Some((held, at, device)) if held == hand && now - at < ROLE_CHECK_S => device,
            _ => {
                let device = self.vr.controller(hand);
                self.placement.wrist = Some((hand, now, device));
                device
            }
        }
    }

    /// Follows the wrist fade and lost tracking, and retries what SteamVR refused.
    pub fn update_placement(&mut self, config: &Config, now: f64) {
        // Only a panel fixed in the room curves.
        let detached = config.attachment == Attachment::Detached;
        let wanted = if detached { curvature(config.detached_curve_deg) } else { 0.0 };
        let mut retry = false;
        if wanted != self.placement.curvature {
            if check("curving", self.vr.set_curvature(self.panel, wanted)) {
                self.placement.curvature = wanted;
            } else {
                retry = true;
            }
        }
        let hand = match config.attachment {
            Attachment::LeftWrist => Some(Hand::Left),
            Attachment::RightWrist => Some(Hand::Right),
            _ => None,
        };
        let mut device = DEVICE_HMD;
        let mut pointed = false;
        // False hides it at once.
        let mut present = config.visible;
        let mut target = 1.0;
        if detached {
            device = ROOM;
            // Never placed: hidden until it is.
            present &= config.detached_pose.valid;
            let moved = self.placement.dirty
                || self.placement.attached != Some(ROOM)
                || self.placement.room != config.detached_pose;
            if present && moved {
                self.show_in_room(&config.detached_pose);
                if self.placement.attached == Some(ROOM) {
                    self.placement.dirty = false;
                } else {
                    (present, retry) = (false, true);
                }
            }
        } else {
            if let Some(hand) = hand.filter(|_| present) {
                let found = self.wrist_device(hand, now);
                let other = self.vr.controller(if hand == Hand::Left { Hand::Right } else { Hand::Left });
                let poses = self.vr.device_poses(found.max(other).map_or(1, |d| d + 1));
                let pose = |d: u32| poses.get(d as usize).copied().flatten();
                match (found, found.and_then(pose), pose(DEVICE_HMD)) {
                    (Some(found), Some(controller), Some(head)) => {
                        device = found;
                        let panel = compose(&controller, &self.placement.transform);
                        if let Some(aim) = other.and_then(pose) {
                            let radius = f64::from(self.placement.width_m()) / 2.0;
                            pointed = pointing_at(&aim, &panel, radius, self.pointed);
                        }
                        if config.wrist_fade && !self.preview {
                            let show = &config.wrist_show;
                            let at = reading(&panel, &head, show.face_dir);
                            let shown = self.placement.glance.update(show, at, pointed, now);
                            target = f64::from(u8::from(shown));
                        }
                    }
                    _ => {
                        present = false;
                        self.placement.glance.reset();
                    }
                }
            }
            if present && (self.placement.dirty || self.placement.attached != Some(device)) {
                if check("placing", self.vr.place_on_device(self.panel, device, &self.placement.transform)) {
                    self.placement.attached = Some(device);
                    self.placement.dirty = false;
                } else {
                    // Not left at its old place.
                    (present, retry) = (false, true);
                }
            }
        }
        let shown = self.placement.fade.update(hand.is_some(), present, device, target, now);
        // A panel that has mostly faded away takes no presses.
        self.set_pointed(pointed && present && shown > 0.5);
        let (vr, panel) = (&self.vr, self.panel);
        retry |= self.placement.presentation.apply(
            config.alpha * shown,
            |alpha| check("opacity", vr.set_alpha(panel, alpha as f32)),
            |show| check("visibility", if show { vr.show_overlay(panel) } else { vr.hide_overlay(panel) }),
        );
        let mut interval = f64::INFINITY;
        if hand.is_some() && config.visible {
            let target = if present { target } else { 0.0 };
            interval = wrist_poll_interval(shown, target, self.placement.glance.pending());
        }
        if retry {
            interval = interval.min(RETRY_S);
        }
        self.placement.next = now + interval;
    }
}
