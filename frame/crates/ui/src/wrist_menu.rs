//! Exact Rust port of `web/src/xr/wristMenu.ts`.
//!
//! Turning the back of either hand towards the face opens the `960x1056` lobby wrist menu
//! floating above that hand (`PANEL_RISE = 0.235 m`). The other hand aims a ray and presses
//! trigger or pinches.

use std::collections::HashMap;

use anyhow::Result;
use glam::{Mat3, Quat, Vec3};
use serde::{Deserialize, Serialize};
use vr_lobby_avatar::{HandPose, Handedness};

use crate::canvas::{
    Canvas, ContentHash, DirtyTracker, FontWeight, Rect, RenderedSurface, TextAlign, TextBaseline,
    UiColor,
};

pub const PANEL_W: f32 = 0.30;
pub const PANEL_H: f32 = 0.33;
pub const CANVAS_W: u32 = 960;
pub const CANVAS_H: u32 = 1056;

const COLUMNS: usize = 4;
const ROWS: usize = 2;
/// Top of the background pictures; the controls and section title sit above.
const TILES_TOP_PX: f32 = 496.0;
const CONTROL_TOP_PX: f32 = 24.0;
const CONTROL_H_PX: f32 = 168.0;
const HELPER_H_PX: f32 = 96.0;
const TALK_H_PX: f32 = 96.0;
const TABLE_W_PX: f32 = 330.0;
const MARGIN_PX: f32 = 24.0;
const GAP_PX: f32 = 16.0;
const TILE_W: f32 = (CANVAS_W as f32 - 2.0 * MARGIN_PX - (COLUMNS as f32 - 1.0) * GAP_PX) / COLUMNS as f32;
const TILE_H: f32 = (CANVAS_H as f32 - TILES_TOP_PX - MARGIN_PX - (ROWS as f32 - 1.0) * GAP_PX) / ROWS as f32;
const LABEL_PX: f32 = 74.0;

/// Cosine between "out of the back of the hand" and "towards the face" at which the menu opens/closes.
pub const OPEN_FACING: f32 = 0.8;
pub const CLOSE_FACING: f32 = 0.65;
/// Maximum upward cosine allowed for the back of the hand (avoids lap/table false opens).
pub const OPEN_MAX_UP: f32 = 0.9;
pub const CLOSE_MAX_UP: f32 = 0.97;
/// Distance (metres) the panel floats above the hand.
pub const PANEL_RISE: f32 = 0.235;
pub const OPEN_DWELL_SEC: f32 = 0.18;
pub const FOLLOW_RATE: f32 = 14.0;

pub const TABLE_RECT: Rect = Rect::new(MARGIN_PX, CONTROL_TOP_PX, TABLE_W_PX, CONTROL_H_PX);
pub const LOAD_RECT: Rect = Rect::new(
    MARGIN_PX + TABLE_W_PX + GAP_PX,
    CONTROL_TOP_PX,
    CANVAS_W as f32 - 2.0 * MARGIN_PX - TABLE_W_PX - GAP_PX,
    CONTROL_H_PX,
);
pub const HELPER_RECT: Rect = Rect::new(
    MARGIN_PX,
    CONTROL_TOP_PX + CONTROL_H_PX + GAP_PX,
    CANVAS_W as f32 - 2.0 * MARGIN_PX,
    HELPER_H_PX,
);
pub const TALK_RECT: Rect = Rect::new(
    MARGIN_PX,
    HELPER_RECT.y + HELPER_H_PX + GAP_PX,
    CANVAS_W as f32 - 2.0 * MARGIN_PX,
    TALK_H_PX,
);

/// Optional Lobby Drawer launcher button occupying the right side of the section-title strip.
/// Only hit-tested/drawn when `MenuState::show_drawer_button` is enabled, keeping `target_at`
/// pixel-exact with `web/src/xr/wristMenu.ts`.
pub const DRAWER_RECT: Rect = Rect::new(CANVAS_W as f32 - MARGIN_PX - 320.0, 428.0, 320.0, 56.0);

/// Backdrop metadata and 3-stop sRGB swatches matching `web/src/scene/backdrops.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BackdropSwatch {
    pub id: &'static str,
    pub name: &'static str,
    pub swatch: [u32; 3],
}

pub const BACKDROP_SWATCHES: [BackdropSwatch; 8] = [
    BackdropSwatch {
        id: "void",
        name: "Night Void",
        swatch: [0x010308, 0x071722, 0x010205],
    },
    BackdropSwatch {
        id: "swirls",
        name: "Painted Night",
        swatch: [0x14296b, 0x3f74b8, 0xe8c45a],
    },
    BackdropSwatch {
        id: "synthwave",
        name: "Synthwave Sunset",
        swatch: [0x160a38, 0x8a1f7a, 0xff8a4c],
    },
    BackdropSwatch {
        id: "nebula",
        name: "Nebula",
        swatch: [0x0a0824, 0x7a2f8f, 0x2f7fa8],
    },
    BackdropSwatch {
        id: "ink-mountains",
        name: "Ink Mountains",
        swatch: [0x8fa3a8, 0xd9b99b, 0x33474f],
    },
    BackdropSwatch {
        id: "stained-glass",
        name: "Stained Glass",
        swatch: [0x1f5fae, 0xc23a4b, 0xe0a63a],
    },
    BackdropSwatch {
        id: "aurora",
        name: "Northern Lights",
        swatch: [0x0a1430, 0x2fbf86, 0x0b2430],
    },
    BackdropSwatch {
        id: "marble",
        name: "Liquid Marble",
        swatch: [0x0d3b45, 0x1f7a80, 0xd8a94a],
    },
];

/// Interactive control on the Wrist Menu.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MenuTarget {
    GameTable,
    LoadGames,
    UpdateHelper,
    TalkToAgent,
    /// Optional button to open the floating VR Lobby & Settings Drawer.
    LobbyDrawer,
    Background(String),
}

impl MenuTarget {
    pub fn as_wire_str(&self) -> String {
        match self {
            Self::GameTable => "game_table".to_string(),
            Self::LoadGames => "load_games".to_string(),
            Self::UpdateHelper => "update_helper".to_string(),
            Self::TalkToAgent => "talk_to_agent".to_string(),
            Self::LobbyDrawer => "lobby_drawer".to_string(),
            Self::Background(id) => format!("background:{id}"),
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "game_table" => Some(Self::GameTable),
            "load_games" => Some(Self::LoadGames),
            "update_helper" => Some(Self::UpdateHelper),
            "talk_to_agent" => Some(Self::TalkToAgent),
            "lobby_drawer" => Some(Self::LobbyDrawer),
            _ => s.strip_prefix("background:").map(|id| Self::Background(id.to_string())),
        }
    }
}

/// Dynamic text and toggles displayed on the Wrist Menu.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MenuState {
    pub game_table: bool,
    pub games_label: String,
    pub games_status: String,
    pub helper_label: String,
    pub helper_status: String,
    pub talk_label: String,
    pub talk_status: String,
    /// When `true`, renders and enables the `Lobby & Settings` button in the section header strip.
    #[serde(default)]
    pub show_drawer_button: bool,
}

impl Default for MenuState {
    fn default() -> Self {
        Self {
            game_table: true,
            games_label: "Load my games".to_string(),
            games_status: String::new(),
            helper_label: "Update helper".to_string(),
            helper_status: String::new(),
            talk_label: "Talk to agent".to_string(),
            talk_status: String::new(),
            show_drawer_button: false,
        }
    }
}

/// Caller-supplied baked thumbnail image (straight RGBA8, top-to-bottom).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThumbnailImage {
    pub width: u32,
    pub height: u32,
    pub rgba8: Vec<u8>,
}

/// Pose of a floating 2D panel whose front face is `+Z`, up is `+Y`, right is `+X`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PanelPose {
    pub position: Vec3,
    pub quaternion: Quat,
    pub width_m: f32,
    pub height_m: f32,
}

/// Pose of the glowing wrist indicator torus (its axis `+Z` aligns along the forearm).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WristBandPose {
    pub position: Vec3,
    pub quaternion: Quat,
}

/// Builds a right-handed quaternion orienting a panel at `panel_pos` so its front `+Z` axis faces `eye`.
/// Matches Three.js `Matrix4.lookAt(eye, panel_pos, up)`.
pub(crate) fn look_at_panel_quat(eye: Vec3, panel_pos: Vec3, up_hint: Vec3) -> Quat {
    let diff = eye - panel_pos;
    if diff.length_squared() < 1e-8 {
        return Quat::IDENTITY;
    }
    let z = diff.normalize();
    let mut x = up_hint.cross(z);
    if x.length_squared() < 1e-8 {
        let fallback = if z.x.abs() < 0.9 { Vec3::X } else { Vec3::Z };
        x = fallback.cross(z);
    }
    let x = x.normalize();
    let y = z.cross(x);
    Quat::from_mat3(&Mat3::from_cols(x, y, z)).normalize()
}

/// Intersects a ray with a `PanelPose` (+Z front face) and returns `(distance, u, v)`
/// where `u, v` lie in `0..=1` from the panel's top-left corner.
pub(crate) fn intersect_panel_ray(pose: &PanelPose, origin: Vec3, direction: Vec3) -> Option<(f32, f32, f32)> {
    let inv_q = pose.quaternion.inverse();
    let o = inv_q * (origin - pose.position);
    let d = inv_q * direction;
    if d.z > -1e-4 || o.z <= 0.0 {
        return None;
    }
    let dist = -o.z / d.z;
    let u = (o.x + d.x * dist) / pose.width_m + 0.5;
    let v = 0.5 - (o.y + d.y * dist) / pose.height_m;
    if (0.0..=1.0).contains(&u) && (0.0..=1.0).contains(&v) {
        Some((dist, u, v))
    } else {
        None
    }
}

/// Pixel rectangle of a background picture on the menu's canvas.
pub fn tile_rect(index: usize) -> Rect {
    let col = (index % COLUMNS) as f32;
    let row = (index / COLUMNS) as f32;
    Rect::new(
        MARGIN_PX + col * (TILE_W + GAP_PX),
        TILES_TOP_PX + row * (TILE_H + GAP_PX),
        TILE_W,
        TILE_H,
    )
}

fn core_targets() -> Vec<(MenuTarget, Rect)> {
    let mut targets = Vec::with_capacity(4 + BACKDROP_SWATCHES.len());
    targets.push((MenuTarget::GameTable, TABLE_RECT));
    targets.push((MenuTarget::LoadGames, LOAD_RECT));
    targets.push((MenuTarget::UpdateHelper, HELPER_RECT));
    targets.push((MenuTarget::TalkToAgent, TALK_RECT));
    for (i, b) in BACKDROP_SWATCHES.iter().enumerate() {
        targets.push((MenuTarget::Background(b.id.to_string()), tile_rect(i)));
    }
    targets
}

/// What is at `u`,`v` (`0..1` from top-left), matching `web/src/xr/wristMenu.ts` hit targets exactly.
pub fn target_at(u: f32, v: f32) -> Option<MenuTarget> {
    target_at_impl(u, v, false)
}

fn target_at_impl(u: f32, v: f32, include_drawer_button: bool) -> Option<MenuTarget> {
    let px = u * CANVAS_W as f32;
    let py = v * CANVAS_H as f32;
    for (target, rect) in core_targets() {
        if rect.contains(px, py) {
            return Some(target);
        }
    }
    if include_drawer_button && DRAWER_RECT.contains(px, py) {
        return Some(MenuTarget::LobbyDrawer);
    }
    None
}

/// Centre of a target in normalized `u`,`v` panel coordinates.
pub fn target_center(target: &MenuTarget) -> Option<(f32, f32)> {
    let rect = match target {
        MenuTarget::LobbyDrawer => DRAWER_RECT,
        other => core_targets().into_iter().find(|(t, _)| t == other)?.1,
    };
    let (cx, cy) = rect.center();
    Some((cx / CANVAS_W as f32, cy / CANVAS_H as f32))
}

/// Direction the back of the hand faces in the hand's own frame.
/// Tracked wrist joints have `+Y` out of the back of the hand; controller grips have `+X` out of
/// the left palm and into the right one.
pub fn back_of_hand(side: Handedness, has_joints: bool) -> Vec3 {
    if has_joints {
        Vec3::Y
    } else if side == Handedness::Left {
        Vec3::NEG_X
    } else {
        Vec3::X
    }
}

/// Forearm direction (hand towards elbow) in the hand's own frame.
pub fn forearm(has_joints: bool) -> Vec3 {
    if has_joints {
        Vec3::Z
    } else {
        Vec3::new(0.0, 0.82, 0.57)
    }
}

/// Whether the back of the hand is turned to the face, wherever the player is looking.
/// An open menu tolerates more tilt/angle to prevent edge flicker.
pub fn back_turned_to_face(
    side: Handedness,
    hand: &HandPose,
    head_pos: Vec3,
    menu_open: bool,
) -> bool {
    let wrist = Vec3::from_array(hand.wrist_pos);
    let to_head = (head_pos - wrist).normalize_or_zero();
    let q = Quat::from_array(hand.wrist_quat).normalize();
    let back = q * back_of_hand(side, hand.joints.is_some());
    let min_facing = if menu_open { CLOSE_FACING } else { OPEN_FACING };
    let max_up = if menu_open { CLOSE_MAX_UP } else { OPEN_MAX_UP };
    back.dot(to_head) > min_facing && back.y < max_up
}

/// Computes the glowing torus band pose around a tracked wrist or controller forearm.
pub fn compute_band_pose(hand: &HandPose) -> WristBandPose {
    let skeleton = hand.joints.is_some();
    let wrist_q = Quat::from_array(hand.wrist_quat).normalize();
    let dir = (wrist_q * forearm(skeleton).normalize()).normalize();
    let quat = Quat::from_rotation_arc(Vec3::Z, dir);
    let offset = if skeleton { 0.02 } else { 0.075 };
    WristBandPose {
        position: Vec3::from_array(hand.wrist_pos) + dir * offset,
        quaternion: quat,
    }
}

/// Computes the dirty-tracking hash for a Wrist Menu frame.
pub fn wrist_menu_hash(
    selected_id: &str,
    hovered: Option<&MenuTarget>,
    state: &MenuState,
    thumbnails: &HashMap<String, ThumbnailImage>,
) -> u64 {
    let mut h = ContentHash::new();
    h.write_str(selected_id);
    if let Some(t) = hovered {
        h.write_bool(true);
        h.write_str(&t.as_wire_str());
    } else {
        h.write_bool(false);
    }
    h.write_bool(state.game_table);
    h.write_str(&state.games_label);
    h.write_str(&state.games_status);
    h.write_str(&state.helper_label);
    h.write_str(&state.helper_status);
    h.write_str(&state.talk_label);
    h.write_str(&state.talk_status);
    h.write_bool(state.show_drawer_button);
    // Deterministic thumbnail signature across all 8 backdrops.
    for b in BACKDROP_SWATCHES {
        if let Some(img) = thumbnails.get(b.id) {
            h.write_bool(true);
            h.write_u32(img.width);
            h.write_u32(img.height);
            h.write_u64(img.rgba8.len() as u64);
        } else {
            h.write_bool(false);
        }
    }
    h.finish()
}

/// Renders the `960x1056` Wrist Menu straight sRGBA8 buffer.
pub fn render_wrist_menu(
    selected_id: &str,
    hovered: Option<&MenuTarget>,
    state: &MenuState,
    thumbnails: &HashMap<String, ThumbnailImage>,
) -> Result<Vec<u8>> {
    let mut c = Canvas::new(CANVAS_W, CANVAS_H)?;
    c.fill_rounded_rect(
        Rect::new(2.0, 2.0, CANVAS_W as f32 - 4.0, CANVAS_H as f32 - 4.0),
        36.0,
        UiColor::rgba(10, 18, 30, 240),
    );
    c.stroke_rounded_rect(
        Rect::new(2.0, 2.0, CANVAS_W as f32 - 4.0, CANVAS_H as f32 - 4.0),
        36.0,
        UiColor::rgba(125, 211, 252, 140),
        3.0,
    );

    draw_controls(&mut c, hovered, state);

    let title_y = (TALK_RECT.y + TALK_RECT.h + TILES_TOP_PX) * 0.5 + 2.0;
    c.draw_text(
        "Background",
        MARGIN_PX + 8.0,
        title_y,
        34.0,
        FontWeight::Bold,
        UiColor::from_hex(0xeaf3fc, 255),
        TextAlign::Left,
        TextBaseline::Middle,
    );

    if state.show_drawer_button {
        let is_hovered = hovered == Some(&MenuTarget::LobbyDrawer);
        c.fill_rounded_rect(
            DRAWER_RECT,
            16.0,
            UiColor::from_hex(if is_hovered { 0x24405c } else { 0x0c4a6e }, 255),
        );
        if is_hovered {
            c.stroke_rounded_rect(DRAWER_RECT, 16.0, UiColor::WHITE, 5.0);
        } else {
            c.stroke_rounded_rect(DRAWER_RECT, 16.0, UiColor::rgba(125, 211, 252, 140), 2.0);
        }
        let (cx, cy) = DRAWER_RECT.center();
        c.draw_text_max_width(
            "Lobby & Settings",
            cx,
            cy,
            26.0,
            DRAWER_RECT.w - 28.0,
            FontWeight::Bold,
            UiColor::from_hex(0xeaf3fc, 255),
            TextAlign::Center,
            TextBaseline::Middle,
        );
    } else {
        c.draw_text(
            "changes for everyone",
            CANVAS_W as f32 - MARGIN_PX - 8.0,
            title_y,
            26.0,
            FontWeight::Regular,
            UiColor::rgba(186, 212, 238, 217),
            TextAlign::Right,
            TextBaseline::Middle,
        );
    }

    for (i, def) in BACKDROP_SWATCHES.iter().enumerate() {
        let r = tile_rect(i);
        let selected = def.id == selected_id;
        let is_hovered = matches!(hovered, Some(MenuTarget::Background(id)) if id == def.id);
        let mask = c.make_rounded_rect_mask(r, 18.0);
        let bg = if selected {
            UiColor::from_hex(0x0c4a6e, 255)
        } else if is_hovered {
            UiColor::from_hex(0x24405c, 255)
        } else {
            UiColor::from_hex(0x152438, 255)
        };
        c.fill_rounded_rect_masked(r, 18.0, bg, mask.as_ref());

        let pic_h = r.h - LABEL_PX;
        let pic_rect = Rect::new(r.x, r.y, r.w, pic_h);
        if let Some(thumb) = thumbnails.get(def.id) {
            c.draw_rgba_image_cover(
                &thumb.rgba8,
                thumb.width,
                thumb.height,
                pic_rect,
                mask.as_ref(),
            );
        } else {
            let stops = [
                (0.0, UiColor::from_hex(def.swatch[0], 255)),
                (0.5, UiColor::from_hex(def.swatch[1], 255)),
                (1.0, UiColor::from_hex(def.swatch[2], 255)),
            ];
            c.fill_linear_gradient_rect(
                pic_rect,
                (0.0, r.y),
                (0.0, r.y + pic_h),
                &stops,
                mask.as_ref(),
            );
        }

        c.draw_text_max_width(
            def.name,
            r.x + r.w * 0.5,
            r.y + r.h - LABEL_PX * 0.5,
            26.0,
            r.w - 12.0,
            FontWeight::Bold,
            UiColor::from_hex(0xeaf3fc, 255),
            TextAlign::Center,
            TextBaseline::Middle,
        );

        if selected || is_hovered {
            c.stroke_rounded_rect(
                r,
                18.0,
                if is_hovered {
                    UiColor::WHITE
                } else {
                    UiColor::from_hex(0x34d399, 255)
                },
                7.0,
            );
        }
    }

    Ok(c.into_rgba8())
}

fn draw_controls(c: &mut Canvas, hovered: Option<&MenuTarget>, state: &MenuState) {
    let draw_box = |c: &mut Canvas, r: Rect, target: &MenuTarget, fill_hex: u32| {
        let is_hovered = hovered == Some(target);
        c.fill_rounded_rect(
            r,
            18.0,
            UiColor::from_hex(if is_hovered { 0x24405c } else { fill_hex }, 255),
        );
        if is_hovered {
            c.stroke_rounded_rect(r, 18.0, UiColor::WHITE, 7.0);
        }
    };
    let draw_row_text = |c: &mut Canvas, value: &str, r: Rect, y: f32, px: f32, bold: bool, color: UiColor| {
        c.draw_text_max_width(
            value,
            r.x + 24.0,
            r.y + y,
            px,
            r.w - 48.0,
            if bold { FontWeight::Bold } else { FontWeight::Regular },
            color,
            TextAlign::Left,
            TextBaseline::Middle,
        );
    };

    // Game table toggle card.
    draw_box(c, TABLE_RECT, &MenuTarget::GameTable, 0x152438);
    draw_row_text(
        c,
        "Game table",
        TABLE_RECT,
        50.0,
        34.0,
        true,
        UiColor::from_hex(0xeaf3fc, 255),
    );
    let pill = Rect::new(TABLE_RECT.x + 24.0, TABLE_RECT.y + 92.0, 96.0, 48.0);
    c.fill_pill(
        pill,
        UiColor::from_hex(if state.game_table { 0x34d399 } else { 0x475569 }, 255),
    );
    let knob_x = pill.x + if state.game_table { 72.0 } else { 24.0 };
    c.fill_circle(knob_x, pill.y + 24.0, 19.0, UiColor::WHITE);
    c.draw_text(
        if state.game_table { "On" } else { "Off" },
        TABLE_RECT.x + 138.0,
        pill.y + 25.0,
        28.0,
        FontWeight::Bold,
        UiColor::rgba(186, 212, 238, 242),
        TextAlign::Left,
        TextBaseline::Middle,
    );

    // Load my games card.
    draw_box(c, LOAD_RECT, &MenuTarget::LoadGames, 0x0c4a6e);
    draw_row_text(
        c,
        &state.games_label,
        LOAD_RECT,
        50.0,
        34.0,
        true,
        UiColor::from_hex(0xeaf3fc, 255),
    );
    draw_row_text(
        c,
        &state.games_status,
        LOAD_RECT,
        116.0,
        27.0,
        false,
        UiColor::rgba(206, 226, 246, 242),
    );

    // Helper row.
    draw_box(c, HELPER_RECT, &MenuTarget::UpdateHelper, 0x152438);
    let half = HELPER_RECT.w * 0.36;
    let left_helper = Rect::new(HELPER_RECT.x, HELPER_RECT.y, half, HELPER_RECT.h);
    let right_helper = Rect::new(HELPER_RECT.x + half, HELPER_RECT.y, HELPER_RECT.w - half, HELPER_RECT.h);
    draw_row_text(
        c,
        &state.helper_label,
        left_helper,
        50.0,
        32.0,
        true,
        UiColor::from_hex(0xeaf3fc, 255),
    );
    draw_row_text(
        c,
        &state.helper_status,
        right_helper,
        50.0,
        27.0,
        false,
        UiColor::rgba(206, 226, 246, 242),
    );

    // Talk to agent row.
    draw_box(c, TALK_RECT, &MenuTarget::TalkToAgent, 0x152438);
    let left_talk = Rect::new(TALK_RECT.x, TALK_RECT.y, half, TALK_RECT.h);
    let right_talk = Rect::new(TALK_RECT.x + half, TALK_RECT.y, TALK_RECT.w - half, TALK_RECT.h);
    draw_row_text(
        c,
        &state.talk_label,
        left_talk,
        50.0,
        32.0,
        true,
        UiColor::from_hex(0xeaf3fc, 255),
    );
    draw_row_text(
        c,
        &state.talk_status,
        right_talk,
        50.0,
        27.0,
        false,
        UiColor::rgba(206, 226, 246, 242),
    );
}

/// Renderer-agnostic Wrist Menu state machine matching `web/src/xr/wristMenu.ts`.
pub struct WristMenu {
    selected_id: String,
    thumbnails: HashMap<String, ThumbnailImage>,
    state: MenuState,
    dwell_left: f32,
    dwell_right: f32,
    open_side: Option<Handedness>,
    hovered: Option<MenuTarget>,
    panel_pos: Vec3,
    panel_quat: Quat,
    bands: [Option<WristBandPose>; 2],
    dirty: DirtyTracker,
}

impl WristMenu {
    pub fn new(selected_id: impl Into<String>) -> Self {
        Self {
            selected_id: selected_id.into(),
            thumbnails: HashMap::new(),
            state: MenuState::default(),
            dwell_left: 0.0,
            dwell_right: 0.0,
            open_side: None,
            hovered: None,
            panel_pos: Vec3::ZERO,
            panel_quat: Quat::IDENTITY,
            bands: [None, None],
            dirty: DirtyTracker::new(),
        }
    }

    pub fn with_drawer_button(mut self, enabled: bool) -> Self {
        self.state.show_drawer_button = enabled;
        self
    }

    pub fn side(&self) -> Option<Handedness> {
        self.open_side
    }

    pub fn is_open(&self) -> bool {
        self.open_side.is_some()
    }

    pub fn hovered(&self) -> Option<&MenuTarget> {
        self.hovered.as_ref()
    }

    pub fn selected_id(&self) -> &str {
        &self.selected_id
    }

    pub fn set_selected(&mut self, backdrop_id: impl Into<String>) {
        self.selected_id = backdrop_id.into();
    }

    pub fn state(&self) -> &MenuState {
        &self.state
    }

    pub fn set_state(&mut self, state: MenuState) {
        self.state = state;
    }

    pub fn set_thumbnails(&mut self, thumbnails: HashMap<String, ThumbnailImage>) {
        self.thumbnails = thumbnails;
        self.dirty.invalidate();
    }

    pub fn insert_thumbnail(&mut self, backdrop_id: impl Into<String>, thumb: ThumbnailImage) {
        self.thumbnails.insert(backdrop_id.into(), thumb);
        self.dirty.invalidate();
    }

    pub fn panel_pose(&self) -> Option<PanelPose> {
        self.open_side.map(|_| PanelPose {
            position: self.panel_pos,
            quaternion: self.panel_quat,
            width_m: PANEL_W,
            height_m: PANEL_H,
        })
    }

    pub fn band_pose(&self, side: Handedness) -> Option<WristBandPose> {
        match side {
            Handedness::Left => self.bands[0],
            Handedness::Right => self.bands[1],
        }
    }

    /// World/rig position of a target on the currently open menu.
    pub fn target_position(&self, target: &MenuTarget) -> Option<Vec3> {
        let (u, v) = target_center(target)?;
        let pose = self.panel_pose()?;
        let local = Vec3::new((u - 0.5) * PANEL_W, (0.5 - v) * PANEL_H, 0.0);
        Some(pose.position + pose.quaternion * local)
    }

    /// Advances dwell timers, open/close state, wrist band poses, and panel smoothing.
    /// Hands flagged `busy` never open the menu.
    pub fn update(
        &mut self,
        dt_sec: f32,
        left: Option<&HandPose>,
        right: Option<&HandPose>,
        head_pos: Vec3,
        busy_left: bool,
        busy_right: bool,
    ) {
        let dt = dt_sec.max(0.0);
        let inputs = [
            (Handedness::Left, left, busy_left, 0usize),
            (Handedness::Right, right, busy_right, 1usize),
        ];

        for (side, hand, busy, idx) in inputs {
            self.bands[idx] = hand.map(compute_band_pose);
            let turned = hand
                .filter(|_| !busy)
                .is_some_and(|h| back_turned_to_face(side, h, head_pos, self.open_side == Some(side)));

            if self.open_side == Some(side) {
                if !turned {
                    self.close();
                }
            } else if self.open_side.is_none() && turned {
                let dwell = if side == Handedness::Left {
                    &mut self.dwell_left
                } else {
                    &mut self.dwell_right
                };
                *dwell += dt;
                if *dwell >= OPEN_DWELL_SEC {
                    self.open_side = Some(side);
                    self.dwell_left = 0.0;
                    self.dwell_right = 0.0;
                    if let Some(h) = hand {
                        self.follow(h, head_pos, 1.0);
                    }
                }
            } else if side == Handedness::Left {
                self.dwell_left = 0.0;
            } else {
                self.dwell_right = 0.0;
            }
        }

        let active_hand = match self.open_side {
            Some(Handedness::Left) => left,
            Some(Handedness::Right) => right,
            None => None,
        };
        if let Some(h) = active_hand {
            let t = 1.0 - (-FOLLOW_RATE * dt).exp();
            self.follow(h, head_pos, t);
        }
    }

    pub fn close(&mut self) {
        self.open_side = None;
        self.hovered = None;
        self.dwell_left = 0.0;
        self.dwell_right = 0.0;
    }

    /// Closes the menu and hides both wrist bands.
    pub fn hide(&mut self) {
        self.close();
        self.bands = [None, None];
    }

    /// Points `side` at the menu in the rig frame; returns hit distance along the ray if on the panel.
    pub fn aim(&mut self, side: Handedness, origin: Vec3, direction: Vec3) -> Option<f32> {
        let open = self.open_side?;
        if side == open {
            return None;
        }
        self.hovered = None;
        let pose = self.panel_pose()?;
        let (dist, u, v) = intersect_panel_ray(&pose, origin, direction)?;
        self.hovered = target_at_impl(u, v, self.state.show_drawer_button);
        Some(dist)
    }

    pub fn clear_aim(&mut self, side: Handedness) {
        if self.open_side != Some(side) {
            self.hovered = None;
        }
    }

    /// Returns the currently hovered target (cloned) if any.
    pub fn press(&self) -> Option<MenuTarget> {
        self.hovered.clone()
    }

    /// Renders the canvas unconditionally and updates the dirty tracker.
    pub fn render(&mut self) -> Result<RenderedSurface> {
        let hash = wrist_menu_hash(&self.selected_id, self.hovered.as_ref(), &self.state, &self.thumbnails);
        let rgba8 = render_wrist_menu(
            &self.selected_id,
            self.hovered.as_ref(),
            &self.state,
            &self.thumbnails,
        )?;
        self.dirty.mark_clean(hash);
        Ok(RenderedSurface {
            width: CANVAS_W,
            height: CANVAS_H,
            rgba8,
            content_hash: hash,
        })
    }

    /// Renders only if selection, hover, state, or thumbnails changed since the last render.
    pub fn render_if_dirty(&mut self) -> Result<Option<RenderedSurface>> {
        let hash = wrist_menu_hash(&self.selected_id, self.hovered.as_ref(), &self.state, &self.thumbnails);
        if !self.dirty.is_dirty(hash) {
            return Ok(None);
        }
        Ok(Some(self.render()?))
    }

    fn follow(&mut self, hand: &HandPose, head_pos: Vec3, t: f32) {
        let target = Vec3::new(hand.wrist_pos[0], hand.wrist_pos[1] + PANEL_RISE, hand.wrist_pos[2]);
        self.panel_pos = self.panel_pos.lerp(target, t.clamp(0.0, 1.0));
        self.panel_quat = look_at_panel_quat(head_pos, self.panel_pos, Vec3::Y);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tile_rect_and_target_hit_testing_match_web_layout() {
        assert_eq!(tile_rect(0), Rect::new(24.0, 496.0, 216.0, 260.0));
        assert_eq!(tile_rect(3), Rect::new(720.0, 496.0, 216.0, 260.0));
        assert_eq!(tile_rect(4), Rect::new(24.0, 772.0, 216.0, 260.0));
        assert_eq!(tile_rect(7), Rect::new(720.0, 772.0, 216.0, 260.0));

        for t in [
            MenuTarget::GameTable,
            MenuTarget::LoadGames,
            MenuTarget::UpdateHelper,
            MenuTarget::TalkToAgent,
            MenuTarget::Background("void".to_string()),
            MenuTarget::Background("aurora".to_string()),
            MenuTarget::Background("marble".to_string()),
        ] {
            let (u, v) = target_center(&t).unwrap();
            assert_eq!(target_at(u, v), Some(t));
        }
        // Drawer button is strictly excluded from web target_at parity helper.
        let (du, dv) = target_center(&MenuTarget::LobbyDrawer).unwrap();
        assert_eq!(target_at(du, dv), None);
        assert_eq!(target_at(0.0, 0.0), None);
    }

    #[test]
    fn back_turned_dwell_opens_aims_and_closes() {
        let mut menu = WristMenu::new("void").with_drawer_button(true);
        // Tracked left wrist at (-0.2, 1.3, -0.35), back (+Y) tilted toward head (0, 1.6, 0).
        let head = Vec3::new(0.0, 1.6, 0.0);
        let wrist = Vec3::new(-0.2, 1.3, -0.35);
        let desired_back = (head - wrist).normalize();
        let wrist_quat = Quat::from_rotation_arc(Vec3::Y, desired_back);
        let left_hand = HandPose {
            wrist_pos: wrist.to_array(),
            wrist_quat: wrist_quat.to_array(),
            joints: Some([0.0; vr_lobby_proto::HAND_JOINTS_BYTES]),
        };
        assert!(back_turned_to_face(Handedness::Left, &left_hand, head, false));

        // Less than OPEN_DWELL_SEC keeps closed.
        menu.update(0.10, Some(&left_hand), None, head, false, false);
        assert!(!menu.is_open());
        assert!(menu.band_pose(Handedness::Left).is_some());

        // Reaching OPEN_DWELL_SEC opens on left hand.
        menu.update(0.10, Some(&left_hand), None, head, false, false);
        assert_eq!(menu.side(), Some(Handedness::Left));

        // Right hand aims directly at the Aurora tile center.
        let aurora_target = MenuTarget::Background("aurora".to_string());
        let world_btn = menu.target_position(&aurora_target).unwrap();
        let ray_origin = world_btn + menu.panel_pose().unwrap().quaternion * Vec3::new(0.0, 0.0, 0.5);
        let ray_dir = (world_btn - ray_origin).normalize();
        let dist = menu.aim(Handedness::Right, ray_origin, ray_dir);
        assert!((dist.unwrap() - 0.5).abs() < 1e-3);
        assert_eq!(menu.press(), Some(aurora_target));

        // Busy hand closes menu immediately.
        menu.update(0.016, Some(&left_hand), None, head, true, false);
        assert!(!menu.is_open());
    }

    #[test]
    fn renders_960x1056_menu_with_dirty_tracking_and_thumbnails() {
        let mut menu = WristMenu::new("synthwave").with_drawer_button(true);
        let first = menu.render_if_dirty().unwrap();
        assert!(first.is_some());
        let surf = first.unwrap();
        assert_eq!(surf.width, CANVAS_W);
        assert_eq!(surf.height, CANVAS_H);
        assert_eq!(surf.rgba8.len(), (CANVAS_W * CANVAS_H * 4) as usize);
        assert!(menu.render_if_dirty().unwrap().is_none());

        // Inserting a thumbnail triggers dirty re-render.
        let thumb = ThumbnailImage {
            width: 4,
            height: 4,
            rgba8: [255, 64, 32, 255].repeat(16),
        };
        menu.insert_thumbnail("void", thumb);
        assert!(menu.render_if_dirty().unwrap().is_some());
    }
}
