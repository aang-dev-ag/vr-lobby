//! Renderer-agnostic 3D `GameDesk` state, geometry math, interaction, paging, remote tie-break,
//! and instanced/batched snapshot structs matching `web/src/games/gameDesk.ts`.

use std::collections::BTreeMap;
use std::f32::consts::FRAC_PI_2;

use glam::{Quat, Vec3};
use serde::{Deserialize, Serialize};

use crate::library::{
    cart_key, layout_shelf, CartFocus, CartState, ConsoleCart, GameEntry, Hand, TvState, TvTone,
    RACK_PAGE_SIZE,
};

// Desk stands between the two seats and the big screens, low enough not to hide them.
pub const DESK_TOP_Y: f32 = 0.92;
pub const DESK_CENTER_Z: f32 = 1.2;
pub const DESK_WIDTH: f32 = 2.3;
pub const DESK_DEPTH: f32 = 0.72;

pub const CART_W: f32 = 0.07;
pub const CART_H: f32 = 0.105;
pub const CART_D: f32 = 0.012;
pub const LABEL_W: u32 = 128;
pub const LABEL_H: u32 = 192;

pub const RACK_COLUMNS: usize = 9;
pub const RACK_TIERS: usize = RACK_PAGE_SIZE / RACK_COLUMNS;
pub const RACK_PITCH_X: f32 = 0.085;
pub const RACK_CENTER_X: f32 = 0.63;
pub const RACK_FRONT_Z: f32 = 1.44;
pub const RACK_TIER_DEPTH: f32 = 0.13;
pub const RACK_TIER_RISE: f32 = 0.075;
pub const RACK_TILT_RAD: f32 = -0.45;

pub const CONSOLE_POS: Vec3 = Vec3::new(0.0, DESK_TOP_Y + 0.035, 1.32);
pub const CONSOLE_SLOT: Vec3 = Vec3::new(0.0, DESK_TOP_Y + 0.07 + 0.032, 1.32);
pub const CONSOLE_AIM_RADIUS: f32 = 0.17;
pub const CONSOLE_DROP_RADIUS: f32 = 0.20;
pub const CART_AIM_RADIUS: f32 = 0.05;
pub const NEAR_GRAB_RADIUS: f32 = 0.11;
pub const PAGER_OFFSET_X: f32 = 0.3;
pub const PAGER_AIM_RADIUS: f32 = 0.04;
pub const PAGER_SIZE: f32 = 0.055;
pub const PLATE_WIDTH: f32 = 0.5;
pub const PLATE_HEIGHT: f32 = 0.047;

pub const TV_W: f32 = 0.48;
pub const TV_H: f32 = 0.27;
pub const TV_POS: Vec3 = Vec3::new(0.0, DESK_TOP_Y + 0.03 + TV_H / 2.0, 0.98);
pub const TV_TILT_RAD: f32 = -0.1;
pub const TV_CANVAS_W: u32 = 640;
pub const TV_CANVAS_H: u32 = 360;

pub const COLOR_DESK_WOOD: u32 = 0x1c2b3c;
pub const COLOR_DARK: u32 = 0x0f1822;
pub const COLOR_CONSOLE_SHELL: u32 = 0x3a4658;
pub const COLOR_LOCAL: u32 = 0x2a7fa8;
pub const COLOR_REMOTE: u32 = 0x6d56b8;
pub const COLOR_SHARED: u32 = 0x34d399;
pub const COLOR_SHARED_EMISSIVE: u32 = 0x0f5a40;
pub const COLOR_BACK: u32 = 0x151c26;
pub const COLOR_EDGE_LOCAL: u32 = 0x38bdf8;
pub const COLOR_EDGE_REMOTE: u32 = 0xa78bfa;
pub const COLOR_LED_IDLE: u32 = 0x3b4a5c;

pub fn tone_color_rgb(tone: TvTone) -> u32 {
    match tone {
        TvTone::Idle | TvTone::Info => 0x7dd3fc,
        TvTone::Warn => 0xfbbf24,
        TvTone::Go => 0x34d399,
    }
}

/// Who is pointing or grabbing: a VR hand, or the mouse in a flatscreen view.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PointerSourceId {
    Left,
    Right,
    Flat,
}

impl From<Hand> for PointerSourceId {
    fn from(hand: Hand) -> Self {
        match hand {
            Hand::Left => Self::Left,
            Hand::Right => Self::Right,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeskEvent {
    pub cart: ConsoleCart,
    pub state: CartState,
    pub hand: Option<Hand>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PressOutcome {
    pub consumed: bool,
    pub event: Option<DeskEvent>,
}

#[derive(Clone, Copy, Debug, Default)]
struct HandPose {
    pos: Vec3,
    quat: Quat,
    tracked: bool,
}

#[derive(Clone, Copy, Debug)]
struct Holder {
    local: bool,
    hand: Hand,
}

#[derive(Clone, Debug)]
struct Cart {
    key: String,
    owner: u8,
    app_id: u32,
    name: String,
    shared: bool,
    slot: usize,
    state: CartState,
    holder: Option<Holder>,
    pos: Vec3,
    quat: Quat,
    hover: f32,
    placed: bool,
}

#[derive(Clone, Copy, Debug)]
struct PagerState {
    side: i8,
    delta: i8,
    pos: Vec3,
    rot: Quat,
    visible: bool,
    hover: f32,
}

#[derive(Clone, Debug)]
struct Aim {
    cart_key: Option<String>,
    console: bool,
    pager_index: Option<usize>,
}

// --- Render-ready snapshot structs for batched/instanced Vulkan rendering ---

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BoxInstance {
    pub center: Vec3,
    pub size: Vec3,
    pub rot: Quat,
    pub color_rgb: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CartridgeInstance {
    pub key: String,
    pub owner: u8,
    pub app_id: u32,
    pub name: String,
    pub shared: bool,
    pub slot: usize,
    pub state: CartState,
    pub showing: bool,
    pub pos: Vec3,
    pub rot: Quat,
    pub scale: f32,
    pub body_color_rgb: u32,
    pub emissive_color_rgb: u32,
    pub edge_color_rgb: u32,
    pub hover: f32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RackStep {
    pub side: i8,
    pub tier: usize,
    pub pos: Vec3,
    pub size: Vec3,
    pub visible: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PagerQuad {
    pub side: i8,
    pub delta: i8,
    pub pos: Vec3,
    pub rot: Quat,
    pub size: f32,
    pub scale: f32,
    pub hover: f32,
    pub visible: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PlateQuad {
    pub side: i8,
    pub pos: Vec3,
    pub rot: Quat,
    pub width: f32,
    pub height: f32,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TvQuad {
    pub pos: Vec3,
    pub rot: Quat,
    pub width: f32,
    pub height: f32,
    pub state: TvState,
    pub accent_color_rgb: u32,
    pub led_color_rgb: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DeskSnapshot {
    pub desk_top: BoxInstance,
    pub legs: Vec<BoxInstance>,
    pub console_body: BoxInstance,
    pub console_slot: BoxInstance,
    pub console_led: BoxInstance,
    pub tv_stand: BoxInstance,
    pub tv_bezel: BoxInstance,
    pub tv: TvQuad,
    pub rack_steps: Vec<RackStep>,
    pub pagers: Vec<PagerQuad>,
    pub plates: Vec<PlateQuad>,
    pub cartridges: Vec<CartridgeInstance>,
}

fn ray_sphere(origin: Vec3, dir: Vec3, center: Vec3, radius: f32) -> Option<f32> {
    let dir_len_sq = dir.length_squared();
    if dir_len_sq <= 0.0 || !dir_len_sq.is_finite() {
        return None;
    }
    let dir_n = if (dir_len_sq - 1.0).abs() < 1e-5 {
        dir
    } else {
        dir / dir_len_sq.sqrt()
    };
    let oc = center - origin;
    let along = oc.dot(dir_n);
    if along <= 0.0 {
        return None;
    }
    let miss_sq = oc.length_squared() - along * along;
    let r_sq = radius * radius;
    if miss_sq > r_sq {
        return None;
    }
    Some(along - (r_sq - miss_sq).max(0.0).sqrt())
}

/// Renderer-agnostic 3D Game Desk holding cartridges, stepped racks, console, TV, pagers, and
/// name plates. Matches `web/src/games/gameDesk.ts` coordinates and interaction semantics.
pub struct GameDesk {
    carts: BTreeMap<String, Cart>,
    aims: BTreeMap<PointerSourceId, Aim>,
    local_hands: [HandPose; 2],
    remote_hands: [HandPose; 2],
    local_head: Vec3,
    remote_head: Vec3,
    local_peer_id: u8,
    remote_peer_id: u8,
    local_games: Option<Vec<GameEntry>>,
    remote_games: Option<Vec<GameEntry>>,
    pages: [usize; 2],
    names: [String; 2],
    plate_texts: [String; 2],
    pagers: [PagerState; 4],
    tv: TvState,
    tv_key: String,
    tv_dirty: bool,
}

impl Default for GameDesk {
    fn default() -> Self {
        Self::new()
    }
}

impl GameDesk {
    pub fn new() -> Self {
        let flat_rot = Quat::from_rotation_x(-FRAC_PI_2);
        let z_front = RACK_FRONT_Z + RACK_TIER_DEPTH / 2.0 + 0.03;
        let pagers = [
            PagerState {
                side: -1,
                delta: -1,
                pos: Vec3::new(-RACK_CENTER_X - PAGER_OFFSET_X, DESK_TOP_Y + 0.003, z_front),
                rot: flat_rot,
                visible: false,
                hover: 0.0,
            },
            PagerState {
                side: -1,
                delta: 1,
                pos: Vec3::new(-RACK_CENTER_X + PAGER_OFFSET_X, DESK_TOP_Y + 0.003, z_front),
                rot: flat_rot,
                visible: false,
                hover: 0.0,
            },
            PagerState {
                side: 1,
                delta: -1,
                pos: Vec3::new(RACK_CENTER_X - PAGER_OFFSET_X, DESK_TOP_Y + 0.003, z_front),
                rot: flat_rot,
                visible: false,
                hover: 0.0,
            },
            PagerState {
                side: 1,
                delta: 1,
                pos: Vec3::new(RACK_CENTER_X + PAGER_OFFSET_X, DESK_TOP_Y + 0.003, z_front),
                rot: flat_rot,
                visible: false,
                hover: 0.0,
            },
        ];
        Self {
            carts: BTreeMap::new(),
            aims: BTreeMap::new(),
            local_hands: [HandPose::default(); 2],
            remote_hands: [HandPose::default(); 2],
            local_head: Vec3::new(0.0, 1.5, 2.0),
            remote_head: Vec3::new(0.0, 1.5, 2.0),
            local_peer_id: 0,
            remote_peer_id: 1,
            local_games: None,
            remote_games: None,
            pages: [0, 0],
            names: [String::new(), String::new()],
            plate_texts: [String::new(), String::new()],
            pagers,
            tv: TvState::default(),
            tv_key: String::new(),
            tv_dirty: true,
        }
    }

    fn hand_index(hand: Hand) -> usize {
        match hand {
            Hand::Left => 0,
            Hand::Right => 1,
        }
    }

    fn side_index(side: i8) -> usize {
        if side < 0 { 0 } else { 1 }
    }

    /// Seat 0 (lower peer_id, the host) sits on the left so both players see the same rack sides.
    fn side_of(&self, owner: u8) -> i8 {
        if owner == self.local_peer_id.min(self.remote_peer_id) {
            -1
        } else {
            1
        }
    }

    fn cart_count(&self, side: i8) -> usize {
        self.carts
            .values()
            .filter(|c| self.side_of(c.owner) == side)
            .count()
    }

    pub fn page_count(&self, side: i8) -> usize {
        let count = self.cart_count(side);
        if count == 0 {
            1
        } else {
            count.div_ceil(RACK_PAGE_SIZE)
        }
    }

    pub fn current_page(&self, side: i8) -> usize {
        self.pages[Self::side_index(side)]
    }

    fn off_page(&self, cart: &Cart) -> bool {
        cart.state == CartState::Shelf
            && (cart.slot / RACK_PAGE_SIZE) != self.current_page(self.side_of(cart.owner))
    }

    fn turn_page(&mut self, pager_index: usize) {
        let side = self.pagers[pager_index].side;
        let delta = self.pagers[pager_index].delta;
        let count = self.page_count(side) as isize;
        let cur = self.current_page(side) as isize;
        let next = ((cur + delta as isize) % count + count) % count;
        self.pages[Self::side_index(side)] = next as usize;
        self.refresh_pages();
    }

    fn refresh_pages(&mut self) {
        for side in [-1i8, 1i8] {
            let count = self.page_count(side);
            let idx = Self::side_index(side);
            if self.pages[idx] >= count {
                self.pages[idx] = count - 1;
            }
            for pager in &mut self.pagers {
                if pager.side == side {
                    pager.visible = count > 1;
                }
            }
        }
        self.refresh_plates();
    }

    pub fn set_names(&mut self, local_name: &str, remote_name: &str) {
        self.names = [local_name.to_string(), remote_name.to_string()];
        self.refresh_plates();
    }

    fn refresh_plates(&mut self) {
        let local_label = format!("{}'s games", self.names[0]);
        let remote_label = format!("{}'s games", self.names[1]);
        let (by_side, have_games) = if self.local_peer_id <= self.remote_peer_id {
            (
                [local_label, remote_label],
                [self.local_games.is_some(), self.remote_games.is_some()],
            )
        } else {
            (
                [remote_label, local_label],
                [self.remote_games.is_some(), self.local_games.is_some()],
            )
        };
        for i in 0..2 {
            let side = if i == 0 { -1 } else { 1 };
            let pages = self.page_count(side);
            let suffix = if pages > 1 {
                format!("  {}/{pages}", self.current_page(side) + 1)
            } else {
                String::new()
            };
            self.plate_texts[i] = if have_games[i] {
                let truncated: String = by_side[i].chars().take(32).collect();
                format!("{truncated}{suffix}")
            } else {
                String::new()
            };
        }
    }

    /// Rebuilds both racks from the two libraries, preserving state and smoothed poses of
    /// cartridges that remain present. `None` means that player's library is not loaded yet.
    pub fn set_libraries(
        &mut self,
        local: Option<&[GameEntry]>,
        remote: Option<&[GameEntry]>,
        local_peer_id: u8,
        remote_peer_id: u8,
    ) {
        self.local_peer_id = local_peer_id;
        self.remote_peer_id = remote_peer_id;
        self.local_games = local.map(|g| g.to_vec());
        self.remote_games = remote.map(|g| g.to_vec());

        struct Spec {
            owner: u8,
            slot: usize,
            app_id: u32,
            name: String,
            shared: bool,
        }
        let mut wanted: BTreeMap<String, Spec> = BTreeMap::new();
        for (owner, own, other) in [(local_peer_id, local, remote), (remote_peer_id, remote, local)]
        {
            let Some(own_list) = own else {
                continue;
            };
            for (slot, entry) in layout_shelf(own_list, other).into_iter().enumerate() {
                wanted.insert(
                    cart_key(owner, entry.app_id),
                    Spec {
                        owner,
                        slot,
                        app_id: entry.app_id,
                        name: entry.name,
                        shared: entry.shared,
                    },
                );
            }
        }

        let removed: Vec<String> = self
            .carts
            .keys()
            .filter(|k| !wanted.contains_key(*k))
            .cloned()
            .collect();
        for key in removed {
            self.carts.remove(&key);
            for aim in self.aims.values_mut() {
                if aim.cart_key.as_deref() == Some(key.as_str()) {
                    aim.cart_key = None;
                }
            }
        }

        for (key, spec) in wanted {
            if let Some(cart) = self.carts.get_mut(&key) {
                cart.name = spec.name;
                cart.shared = spec.shared;
                cart.slot = spec.slot;
            } else {
                self.carts.insert(
                    key.clone(),
                    Cart {
                        key,
                        owner: spec.owner,
                        app_id: spec.app_id,
                        name: spec.name,
                        shared: spec.shared,
                        slot: spec.slot,
                        state: CartState::Shelf,
                        holder: None,
                        pos: Vec3::ZERO,
                        quat: Quat::IDENTITY,
                        hover: 0.0,
                        placed: false,
                    },
                );
            }
        }

        self.refresh_pages();
        self.tv_dirty = true;
    }

    pub fn displayed_local_games(&self) -> Vec<GameEntry> {
        self.carts
            .values()
            .filter(|c| c.owner == self.local_peer_id)
            .map(|c| GameEntry {
                app_id: c.app_id,
                name: c.name.clone(),
            })
            .collect()
    }

    fn slot_pose(&self, owner: u8, slot_idx: usize) -> (Vec3, Quat) {
        let side = self.side_of(owner) as f32;
        let slot = slot_idx % RACK_PAGE_SIZE;
        let col = (slot % RACK_COLUMNS) as f32;
        let tier = (slot / RACK_COLUMNS) as f32;
        let pos = Vec3::new(
            side * RACK_CENTER_X + (col - (RACK_COLUMNS as f32 - 1.0) / 2.0) * RACK_PITCH_X,
            DESK_TOP_Y + 0.02 + tier * RACK_TIER_RISE + CART_H * 0.46,
            RACK_FRONT_Z - tier * RACK_TIER_DEPTH,
        );
        let quat = Quat::from_rotation_x(RACK_TILT_RAD);
        (pos, quat)
    }

    fn target_pose(&self, cart: &Cart) -> Option<(Vec3, Quat)> {
        if cart.state == CartState::Console {
            return Some((CONSOLE_SLOT, Quat::IDENTITY));
        }
        if cart.state == CartState::Held {
            if let Some(holder) = cart.holder {
                let idx = Self::hand_index(holder.hand);
                let hand = if holder.local {
                    self.local_hands[idx]
                } else {
                    self.remote_hands[idx]
                };
                let head = if holder.local {
                    self.local_head
                } else {
                    self.remote_head
                };
                if hand.tracked {
                    let pos = hand.pos + hand.quat * Vec3::new(0.0, 0.03, -0.09);
                    let yaw = (head.x - pos.x).atan2(head.z - pos.z);
                    return Some((pos, Quat::from_rotation_y(yaw)));
                }
                if holder.local {
                    return None;
                }
                let (mut pos, quat) = self.slot_pose(cart.owner, cart.slot);
                pos.y += 0.14;
                return Some((pos, quat));
            }
        }
        Some(self.slot_pose(cart.owner, cart.slot))
    }

    fn held_by_key(&self, source: PointerSourceId) -> Option<&str> {
        let hand = match source {
            PointerSourceId::Left => Hand::Left,
            PointerSourceId::Right => Hand::Right,
            PointerSourceId::Flat => return None,
        };
        self.carts
            .values()
            .find(|c| {
                c.state == CartState::Held
                    && c.holder
                        .is_some_and(|h| h.local && h.hand == hand)
            })
            .map(|c| c.key.as_str())
    }

    fn near_cart_key(&self, hand: Hand) -> Option<String> {
        let pose = self.local_hands[Self::hand_index(hand)];
        if !pose.tracked {
            return None;
        }
        let mut best: Option<(f32, &str)> = None;
        for cart in self.carts.values() {
            if cart.state == CartState::Held || self.off_page(cart) {
                continue;
            }
            let d = cart.pos.distance(pose.pos);
            if d < NEAR_GRAB_RADIUS && best.is_none_or(|(bd, _)| d < bd) {
                best = Some((d, cart.key.as_str()));
            }
        }
        best.map(|(_, k)| k.to_string())
    }

    /// Records what `source` is pointing at and returns the ray hit distance, if any.
    /// Empty-handed that is a cartridge or a visible pager arrow; while holding one, the console.
    pub fn aim(&mut self, source: PointerSourceId, origin: Vec3, dir: Vec3) -> Option<f32> {
        let mut aim = Aim {
            cart_key: None,
            console: false,
            pager_index: None,
        };
        if self.held_by_key(source).is_some() {
            let d = ray_sphere(origin, dir, CONSOLE_SLOT, CONSOLE_AIM_RADIUS);
            aim.console = d.is_some();
            self.aims.insert(source, aim);
            return d;
        }
        let mut best: Option<f32> = None;
        for cart in self.carts.values() {
            if cart.state == CartState::Held || self.off_page(cart) {
                continue;
            }
            if let Some(d) = ray_sphere(origin, dir, cart.pos, CART_AIM_RADIUS) {
                if best.is_none_or(|b| d < b) {
                    best = Some(d);
                    aim.cart_key = Some(cart.key.clone());
                    aim.pager_index = None;
                }
            }
        }
        for (i, pager) in self.pagers.iter().enumerate() {
            if !pager.visible {
                continue;
            }
            if let Some(d) = ray_sphere(origin, dir, pager.pos, PAGER_AIM_RADIUS) {
                if best.is_none_or(|b| d < b) {
                    best = Some(d);
                    aim.cart_key = None;
                    aim.pager_index = Some(i);
                }
            }
        }
        self.aims.insert(source, aim);
        best
    }

    pub fn clear_aim(&mut self, source: PointerSourceId) {
        self.aims.remove(&source);
    }

    pub fn set_local_hand(&mut self, hand: Hand, pos: Option<Vec3>, quat: Option<Quat>) {
        let target = &mut self.local_hands[Self::hand_index(hand)];
        match (pos, quat) {
            (Some(p), Some(q)) => {
                target.tracked = true;
                target.pos = p;
                target.quat = q;
            }
            _ => {
                target.tracked = false;
            }
        }
    }

    pub fn set_remote_hand(&mut self, hand: Hand, pos: Option<Vec3>, quat: Option<Quat>) {
        let target = &mut self.remote_hands[Self::hand_index(hand)];
        match (pos, quat) {
            (Some(p), Some(q)) => {
                target.tracked = true;
                target.pos = p;
                target.quat = q;
            }
            _ => {
                target.tracked = false;
            }
        }
    }

    pub fn set_heads(&mut self, local_head: Vec3, remote_head: Vec3) {
        self.local_head = local_head;
        self.remote_head = remote_head;
    }

    fn set_cart_state(&mut self, key: &str, state: CartState, holder: Option<Holder>) {
        if state == CartState::Console {
            for (k, other) in &mut self.carts {
                if k != key && other.state == CartState::Console {
                    other.state = CartState::Shelf;
                    other.holder = None;
                }
            }
        }
        if let Some(cart) = self.carts.get_mut(key) {
            cart.state = state;
            cart.holder = if state == CartState::Held {
                holder
            } else {
                None
            };
        }
    }

    fn place(&mut self, key: &str, state: CartState, hand: Option<Hand>) -> Option<DeskEvent> {
        let holder = hand.map(|h| Holder {
            local: true,
            hand: h,
        });
        self.set_cart_state(key, state, holder);
        let cart = self.carts.get(key)?;
        Some(DeskEvent {
            cart: ConsoleCart {
                owner: cart.owner,
                app_id: cart.app_id,
                name: cart.name.clone(),
            },
            state,
            hand,
        })
    }

    /// Trigger, grip, pinch, or mouse click went down. `consumed` is true when the desk handled
    /// it; `event` is populated when a cartridge moved (so the caller notifies the peer).
    pub fn press(&mut self, source: PointerSourceId) -> PressOutcome {
        if let Some(pager_index) = self.aims.get(&source).and_then(|a| a.pager_index) {
            self.turn_page(pager_index);
            return PressOutcome {
                consumed: true,
                event: None,
            };
        }
        if source == PointerSourceId::Flat {
            let Some(key) = self
                .aims
                .get(&PointerSourceId::Flat)
                .and_then(|a| a.cart_key.clone())
            else {
                return PressOutcome {
                    consumed: false,
                    event: None,
                };
            };
            let next_state = match self.carts.get(&key).map(|c| c.state) {
                Some(CartState::Console) => CartState::Shelf,
                Some(_) => CartState::Console,
                None => {
                    return PressOutcome {
                        consumed: false,
                        event: None,
                    };
                }
            };
            let event = self.place(&key, next_state, None);
            return PressOutcome {
                consumed: true,
                event,
            };
        }
        let hand = match source {
            PointerSourceId::Left => Hand::Left,
            PointerSourceId::Right => Hand::Right,
            PointerSourceId::Flat => unreachable!(),
        };
        if self.held_by_key(source).is_some() {
            return PressOutcome {
                consumed: true,
                event: None,
            };
        }
        let key = self
            .near_cart_key(hand)
            .or_else(|| self.aims.get(&source).and_then(|a| a.cart_key.clone()));
        let Some(key) = key else {
            return PressOutcome {
                consumed: false,
                event: None,
            };
        };
        if self
            .carts
            .get(&key)
            .is_none_or(|c| c.state == CartState::Held)
        {
            return PressOutcome {
                consumed: false,
                event: None,
            };
        }
        let event = self.place(&key, CartState::Held, Some(hand));
        PressOutcome {
            consumed: true,
            event,
        }
    }

    /// Button let go: drops a held cartridge onto the console if aimed at or within
    /// `CONSOLE_DROP_RADIUS`, otherwise returns it to the shelf.
    pub fn release(&mut self, source: PointerSourceId) -> Option<DeskEvent> {
        let key = self.held_by_key(source)?.to_string();
        let cart_pos = self.carts.get(&key)?.pos;
        let on_console = self.aims.get(&source).is_some_and(|a| a.console)
            || cart_pos.distance(CONSOLE_SLOT) < CONSOLE_DROP_RADIUS;
        self.place(
            &key,
            if on_console {
                CartState::Console
            } else {
                CartState::Shelf
            },
            None,
        )
    }

    /// Returns any cartridges the local player is holding back to their racks.
    pub fn release_all(&mut self) -> Vec<DeskEvent> {
        let mut events = Vec::new();
        for hand in [Hand::Left, Hand::Right] {
            if let Some(key) = self.held_by_key(hand.into()).map(ToOwned::to_owned) {
                if let Some(ev) = self.place(&key, CartState::Shelf, None) {
                    events.push(ev);
                }
            }
        }
        events
    }

    /// Applies a cartridge update from the peer. Returns `Some(cart)` when applied, or `None`
    /// when ignored (unknown cartridge, or we are holding it and win the `local_peer_id <
    /// remote_peer_id` tie-break).
    pub fn apply_remote(
        &mut self,
        owner: u8,
        app_id: u32,
        state: CartState,
        hand: Option<Hand>,
    ) -> Option<ConsoleCart> {
        let key = cart_key(owner, app_id);
        let cart = self.carts.get(&key)?;
        if cart.state == CartState::Held && cart.holder.is_some_and(|h| h.local)
            && (state != CartState::Held || self.local_peer_id < self.remote_peer_id)
        {
            return None;
        }
        let holder = if state == CartState::Held {
            Some(Holder {
                local: false,
                hand: hand.unwrap_or(Hand::Right),
            })
        } else {
            None
        };
        self.set_cart_state(&key, state, holder);
        let cart = self.carts.get(&key)?;
        Some(ConsoleCart {
            owner,
            app_id,
            name: cart.name.clone(),
        })
    }

    /// Returns any cartridges the remote peer was holding back to their racks.
    pub fn drop_remote_holds(&mut self) {
        let keys: Vec<String> = self
            .carts
            .iter()
            .filter(|(_, c)| c.state == CartState::Held && c.holder.is_some_and(|h| !h.local))
            .map(|(k, _)| k.clone())
            .collect();
        for key in keys {
            self.set_cart_state(&key, CartState::Shelf, None);
        }
    }

    pub fn set_tv(&mut self, state: TvState) {
        let key = format!(
            "{:?}|{:?}|{}|{}",
            state.app_id, state.tone, state.headline, state.detail
        );
        if key == self.tv_key {
            return;
        }
        self.tv_key = key;
        self.tv = state;
        self.tv_dirty = true;
    }

    pub fn tv_state(&self) -> &TvState {
        &self.tv
    }

    /// Returns whether the TV state changed since the last call and clears the dirty flag.
    pub fn take_tv_dirty(&mut self) -> bool {
        let dirty = self.tv_dirty;
        self.tv_dirty = false;
        dirty
    }

    pub fn console_cart(&self) -> Option<ConsoleCart> {
        self.carts
            .values()
            .find(|c| c.state == CartState::Console)
            .map(|c| ConsoleCart {
                owner: c.owner,
                app_id: c.app_id,
                name: c.name.clone(),
            })
    }

    pub fn has_cart(&self, owner: u8, app_id: u32) -> bool {
        self.carts.contains_key(&cart_key(owner, app_id))
    }

    /// The cartridge the local player is holding or pointing at (holding wins).
    pub fn focus(&self) -> Option<CartFocus> {
        for cart in self.carts.values() {
            if cart.state == CartState::Held && cart.holder.is_some_and(|h| h.local) {
                return Some(CartFocus {
                    app_id: cart.app_id,
                    name: cart.name.clone(),
                    owner: cart.owner,
                    held: true,
                });
            }
        }
        let mut aimed_key: Option<String> = None;
        for aim in self.aims.values() {
            if aimed_key.is_none() {
                aimed_key = aim.cart_key.clone();
            }
        }
        if aimed_key.is_none() {
            for hand in [Hand::Left, Hand::Right] {
                if aimed_key.is_none() {
                    aimed_key = self.near_cart_key(hand);
                }
            }
        }
        let cart = self.carts.get(&aimed_key?)?;
        Some(CartFocus {
            app_id: cart.app_id,
            name: cart.name.clone(),
            owner: cart.owner,
            held: false,
        })
    }

    /// Advances cartridge and pager pose/hover smoothing by `dt_sec`.
    pub fn update(&mut self, dt_sec: f32) {
        let dt = dt_sec.max(0.0);
        let k_hover = 1.0 - (-18.0 * dt).exp();
        let k_held = 1.0 - (-30.0 * dt).exp();
        let k_rest = 1.0 - (-12.0 * dt).exp();

        let mut highlighted_carts: Vec<String> = self
            .aims
            .values()
            .filter_map(|a| a.cart_key.clone())
            .collect();
        for hand in [Hand::Left, Hand::Right] {
            if self.held_by_key(hand.into()).is_some() {
                continue;
            }
            if let Some(near) = self.near_cart_key(hand) {
                highlighted_carts.push(near);
            }
        }

        let aimed_pagers: Vec<usize> = self
            .aims
            .values()
            .filter_map(|a| a.pager_index)
            .collect();
        for (i, pager) in self.pagers.iter_mut().enumerate() {
            let want = if aimed_pagers.contains(&i) { 1.0 } else { 0.0 };
            pager.hover += (want - pager.hover) * k_hover;
        }

        // Compute target poses before mutably updating `self.carts`.
        let targets: Vec<(String, Option<(Vec3, Quat)>)> = self
            .carts
            .iter()
            .map(|(k, c)| (k.clone(), self.target_pose(c)))
            .collect();
        for (key, maybe_target) in targets {
            let is_highlighted = highlighted_carts.iter().any(|h| h == &key);
            if let Some(cart) = self.carts.get_mut(&key) {
                if let Some((pos, quat)) = maybe_target {
                    if !cart.placed {
                        cart.pos = pos;
                        cart.quat = quat;
                        cart.placed = true;
                    } else {
                        let k = if cart.state == CartState::Held {
                            k_held
                        } else {
                            k_rest
                        };
                        cart.pos = cart.pos.lerp(pos, k);
                        cart.quat = cart.quat.slerp(quat, k);
                    }
                }
                let want = if is_highlighted && cart.state != CartState::Held {
                    1.0
                } else {
                    0.0
                };
                cart.hover += (want - cart.hover) * k_hover;
            }
        }
    }

    /// Produces a complete, renderer-ready snapshot for batched/instanced Vulkan drawing.
    pub fn snapshot(&self) -> DeskSnapshot {
        let leg_h = DESK_TOP_Y - 0.04;
        let mut legs = Vec::with_capacity(4);
        for sx in [-1.0f32, 1.0] {
            for sz in [-1.0f32, 1.0] {
                legs.push(BoxInstance {
                    center: Vec3::new(
                        sx * (DESK_WIDTH / 2.0 - 0.06),
                        leg_h / 2.0,
                        DESK_CENTER_Z + sz * (DESK_DEPTH / 2.0 - 0.06),
                    ),
                    size: Vec3::new(0.05, leg_h, 0.05),
                    rot: Quat::IDENTITY,
                    color_rgb: COLOR_DARK,
                });
            }
        }

        let mut rack_steps = Vec::with_capacity(2 * RACK_TIERS);
        for side in [-1i8, 1i8] {
            let rows = self
                .cart_count(side)
                .min(RACK_PAGE_SIZE)
                .div_ceil(RACK_COLUMNS);
            for tier in 0..RACK_TIERS {
                let h = 0.02 + tier as f32 * RACK_TIER_RISE;
                rack_steps.push(RackStep {
                    side,
                    tier,
                    pos: Vec3::new(
                        side as f32 * RACK_CENTER_X,
                        DESK_TOP_Y + h / 2.0,
                        RACK_FRONT_Z - tier as f32 * RACK_TIER_DEPTH,
                    ),
                    size: Vec3::new(
                        RACK_COLUMNS as f32 * RACK_PITCH_X + 0.04,
                        h,
                        RACK_TIER_DEPTH,
                    ),
                    visible: tier < rows,
                });
            }
        }

        let pagers = self
            .pagers
            .iter()
            .map(|p| PagerQuad {
                side: p.side,
                delta: p.delta,
                pos: p.pos,
                rot: p.rot,
                size: PAGER_SIZE,
                scale: 1.0 + 0.22 * p.hover,
                hover: p.hover,
                visible: p.visible,
            })
            .collect();

        let flat_rot = Quat::from_rotation_x(-FRAC_PI_2);
        let z_front = RACK_FRONT_Z + RACK_TIER_DEPTH / 2.0 + 0.03;
        let plates = vec![
            PlateQuad {
                side: -1,
                pos: Vec3::new(-RACK_CENTER_X, DESK_TOP_Y + 0.002, z_front),
                rot: flat_rot,
                width: PLATE_WIDTH,
                height: PLATE_HEIGHT,
                text: self.plate_texts[0].clone(),
            },
            PlateQuad {
                side: 1,
                pos: Vec3::new(RACK_CENTER_X, DESK_TOP_Y + 0.002, z_front),
                rot: flat_rot,
                width: PLATE_WIDTH,
                height: PLATE_HEIGHT,
                text: self.plate_texts[1].clone(),
            },
        ];

        let tv_rot = Quat::from_rotation_x(TV_TILT_RAD);
        let accent_color_rgb = tone_color_rgb(self.tv.tone);
        let led_color_rgb = if self.tv.tone == TvTone::Idle {
            COLOR_LED_IDLE
        } else {
            accent_color_rgb
        };

        let cartridges = self
            .carts
            .values()
            .map(|c| {
                let is_local = c.owner == self.local_peer_id;
                let body_color_rgb = if c.shared {
                    COLOR_SHARED
                } else if is_local {
                    COLOR_LOCAL
                } else {
                    COLOR_REMOTE
                };
                let emissive_color_rgb = if c.shared { COLOR_SHARED_EMISSIVE } else { 0 };
                let edge_color_rgb = if c.shared {
                    COLOR_SHARED
                } else if is_local {
                    COLOR_EDGE_LOCAL
                } else {
                    COLOR_EDGE_REMOTE
                };
                CartridgeInstance {
                    key: c.key.clone(),
                    owner: c.owner,
                    app_id: c.app_id,
                    name: c.name.clone(),
                    shared: c.shared,
                    slot: c.slot,
                    state: c.state,
                    showing: !self.off_page(c),
                    pos: c.pos,
                    rot: c.quat,
                    scale: 1.0 + 0.22 * c.hover,
                    body_color_rgb,
                    emissive_color_rgb,
                    edge_color_rgb,
                    hover: c.hover,
                }
            })
            .collect();

        DeskSnapshot {
            desk_top: BoxInstance {
                center: Vec3::new(0.0, DESK_TOP_Y - 0.02, DESK_CENTER_Z),
                size: Vec3::new(DESK_WIDTH, 0.04, DESK_DEPTH),
                rot: Quat::IDENTITY,
                color_rgb: COLOR_DESK_WOOD,
            },
            legs,
            console_body: BoxInstance {
                center: CONSOLE_POS,
                size: Vec3::new(0.3, 0.07, 0.22),
                rot: Quat::IDENTITY,
                color_rgb: COLOR_CONSOLE_SHELL,
            },
            console_slot: BoxInstance {
                center: Vec3::new(CONSOLE_POS.x, DESK_TOP_Y + 0.07, CONSOLE_POS.z),
                size: Vec3::new(CART_W + 0.02, 0.012, CART_D + 0.016),
                rot: Quat::IDENTITY,
                color_rgb: COLOR_DARK,
            },
            console_led: BoxInstance {
                center: Vec3::new(CONSOLE_POS.x - 0.1, CONSOLE_POS.y, CONSOLE_POS.z + 0.111),
                size: Vec3::new(0.05, 0.008, 0.004),
                rot: Quat::IDENTITY,
                color_rgb: led_color_rgb,
            },
            tv_stand: BoxInstance {
                center: Vec3::new(0.0, DESK_TOP_Y + 0.015, 0.97),
                size: Vec3::new(0.16, 0.03, 0.1),
                rot: Quat::IDENTITY,
                color_rgb: COLOR_DARK,
            },
            tv_bezel: BoxInstance {
                center: TV_POS + tv_rot * Vec3::new(0.0, 0.0, -0.016),
                size: Vec3::new(TV_W + 0.03, TV_H + 0.03, 0.03),
                rot: tv_rot,
                color_rgb: COLOR_DARK,
            },
            tv: TvQuad {
                pos: TV_POS,
                rot: tv_rot,
                width: TV_W,
                height: TV_H,
                state: self.tv.clone(),
                accent_color_rgb,
                led_color_rgb,
            },
            rack_steps,
            pagers,
            plates,
            cartridges,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn g(app_id: u32, name: &str) -> GameEntry {
        GameEntry {
            app_id,
            name: name.to_string(),
        }
    }

    fn approx(a: Vec3, b: Vec3, eps: f32) -> bool {
        a.distance(b) <= eps
    }

    #[test]
    fn exact_desk_and_slot_coordinates() {
        let mut desk = GameDesk::new();
        desk.set_libraries(Some(&[g(620, "Portal 2")]), Some(&[g(546560, "Half-Life: Alyx")]), 0, 1);
        desk.set_names("Host", "Guest");
        desk.update(0.016);

        let snap = desk.snapshot();
        assert!(approx(snap.desk_top.center, Vec3::new(0.0, 0.90, 1.2), 1e-5));
        assert!(approx(snap.desk_top.size, Vec3::new(2.3, 0.04, 0.72), 1e-5));
        assert_eq!(snap.legs.len(), 4);
        assert!(approx(snap.console_body.center, Vec3::new(0.0, 0.955, 1.32), 1e-5));
        assert!(approx(snap.tv.pos, Vec3::new(0.0, 1.085, 0.98), 1e-5));
        assert!(approx(snap.tv_bezel.rot * Vec3::Z, snap.tv.rot * Vec3::Z, 1e-5));
        assert_eq!(snap.rack_steps.len(), 8);
        assert_eq!(snap.pagers.len(), 4);
        assert_eq!(snap.plates.len(), 2);
        assert_eq!(snap.plates[0].text, "Host's games");
        assert_eq!(snap.plates[1].text, "Guest's games");

        let host_cart = snap.cartridges.iter().find(|c| c.owner == 0).unwrap();
        let guest_cart = snap.cartridges.iter().find(|c| c.owner == 1).unwrap();
        let expected_x_host = -RACK_CENTER_X - 4.0 * RACK_PITCH_X;
        let expected_y = DESK_TOP_Y + 0.02 + CART_H * 0.46;
        assert!(approx(
            host_cart.pos,
            Vec3::new(expected_x_host, expected_y, RACK_FRONT_Z),
            1e-5
        ));
        assert!(approx(
            guest_cart.pos,
            Vec3::new(RACK_CENTER_X - 4.0 * RACK_PITCH_X, expected_y, RACK_FRONT_Z),
            1e-5
        ));
        assert_eq!(host_cart.body_color_rgb, COLOR_LOCAL);
        assert_eq!(guest_cart.body_color_rgb, COLOR_REMOTE);
    }

    #[test]
    fn shared_cart_is_colored_green_and_sorted_first() {
        let mut desk = GameDesk::new();
        desk.set_libraries(
            Some(&[g(620, "Portal 2"), g(546560, "Half-Life: Alyx")]),
            Some(&[g(546560, "Half-Life: Alyx")]),
            0,
            1,
        );
        desk.update(0.016);
        let snap = desk.snapshot();
        let alyx = snap.cartridges.iter().find(|c| c.owner == 0 && c.app_id == 546560).unwrap();
        let portal = snap.cartridges.iter().find(|c| c.owner == 0 && c.app_id == 620).unwrap();
        assert!(alyx.shared);
        assert_eq!(alyx.slot, 0);
        assert_eq!(alyx.body_color_rgb, COLOR_SHARED);
        assert_eq!(alyx.emissive_color_rgb, COLOR_SHARED_EMISSIVE);
        assert!(!portal.shared);
        assert_eq!(portal.slot, 1);
    }

    #[test]
    fn hand_grab_console_drop_and_flat_toggle() {
        let mut desk = GameDesk::new();
        desk.set_libraries(Some(&[g(620, "Portal 2"), g(620980, "Beat Saber")]), None, 0, 1);
        desk.update(0.016);

        let snap = desk.snapshot();
        let beat_pos = snap.cartridges.iter().find(|c| c.app_id == 620980).unwrap().pos;
        let portal_pos = snap.cartridges.iter().find(|c| c.app_id == 620).unwrap().pos;

        // Near-grab Beat Saber with right hand.
        desk.set_local_hand(Hand::Right, Some(beat_pos + Vec3::new(0.0, 0.05, 0.0)), Some(Quat::IDENTITY));
        let focus = desk.focus().unwrap();
        assert_eq!(focus.app_id, 620980);
        assert!(!focus.held);

        let press = desk.press(PointerSourceId::Right);
        assert!(press.consumed);
        assert_eq!(press.event.as_ref().unwrap().state, CartState::Held);
        assert_eq!(press.event.as_ref().unwrap().hand, Some(Hand::Right));

        // While held, focus reports held=true and aiming targets the console.
        assert!(desk.focus().unwrap().held);
        let hit = desk.aim(
            PointerSourceId::Right,
            CONSOLE_SLOT + Vec3::new(0.0, 0.0, 1.0),
            Vec3::NEG_Z,
        );
        assert!(hit.is_some());
        let rel = desk.release(PointerSourceId::Right).unwrap();
        assert_eq!(rel.state, CartState::Console);
        assert_eq!(desk.console_cart().unwrap().app_id, 620980);

        // Flat mouse click on Portal 2 moves it into console and returns Beat Saber to shelf.
        let hit2 = desk.aim(
            PointerSourceId::Flat,
            portal_pos + Vec3::new(0.0, 0.0, 1.0),
            Vec3::NEG_Z,
        );
        assert!(hit2.is_some());
        let flat_press = desk.press(PointerSourceId::Flat);
        assert!(flat_press.consumed);
        assert_eq!(flat_press.event.unwrap().state, CartState::Console);
        assert_eq!(desk.console_cart().unwrap().app_id, 620);
        let snap2 = desk.snapshot();
        assert_eq!(
            snap2.cartridges.iter().find(|c| c.app_id == 620980).unwrap().state,
            CartState::Shelf
        );

        // Clicking console cart with flat mouse sends it back to shelf.
        desk.update(10.0);
        let c_pos = desk.snapshot().cartridges.iter().find(|c| c.app_id == 620).unwrap().pos;
        desk.aim(PointerSourceId::Flat, c_pos + Vec3::new(0.0, 0.0, 1.0), Vec3::NEG_Z);
        let back = desk.press(PointerSourceId::Flat);
        assert_eq!(back.event.unwrap().state, CartState::Shelf);
        assert!(desk.console_cart().is_none());
    }

    #[test]
    fn remote_tie_break_and_drop_remote_holds() {
        // Host (peer 0) vs guest (peer 1): host wins tie-break.
        let mut host = GameDesk::new();
        host.set_libraries(Some(&[g(620, "Portal 2"), g(620980, "Beat Saber")]), None, 0, 1);
        host.update(0.016);
        let portal_pos = host.snapshot().cartridges.iter().find(|c| c.app_id == 620).unwrap().pos;
        host.aim(PointerSourceId::Left, portal_pos + Vec3::new(0.0, 0.0, 1.0), Vec3::NEG_Z);
        assert_eq!(host.press(PointerSourceId::Left).event.unwrap().state, CartState::Held);
        assert!(host.apply_remote(0, 620, CartState::Held, Some(Hand::Right)).is_none());
        assert!(host.apply_remote(0, 620, CartState::Shelf, None).is_none());

        // Remote grabs a different cartridge, then disconnects.
        assert!(host.apply_remote(0, 620980, CartState::Held, Some(Hand::Left)).is_some());
        host.drop_remote_holds();
        let snap = host.snapshot();
        assert_eq!(snap.cartridges.iter().find(|c| c.app_id == 620).unwrap().state, CartState::Held);
        assert_eq!(snap.cartridges.iter().find(|c| c.app_id == 620980).unwrap().state, CartState::Shelf);

        // release_all returns host's held cart to shelf.
        let released = host.release_all();
        assert_eq!(released.len(), 1);
        assert_eq!(released[0].state, CartState::Shelf);

        // Guest (peer 1) loses tie-break to host (peer 0).
        let mut guest = GameDesk::new();
        guest.set_libraries(Some(&[g(620, "Portal 2")]), None, 1, 0);
        guest.update(0.016);
        let gpos = guest.snapshot().cartridges.iter().find(|c| c.app_id == 620).unwrap().pos;
        guest.aim(PointerSourceId::Left, gpos + Vec3::new(0.0, 0.0, 1.0), Vec3::NEG_Z);
        assert!(guest.press(PointerSourceId::Left).consumed);
        assert!(guest.apply_remote(1, 620, CartState::Held, Some(Hand::Right)).is_some());
        // Once remote holds it, remote releasing also succeeds.
        assert!(guest.apply_remote(1, 620, CartState::Shelf, None).is_some());
    }

    #[test]
    fn paging_wraps_hides_offpage_carts_and_updates_plate_text() {
        let games: Vec<GameEntry> = (1..=40).map(|i| g(i, &format!("Game {i:02}"))).collect();
        let mut desk = GameDesk::new();
        desk.set_libraries(Some(&games), None, 0, 1);
        desk.set_names("Alex", "Sam");
        desk.update(0.016);

        assert_eq!(desk.page_count(-1), 2);
        assert_eq!(desk.current_page(-1), 0);
        let snap = desk.snapshot();
        assert!(snap.pagers.iter().filter(|p| p.side == -1).all(|p| p.visible));
        assert!(snap.pagers.iter().filter(|p| p.side == 1).all(|p| !p.visible));
        assert_eq!(snap.plates[0].text, "Alex's games  1/2");
        assert_eq!(snap.cartridges.iter().filter(|c| c.showing).count(), 36);
        assert_eq!(snap.cartridges.iter().filter(|c| !c.showing).count(), 4);

        // Aim at forward pager (side -1, delta +1) and press to advance to page 2.
        let fwd = snap.pagers.iter().find(|p| p.side == -1 && p.delta == 1).unwrap().pos;
        assert!(desk.aim(PointerSourceId::Flat, fwd + Vec3::new(0.0, 1.0, 0.0), Vec3::NEG_Y).is_some());
        let out = desk.press(PointerSourceId::Flat);
        assert!(out.consumed);
        assert!(out.event.is_none());
        assert_eq!(desk.current_page(-1), 1);

        let snap2 = desk.snapshot();
        assert_eq!(snap2.plates[0].text, "Alex's games  2/2");
        assert_eq!(snap2.cartridges.iter().filter(|c| c.showing).count(), 4);

        // Press forward again -> wraps back to page 0.
        desk.press(PointerSourceId::Flat);
        assert_eq!(desk.current_page(-1), 0);

        // Press back pager (side -1, delta -1) -> wraps to page 1.
        let back = snap.pagers.iter().find(|p| p.side == -1 && p.delta == -1).unwrap().pos;
        desk.aim(PointerSourceId::Flat, back + Vec3::new(0.0, 1.0, 0.0), Vec3::NEG_Y);
        desk.press(PointerSourceId::Flat);
        assert_eq!(desk.current_page(-1), 1);
    }

    #[test]
    fn tv_dirty_tracking_and_led_color() {
        let mut desk = GameDesk::new();
        assert!(desk.take_tv_dirty());
        assert!(!desk.take_tv_dirty());

        let state = TvState {
            app_id: Some(620),
            headline: "Portal 2".to_string(),
            detail: "Launching…".to_string(),
            tone: TvTone::Go,
        };
        desk.set_tv(state.clone());
        assert!(desk.take_tv_dirty());
        assert_eq!(desk.snapshot().console_led.color_rgb, tone_color_rgb(TvTone::Go));
        // Setting identical state keeps dirty false.
        desk.set_tv(state);
        assert!(!desk.take_tv_dirty());
    }
}
