//! Input state machines, gesture detectors, and interaction priority arbitration.
//!
//! Matches `web/src/scene/lobbyScene.ts` (trigger hysteresis, hold-to-recenter),
//! `web/src/xr/talkButton.ts` (A/X push-to-talk), and `web/src/world/worldInteract.ts`
//! (`combineInteractables` priority arbiter).

use std::collections::HashMap;

use glam::{Quat, Vec3};
use serde::{Deserialize, Serialize};
use vr_lobby_avatar::{step_hold_trigger, HandPose, Handedness};

/// Analog trigger pull (0..=1) that counts as a press, short of the physical click.
pub const TRIGGER_PRESS: f32 = 0.70;
/// Analog trigger pull below which it counts as released; hysteresis prevents chatter.
pub const TRIGGER_RELEASE: f32 = 0.55;

/// Default thumb-tip to index-tip distance (metres) that starts a hand pinch.
pub const PINCH_CLOSE_M: f32 = 0.025;
/// Default thumb-tip to index-tip distance (metres) that ends a hand pinch.
pub const PINCH_OPEN_M: f32 = 0.040;

/// xr-standard gamepad button index for the lower face button (A / X).
pub const TALK_BUTTON_INDEX: usize = 4;

/// Hold duration (seconds) required to trigger recalibration/recenter.
pub const RECENTER_HOLD_SEC: f32 = vr_lobby_avatar::RECENTER_HOLD_SEC;

/// WebXR 25-joint index for thumb tip (offset by -1 in wrist-local `HandPose::joints`).
const THUMB_TIP_FINGER_INDEX: usize = 3; // joint 4 - 1
/// WebXR 25-joint index for index tip (offset by -1 in wrist-local `HandPose::joints`).
const INDEX_TIP_FINGER_INDEX: usize = 8; // joint 9 - 1

/// Pure state transition matching `nextTriggerState` in `web/src/scene/lobbyScene.ts`.
///
/// `None` means the trigger has not yet been seen released, suppressing a trigger
/// that was already held before entering VR (e.g., clicking "Enter VR").
pub fn next_trigger_state(prev: Option<bool>, pull: f32) -> Option<bool> {
    if pull < TRIGGER_RELEASE {
        Some(false)
    } else if prev == Some(false) && pull >= TRIGGER_PRESS {
        Some(true)
    } else {
        prev
    }
}

/// Stateful analog trigger hysteresis tracker with initial-hold suppression.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TriggerHysteresis {
    state: Option<bool>,
}

impl TriggerHysteresis {
    pub fn new() -> Self {
        Self { state: None }
    }

    /// Resets back to the initial un-armed state (`None`).
    pub fn reset(&mut self) {
        self.state = None;
    }

    /// Raw internal state (`None` until first release below `TRIGGER_RELEASE`).
    pub fn state(&self) -> Option<bool> {
        self.state
    }

    /// Whether the trigger currently counts as pressed.
    pub fn is_pressed(&self) -> bool {
        self.state == Some(true)
    }

    /// Advances with an analog pull value (0..=1) and returns whether it is pressed.
    pub fn update(&mut self, pull: f32) -> bool {
        self.state = next_trigger_state(self.state, pull);
        self.is_pressed()
    }

    /// Advances with an analog pull value and returns `Some(true)` on press edge,
    /// `Some(false)` on release edge, or `None` if the pressed state did not change.
    pub fn update_edge(&mut self, pull: f32) -> Option<bool> {
        let was_pressed = self.is_pressed();
        let now_pressed = self.update(pull);
        if now_pressed != was_pressed {
            Some(now_pressed)
        } else {
            None
        }
    }
}

/// Computes thumb-tip to index-tip distance (metres) from a 25-joint `HandPose`.
/// Returns `None` for controller poses without a finger skeleton.
pub fn thumb_index_distance(hand: &HandPose) -> Option<f32> {
    let joints = hand.joints.as_ref()?;
    let t = THUMB_TIP_FINGER_INDEX * 3;
    let i = INDEX_TIP_FINGER_INDEX * 3;
    let thumb = Vec3::new(joints[t], joints[t + 1], joints[t + 2]);
    let index = Vec3::new(joints[i], joints[i + 1], joints[i + 2]);
    Some(thumb.distance(index))
}

/// Hand-tracking pinch detector with close/open distance hysteresis.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PinchDetector {
    close_m: f32,
    open_m: f32,
    pinching: bool,
}

impl Default for PinchDetector {
    fn default() -> Self {
        Self::new()
    }
}

impl PinchDetector {
    pub fn new() -> Self {
        Self::with_thresholds(PINCH_CLOSE_M, PINCH_OPEN_M)
    }

    pub fn with_thresholds(close_m: f32, open_m: f32) -> Self {
        Self {
            close_m,
            open_m: open_m.max(close_m),
            pinching: false,
        }
    }

    pub fn reset(&mut self) {
        self.pinching = false;
    }

    pub fn is_pinching(&self) -> bool {
        self.pinching
    }

    /// Updates directly from a thumb-to-index tip distance in metres.
    pub fn update_distance(&mut self, dist_m: f32) -> bool {
        if !self.pinching && dist_m <= self.close_m {
            self.pinching = true;
        } else if self.pinching && dist_m >= self.open_m {
            self.pinching = false;
        }
        self.pinching
    }

    /// Updates from an optional 25-joint `HandPose`. Missing hands or controller-only
    /// poses without a skeleton release the pinch.
    pub fn update(&mut self, hand: Option<&HandPose>) -> bool {
        match hand.and_then(thumb_index_distance) {
            Some(dist) => self.update_distance(dist),
            None => {
                self.pinching = false;
                false
            }
        }
    }

    /// Updates from an optional `HandPose` and returns press/release edge transitions.
    pub fn update_edge(&mut self, hand: Option<&HandPose>) -> Option<bool> {
        let was = self.pinching;
        let now = self.update(hand);
        if now != was {
            Some(now)
        } else {
            None
        }
    }
}

/// Reads the push-to-talk face button matching `readTalkButton` in `web/src/xr/talkButton.ts`.
/// Hand-tracked profiles always return `None`.
pub fn read_talk_button(is_hand_profile: bool, buttons_pressed: &[bool]) -> Option<bool> {
    if is_hand_profile {
        return None;
    }
    buttons_pressed.get(TALK_BUTTON_INDEX).copied()
}

/// Pure transition matching `nextTalkButton` in `web/src/xr/talkButton.ts`.
/// Suppresses a button already held down before VR started (`prev == None`).
pub fn next_talk_button(prev: Option<bool>, pressed: Option<bool>) -> Option<bool> {
    if pressed == Some(true) && prev.is_none() {
        None
    } else {
        pressed
    }
}

/// Stateful push-to-talk face button tracker matching `talkButton.ts`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TalkButtonState {
    state: Option<bool>,
}

impl TalkButtonState {
    pub fn new() -> Self {
        Self { state: None }
    }

    pub fn reset(&mut self) {
        self.state = None;
    }

    pub fn state(&self) -> Option<bool> {
        self.state
    }

    pub fn is_pressed(&self) -> bool {
        self.state == Some(true)
    }

    /// Advances state and returns `Some(true)` on press edge, `Some(false)` on release edge,
    /// or `None` if unchanged.
    pub fn update(&mut self, pressed: Option<bool>) -> Option<bool> {
        let was = self.state;
        let now = next_talk_button(was, pressed);
        self.state = now;
        let was_down = was == Some(true);
        let now_down = now == Some(true);
        if now_down != was_down {
            Some(now_down)
        } else {
            None
        }
    }
}

/// Stateful hold-to-trigger timer (`RECENTER_HOLD_SEC = 0.5`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HoldTrigger {
    threshold_sec: f32,
    held_sec: f32,
    triggered: bool,
}

impl Default for HoldTrigger {
    fn default() -> Self {
        Self::new()
    }
}

impl HoldTrigger {
    pub fn new() -> Self {
        Self::with_threshold(RECENTER_HOLD_SEC)
    }

    pub fn with_threshold(threshold_sec: f32) -> Self {
        Self {
            threshold_sec: threshold_sec.max(0.0),
            held_sec: 0.0,
            triggered: false,
        }
    }

    pub fn reset(&mut self) {
        self.held_sec = 0.0;
        self.triggered = false;
    }

    pub fn held_sec(&self) -> f32 {
        self.held_sec
    }

    pub fn triggered(&self) -> bool {
        self.triggered
    }

    /// Normalized progress in `0.0..=1.0`.
    pub fn progress(&self) -> f32 {
        if self.threshold_sec <= 0.0 {
            return if self.triggered { 1.0 } else { 0.0 };
        }
        (self.held_sec / self.threshold_sec).clamp(0.0, 1.0)
    }

    /// Advances hold state and returns `true` on the single frame it fires.
    pub fn step(&mut self, pressed: bool, dt_sec: f32) -> bool {
        let (held, triggered, fired) =
            step_hold_trigger(pressed, dt_sec, self.held_sec, self.triggered, self.threshold_sec);
        self.held_sec = held;
        self.triggered = triggered;
        fired
    }
}

/// Which pointer ray or hand is interacting with the scene.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PointerSourceId {
    Left,
    Right,
    Flat,
}

impl PointerSourceId {
    pub fn as_handedness(self) -> Option<Handedness> {
        match self {
            Self::Left => Some(Handedness::Left),
            Self::Right => Some(Handedness::Right),
            Self::Flat => None,
        }
    }
}

impl From<Handedness> for PointerSourceId {
    fn from(side: Handedness) -> Self {
        match side {
            Handedness::Left => Self::Left,
            Handedness::Right => Self::Right,
        }
    }
}

/// Interactable object group (wrist menu, drawer, game desk, world entities).
/// Mirrors `SceneInteractable` + `CombinableInteractable` in `web/src/`.
pub trait SceneInteractable {
    /// Distance along the ray to what `source` is now pointing at, or `None`.
    fn aim(&mut self, source: PointerSourceId, origin: Vec3, direction: Vec3) -> Option<f32>;
    /// Clears any hover/aim state for `source`.
    fn clear_aim(&mut self, source: PointerSourceId);
    /// World pose of a tracked hand / controller grip, or `None` when untracked.
    fn set_local_hand(
        &mut self,
        hand: Handedness,
        position: Option<Vec3>,
        quaternion: Option<Quat>,
    );
    /// Handles a button/pinch down; returns `true` if this interactable consumed it.
    fn press(&mut self, source: PointerSourceId) -> bool;
    /// Releases whatever `source` is holding or pressing.
    fn release(&mut self, source: PointerSourceId);
    /// Releases all sources (tracking loss or session end).
    fn release_all(&mut self);
    /// Tells `CombinedInteractables` that `source` is busy carrying something.
    fn is_holding(&self, _source: PointerSourceId) -> bool {
        false
    }
}

/// Priority arbiter letting multiple `SceneInteractable`s share one scene slot.
/// Exact Rust counterpart to `combineInteractables` in `web/src/world/worldInteract.ts`.
#[derive(Default)]
pub struct CombinedInteractables {
    items: Vec<Box<dyn SceneInteractable>>,
    aimed: HashMap<PointerSourceId, usize>,
    pressed: HashMap<PointerSourceId, usize>,
}

impl CombinedInteractables {
    pub fn new(items: Vec<Box<dyn SceneInteractable>>) -> Self {
        Self {
            items,
            aimed: HashMap::new(),
            pressed: HashMap::new(),
        }
    }

    pub fn push(&mut self, item: Box<dyn SceneInteractable>) {
        self.items.push(item);
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn get(&self, index: usize) -> Option<&dyn SceneInteractable> {
        self.items.get(index).map(|b| b.as_ref())
    }

    pub fn get_mut(&mut self, index: usize) -> Option<&mut (dyn SceneInteractable + 'static)> {
        self.items.get_mut(index).map(|b| b.as_mut())
    }

    fn holder_of(&self, source: PointerSourceId) -> Option<usize> {
        self.pressed
            .get(&source)
            .copied()
            .or_else(|| self.items.iter().position(|item| item.is_holding(source)))
    }

    fn clear_others(&mut self, source: PointerSourceId, keep: Option<usize>) {
        for (idx, item) in self.items.iter_mut().enumerate() {
            if Some(idx) != keep {
                item.clear_aim(source);
            }
        }
    }
}

impl SceneInteractable for CombinedInteractables {
    fn aim(&mut self, source: PointerSourceId, origin: Vec3, direction: Vec3) -> Option<f32> {
        self.aimed.remove(&source);
        if let Some(holder) = self.holder_of(source) {
            self.clear_others(source, Some(holder));
            let d = self.items[holder].aim(source, origin, direction);
            if d.is_some() {
                self.aimed.insert(source, holder);
            }
            return d;
        }
        let mut best: Option<f32> = None;
        let mut winner: Option<usize> = None;
        for (idx, item) in self.items.iter_mut().enumerate() {
            let Some(d) = item.aim(source, origin, direction) else {
                continue;
            };
            if let Some(b) = best {
                if d >= b {
                    continue;
                }
            }
            best = Some(d);
            winner = Some(idx);
        }
        self.clear_others(source, winner);
        if let Some(idx) = winner {
            self.aimed.insert(source, idx);
        }
        best
    }

    fn clear_aim(&mut self, source: PointerSourceId) {
        self.aimed.remove(&source);
        self.clear_others(source, None);
    }

    fn set_local_hand(
        &mut self,
        hand: Handedness,
        position: Option<Vec3>,
        quaternion: Option<Quat>,
    ) {
        for item in &mut self.items {
            item.set_local_hand(hand, position, quaternion);
        }
    }

    fn press(&mut self, source: PointerSourceId) -> bool {
        if let Some(holder) = self.holder_of(source) {
            return self.items[holder].press(source);
        }
        let first = self.aimed.get(&source).copied();
        if let Some(idx) = first {
            if self.items[idx].press(source) {
                if source != PointerSourceId::Flat {
                    self.pressed.insert(source, idx);
                }
                return true;
            }
        }
        for (idx, item) in self.items.iter_mut().enumerate() {
            if Some(idx) == first {
                continue;
            }
            if item.press(source) {
                if source != PointerSourceId::Flat {
                    self.pressed.insert(source, idx);
                }
                return true;
            }
        }
        false
    }

    fn release(&mut self, source: PointerSourceId) {
        self.pressed.remove(&source);
        for item in &mut self.items {
            item.release(source);
        }
    }

    fn release_all(&mut self) {
        self.pressed.clear();
        for item in &mut self.items {
            item.release_all();
        }
    }

    fn is_holding(&self, source: PointerSourceId) -> bool {
        self.items.iter().any(|item| item.is_holding(source))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vr_lobby_proto::HAND_JOINTS_BYTES;

    fn make_hand_with_tip_dist(dist_m: f32) -> HandPose {
        let mut joints = [0.0f32; HAND_JOINTS_BYTES];
        // Thumb tip at (0, 0, -0.05), index tip offset along +X by dist_m
        joints[THUMB_TIP_FINGER_INDEX * 3] = 0.0;
        joints[THUMB_TIP_FINGER_INDEX * 3 + 1] = 0.0;
        joints[THUMB_TIP_FINGER_INDEX * 3 + 2] = -0.05;
        joints[INDEX_TIP_FINGER_INDEX * 3] = dist_m;
        joints[INDEX_TIP_FINGER_INDEX * 3 + 1] = 0.0;
        joints[INDEX_TIP_FINGER_INDEX * 3 + 2] = -0.05;
        HandPose {
            wrist_pos: [0.0; 3],
            wrist_quat: [0.0, 0.0, 0.0, 1.0],
            joints: Some(joints),
        }
    }

    #[test]
    fn trigger_hysteresis_suppresses_initial_hold_and_uses_deadband() {
        let mut t = TriggerHysteresis::new();
        // Held from before VR: must stay suppressed until seen released.
        assert!(!t.update(0.95));
        assert_eq!(t.state(), None);
        assert_eq!(t.update_edge(0.60), None);
        assert_eq!(t.state(), None);
        // Release below TRIGGER_RELEASE arms it.
        assert_eq!(t.update_edge(0.54), None);
        assert_eq!(t.state(), Some(false));
        // Pulling to 0.65 does not yet press.
        assert_eq!(t.update_edge(0.65), None);
        assert!(!t.is_pressed());
        // Pulling past 0.70 presses once.
        assert_eq!(t.update_edge(0.70), Some(true));
        assert!(t.is_pressed());
        // Dipping to 0.56 holds pressed.
        assert_eq!(t.update_edge(0.56), None);
        assert!(t.is_pressed());
        // Dropping below 0.55 releases.
        assert_eq!(t.update_edge(0.54), Some(false));
        assert!(!t.is_pressed());
    }

    #[test]
    fn pinch_detector_measures_thumb_index_with_hysteresis() {
        let mut p = PinchDetector::new();
        let open = make_hand_with_tip_dist(0.06);
        let mid = make_hand_with_tip_dist(0.032);
        let closed = make_hand_with_tip_dist(0.018);

        assert!(!p.update(Some(&open)));
        assert!(!p.update(Some(&mid)));
        assert_eq!(p.update_edge(Some(&closed)), Some(true));
        assert!(p.update(Some(&mid)));
        assert_eq!(p.update_edge(Some(&open)), Some(false));

        // Controller-only pose releases active pinch.
        assert_eq!(p.update_edge(Some(&closed)), Some(true));
        let controller = HandPose {
            wrist_pos: [0.0; 3],
            wrist_quat: [0.0, 0.0, 0.0, 1.0],
            joints: None,
        };
        assert_eq!(p.update_edge(Some(&controller)), Some(false));
    }

    #[test]
    fn talk_button_suppresses_initial_hold_and_ignores_hands() {
        assert_eq!(read_talk_button(true, &[true; 6]), None);
        assert_eq!(read_talk_button(false, &[false, false, false, false, true]), Some(true));
        assert_eq!(read_talk_button(false, &[false; 3]), None);

        let mut talk = TalkButtonState::new();
        assert_eq!(talk.update(Some(true)), None);
        assert_eq!(talk.state(), None);
        assert_eq!(talk.update(Some(false)), None);
        assert_eq!(talk.state(), Some(false));
        assert_eq!(talk.update(Some(true)), Some(true));
        assert!(talk.is_pressed());
        assert_eq!(talk.update(Some(true)), None);
        assert_eq!(talk.update(Some(false)), Some(false));
        assert!(!talk.is_pressed());
    }

    #[test]
    fn hold_trigger_fires_once_per_hold() {
        let mut h = HoldTrigger::new();
        assert!(!h.step(true, 0.3));
        assert!(h.progress() > 0.5 && h.progress() < 1.0);
        assert!(h.step(true, 0.25));
        assert!(!h.step(true, 0.5));
        assert!(!h.step(false, 0.1));
        assert_eq!(h.held_sec(), 0.0);
        assert!(h.step(true, 0.5));
    }

    struct StubInteractable {
        aim_dist: Option<f32>,
        accept_press: bool,
        holding: HashMap<PointerSourceId, bool>,
        presses: usize,
        releases: usize,
        clears: usize,
        last_aim: Option<PointerSourceId>,
    }

    impl StubInteractable {
        fn new(aim_dist: Option<f32>, accept_press: bool) -> Self {
            Self {
                aim_dist,
                accept_press,
                holding: HashMap::new(),
                presses: 0,
                releases: 0,
                clears: 0,
                last_aim: None,
            }
        }
    }

    impl SceneInteractable for StubInteractable {
        fn aim(&mut self, source: PointerSourceId, _origin: Vec3, _direction: Vec3) -> Option<f32> {
            self.last_aim = Some(source);
            self.aim_dist
        }
        fn clear_aim(&mut self, _source: PointerSourceId) {
            self.clears += 1;
            self.last_aim = None;
        }
        fn set_local_hand(&mut self, _hand: Handedness, _p: Option<Vec3>, _q: Option<Quat>) {}
        fn press(&mut self, source: PointerSourceId) -> bool {
            if self.accept_press {
                self.presses += 1;
                self.holding.insert(source, true);
                true
            } else {
                false
            }
        }
        fn release(&mut self, source: PointerSourceId) {
            self.releases += 1;
            self.holding.remove(&source);
        }
        fn release_all(&mut self) {
            self.releases += 1;
            self.holding.clear();
        }
        fn is_holding(&self, source: PointerSourceId) -> bool {
            self.holding.get(&source).copied().unwrap_or(false)
        }
    }

    #[test]
    fn combined_interactables_picks_nearest_and_locks_holder() {
        let a = StubInteractable::new(Some(2.0), true);
        let b = StubInteractable::new(Some(1.0), true);
        let mut combined = CombinedInteractables::new(vec![Box::new(a), Box::new(b)]);

        let d = combined.aim(PointerSourceId::Right, Vec3::ZERO, Vec3::NEG_Z);
        assert_eq!(d, Some(1.0));
        assert!(combined.press(PointerSourceId::Right));
        // While Right holds `b`, even if `b` aims farther than `a`, `b` stays locked.
        assert_eq!(
            combined.aim(PointerSourceId::Right, Vec3::ZERO, Vec3::NEG_Z),
            Some(1.0)
        );
        assert!(combined.is_holding(PointerSourceId::Right));
        combined.release(PointerSourceId::Right);
        assert!(!combined.is_holding(PointerSourceId::Right));
    }

    #[test]
    fn combined_interactables_falls_through_on_press_and_flat_does_not_stick() {
        let near_refuse = StubInteractable::new(Some(0.5), false);
        let far_accept = StubInteractable::new(Some(1.5), true);
        let mut combined = CombinedInteractables::new(vec![Box::new(near_refuse), Box::new(far_accept)]);

        assert_eq!(
            combined.aim(PointerSourceId::Flat, Vec3::ZERO, Vec3::NEG_Z),
            Some(0.5)
        );
        assert!(combined.press(PointerSourceId::Flat));
        // Flat press does not lock `pressed`; releasing clears holding.
        combined.release(PointerSourceId::Flat);
        assert!(!combined.is_holding(PointerSourceId::Flat));
    }
}
