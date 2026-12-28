//! 3D `GameDesk` view, `ConsoleFlow` integration, and dynamic RGBA8 textures for the desk TV,
//! rack name plates, pager buttons, and fallback cartridge cover cards.

use std::collections::HashMap;

use anyhow::Result;
use glam::{Mat4, Vec3};
use vr_lobby_avatar::{srgb_hex_to_linear, PrimitiveKind, RenderPrimitive};
use vr_lobby_games::desk::{CART_D, CART_H, CART_W, LABEL_H, LABEL_W, TV_CANVAS_H, TV_CANVAS_W};
use vr_lobby_games::{
    describe_tv, CartState, ConsoleCart, ConsoleFlow, DeskEvent, GameDesk, GameEntry, Hand,
    PointerSourceId as DeskPointer, TvInput, TvState,
};
use vr_lobby_proto::{CartridgeState, ControlMessage, WireHandSide};
use vr_lobby_ui::{
    wrap_label, measure_text, Canvas, ContentHash, FontWeight, Rect, TextAlign, TextBaseline,
    UiColor,
};

use crate::gpu_assets::{DynamicTexture, GpuAssets};
use crate::vk_renderer::TexturedQuadDraw;

const PLATE_CANVAS_W: u32 = 512;
const PLATE_CANVAS_H: u32 = 48;
const PAGER_CANVAS_SZ: u32 = 96;

pub fn cart_state_to_wire(s: CartState) -> CartridgeState {
    match s {
        CartState::Shelf => CartridgeState::Shelf,
        CartState::Held => CartridgeState::Held,
        CartState::Console => CartridgeState::Console,
    }
}

pub fn cart_state_from_wire(s: CartridgeState) -> CartState {
    match s {
        CartridgeState::Shelf => CartState::Shelf,
        CartridgeState::Held => CartState::Held,
        CartridgeState::Console => CartState::Console,
    }
}

pub fn hand_to_wire(h: Hand) -> WireHandSide {
    match h {
        Hand::Left => WireHandSide::Left,
        Hand::Right => WireHandSide::Right,
    }
}

pub fn hand_from_wire(h: WireHandSide) -> Hand {
    match h {
        WireHandSide::Left => Hand::Left,
        WireHandSide::Right => Hand::Right,
    }
}

fn render_tv_rgba(tv: &TvState, accent_rgb: u32) -> Result<Vec<u8>> {
    let mut c = Canvas::new(TV_CANVAS_W, TV_CANVAS_H)?;
    c.fill_rounded_rect(
        Rect::new(0.0, 0.0, TV_CANVAS_W as f32, TV_CANVAS_H as f32),
        18.0,
        UiColor::rgba(10, 18, 30, 252),
    );
    c.stroke_rounded_rect(
        Rect::new(4.0, 4.0, TV_CANVAS_W as f32 - 8.0, TV_CANVAS_H as f32 - 8.0),
        16.0,
        UiColor::from_hex(accent_rgb, 230),
        5.0,
    );
    c.fill_rounded_rect(
        Rect::new(28.0, 28.0, TV_CANVAS_W as f32 - 56.0, 8.0),
        4.0,
        UiColor::from_hex(accent_rgb, 255),
    );
    c.draw_text_max_width(
        &tv.headline,
        32.0,
        82.0,
        40.0,
        TV_CANVAS_W as f32 - 64.0,
        FontWeight::Bold,
        UiColor::from_hex(0xf1f5f9, 255),
        TextAlign::Left,
        TextBaseline::Middle,
    );
    let lines = wrap_label(
        &tv.detail,
        |s| measure_text(s, 26.0, FontWeight::Regular),
        TV_CANVAS_W as f32 - 64.0,
    );
    for (i, line) in lines.iter().take(6).enumerate() {
        c.draw_text(
            line,
            32.0,
            142.0 + i as f32 * 34.0,
            26.0,
            FontWeight::Regular,
            UiColor::rgba(203, 213, 225, 245),
            TextAlign::Left,
            TextBaseline::Middle,
        );
    }
    Ok(c.into_rgba8())
}

fn render_plate_rgba(text: &str) -> Result<Vec<u8>> {
    let mut c = Canvas::new(PLATE_CANVAS_W, PLATE_CANVAS_H)?;
    c.fill_pill(
        Rect::new(2.0, 2.0, PLATE_CANVAS_W as f32 - 4.0, PLATE_CANVAS_H as f32 - 4.0),
        UiColor::rgba(13, 23, 38, 232),
    );
    c.stroke_rounded_rect(
        Rect::new(2.0, 2.0, PLATE_CANVAS_W as f32 - 4.0, PLATE_CANVAS_H as f32 - 4.0),
        22.0,
        UiColor::rgba(125, 211, 252, 130),
        2.0,
    );
    c.draw_text_max_width(
        text,
        PLATE_CANVAS_W as f32 * 0.5,
        PLATE_CANVAS_H as f32 * 0.5 + 1.0,
        24.0,
        PLATE_CANVAS_W as f32 - 36.0,
        FontWeight::Bold,
        UiColor::from_hex(0xeaf3fc, 255),
        TextAlign::Center,
        TextBaseline::Middle,
    );
    Ok(c.into_rgba8())
}

fn render_pager_rgba(label: &str) -> Result<Vec<u8>> {
    let mut c = Canvas::new(PAGER_CANVAS_SZ, PAGER_CANVAS_SZ)?;
    c.fill_rounded_rect(
        Rect::new(4.0, 4.0, PAGER_CANVAS_SZ as f32 - 8.0, PAGER_CANVAS_SZ as f32 - 8.0),
        18.0,
        UiColor::rgba(15, 28, 46, 240),
    );
    c.stroke_rounded_rect(
        Rect::new(4.0, 4.0, PAGER_CANVAS_SZ as f32 - 8.0, PAGER_CANVAS_SZ as f32 - 8.0),
        18.0,
        UiColor::rgba(125, 211, 252, 200),
        4.0,
    );
    c.draw_text(
        label,
        PAGER_CANVAS_SZ as f32 * 0.5,
        PAGER_CANVAS_SZ as f32 * 0.5 + 2.0,
        52.0,
        FontWeight::Bold,
        UiColor::from_hex(0xf0f9ff, 255),
        TextAlign::Center,
        TextBaseline::Middle,
    );
    Ok(c.into_rgba8())
}

fn render_cart_label_rgba(name: &str, shared: bool, is_local: bool) -> Result<Vec<u8>> {
    let mut c = Canvas::new(LABEL_W, LABEL_H)?;
    let bg = if shared {
        0x064e3b
    } else if is_local {
        0x0c4a6e
    } else {
        0x3b2f63
    };
    c.fill_rounded_rect(
        Rect::new(0.0, 0.0, LABEL_W as f32, LABEL_H as f32),
        10.0,
        UiColor::from_hex(bg, 255),
    );
    let accent = if shared {
        0x34d399
    } else if is_local {
        0x38bdf8
    } else {
        0xa78bfa
    };
    c.fill_rect(Rect::new(0.0, 0.0, LABEL_W as f32, 16.0), UiColor::from_hex(accent, 255));
    let lines = wrap_label(
        name,
        |s| measure_text(s, 18.0, FontWeight::Bold),
        LABEL_W as f32 - 16.0,
    );
    for (i, line) in lines.iter().take(5).enumerate() {
        c.draw_text(
            line,
            LABEL_W as f32 * 0.5,
            52.0 + i as f32 * 24.0,
            18.0,
            FontWeight::Bold,
            UiColor::from_hex(0xf8fafc, 255),
            TextAlign::Center,
            TextBaseline::Middle,
        );
    }
    Ok(c.into_rgba8())
}

fn hash_str(s: &str) -> u64 {
    let mut h = ContentHash::new();
    h.write_str(s);
    h.finish()
}

pub struct DeskViewState {
    pub desk: GameDesk,
    pub flow: ConsoleFlow,
    pub enabled: bool,
    pub local_peer_id: u8,
    pub remote_peer_id: u8,
    pub local_games: Option<Vec<GameEntry>>,
    pub remote_games: Option<Vec<GameEntry>>,
    pub candidates: Vec<(GameEntry, Option<bool>)>,
    pub shelf_problem: Option<String>,
    pub launch_problem: Option<String>,
    pub can_launch_here: bool,

    tv_tex: DynamicTexture,
    plate_tex: [DynamicTexture; 2],
    pager_tex: [DynamicTexture; 2],
    cart_label_tex: HashMap<String, DynamicTexture>,
    tv_hash: u64,
}

impl DeskViewState {
    pub fn new(local_peer_id: u8, remote_peer_id: u8) -> Self {
        Self {
            desk: GameDesk::new(),
            flow: ConsoleFlow::new(),
            enabled: false,
            local_peer_id,
            remote_peer_id,
            local_games: None,
            remote_games: None,
            candidates: Vec::new(),
            shelf_problem: None,
            launch_problem: None,
            can_launch_here: true,
            tv_tex: DynamicTexture::new(),
            plate_tex: [DynamicTexture::new(), DynamicTexture::new()],
            pager_tex: [DynamicTexture::new(), DynamicTexture::new()],
            cart_label_tex: HashMap::new(),
            tv_hash: 0,
        }
    }

    pub fn set_peers(&mut self, local: u8, remote: u8, local_name: &str, remote_name: &str) {
        self.local_peer_id = local;
        self.remote_peer_id = remote;
        self.desk.set_names(local_name, remote_name);
        self.desk.set_libraries(
            self.local_games.as_deref(),
            self.remote_games.as_deref(),
            local,
            remote,
        );
    }

    pub fn set_local_shelf(
        &mut self,
        games: Vec<GameEntry>,
        candidates: Vec<(GameEntry, Option<bool>)>,
        problem: Option<String>,
    ) {
        self.local_games = Some(games);
        self.candidates = candidates;
        self.shelf_problem = problem;
        self.desk.set_libraries(
            self.local_games.as_deref(),
            self.remote_games.as_deref(),
            self.local_peer_id,
            self.remote_peer_id,
        );
    }

    pub fn set_remote_library(&mut self, games: Vec<GameEntry>) {
        self.remote_games = Some(games);
        self.desk.set_libraries(
            self.local_games.as_deref(),
            self.remote_games.as_deref(),
            self.local_peer_id,
            self.remote_peer_id,
        );
    }

    pub fn apply_desk_event_to_flow(&mut self, ev: &DeskEvent, by_local: bool) -> ControlMessage {
        match ev.state {
            CartState::Console => self.flow.insert(ev.cart.clone(), true, by_local),
            CartState::Held | CartState::Shelf => {
                if self
                    .flow
                    .cart
                    .as_ref()
                    .is_some_and(|c| c.owner == ev.cart.owner && c.app_id == ev.cart.app_id)
                {
                    self.flow.eject();
                }
            }
        }
        ControlMessage::Cartridge {
            peer_id: self.local_peer_id,
            owner_peer_id: ev.cart.owner,
            app_id: ev.cart.app_id,
            state: cart_state_to_wire(ev.state),
            hand: ev.hand.map(hand_to_wire),
            launch: (ev.state == CartState::Console).then_some(true),
        }
    }

    pub fn apply_remote_cartridge(
        &mut self,
        owner_peer_id: u8,
        app_id: u32,
        state: CartridgeState,
        hand: Option<WireHandSide>,
        launch: Option<bool>,
    ) {
        let local_state = cart_state_from_wire(state);
        if let Some(cart) = self.desk.apply_remote(
            owner_peer_id,
            app_id,
            local_state,
            hand.map(hand_from_wire),
        ) {
            match local_state {
                CartState::Console => self.flow.insert(cart, launch.unwrap_or(false), false),
                CartState::Shelf | CartState::Held => {
                    if self
                        .flow
                        .cart
                        .as_ref()
                        .is_some_and(|c| c.owner == owner_peer_id && c.app_id == app_id)
                    {
                        self.flow.eject();
                    }
                }
            }
        } else if local_state == CartState::Console {
            self.flow.insert(
                ConsoleCart {
                    owner: owner_peer_id,
                    app_id,
                    name: format!("App {app_id}"),
                },
                launch.unwrap_or(false),
                false,
            );
        }
    }

    pub fn step(
        &mut self,
        dt_sec: f32,
        now_ms: u64,
        friend_name: &str,
        friend_connected: bool,
    ) -> Option<u32> {
        let launch_app = if let Some(cart) = self.flow.cart.as_ref() {
            let own = vr_lobby_games::ownership(
                cart.app_id,
                self.local_games.as_deref(),
                self.remote_games.as_deref(),
            );
            self.flow.step(now_ms, own)
        } else {
            None
        };
        if self.enabled {
            let focus = self.desk.focus();
            let tv = describe_tv(&TvInput {
                flow: &self.flow,
                focus,
                local: self.local_games.as_deref(),
                remote: self.remote_games.as_deref(),
                friend_name,
                friend_connected,
                now_ms,
                can_launch_here: self.can_launch_here,
                launch_problem: self.launch_problem.as_deref(),
            });
            self.desk.set_tv(tv);
            self.desk.update(dt_sec);
        }
        launch_app
    }

    /// Checks whether any desk GPU texture needs uploading (so caller waits on `frame_fences`
    /// only when something actually changed).
    pub fn needs_gpu_sync(&self, assets: &GpuAssets) -> bool {
        if !self.enabled {
            return false;
        }
        let snap = self.desk.snapshot();
        if self.tv_tex.desc_set().is_none() || self.tv_hash != hash_tv(&snap.tv) {
            return true;
        }
        for (i, plate) in snap.plates.iter().enumerate() {
            if !plate.text.is_empty()
                && (self.plate_tex[i].desc_set().is_none()
                    || self.plate_tex[i].last_hash() != Some(hash_str(&plate.text)))
            {
                return true;
            }
        }
        if self.pager_tex[0].desc_set().is_none() || self.pager_tex[1].desc_set().is_none() {
            return true;
        }
        for cart in &snap.cartridges {
            if !cart.showing && cart.state == CartState::Shelf {
                continue;
            }
            let art_map = if cart.owner == self.local_peer_id {
                &assets.local_cover_art
            } else {
                &assets.remote_cover_art
            };
            if art_map.contains_key(&cart.app_id) {
                continue;
            }
            if self
                .cart_label_tex
                .get(&cart.key)
                .and_then(DynamicTexture::desc_set)
                .is_none()
            {
                return true;
            }
        }
        false
    }

    pub fn sync_gpu_textures(&mut self, assets: &GpuAssets) -> Result<()> {
        if !self.enabled {
            return Ok(());
        }
        let snap = self.desk.snapshot();
        let tv_h = hash_tv(&snap.tv);
        if self.tv_tex.desc_set().is_none() || self.tv_hash != tv_h {
            let rgba = render_tv_rgba(&snap.tv.state, snap.tv.accent_color_rgb)?;
            self.tv_tex.upload(assets, TV_CANVAS_W, TV_CANVAS_H, &rgba)?;
            self.tv_hash = tv_h;
            let _ = self.desk.take_tv_dirty();
        }
        for (i, plate) in snap.plates.iter().enumerate() {
            if plate.text.is_empty() {
                continue;
            }
            let ph = hash_str(&plate.text);
            if self.plate_tex[i].desc_set().is_none() || self.plate_tex[i].last_hash() != Some(ph) {
                let rgba = render_plate_rgba(&plate.text)?;
                self.plate_tex[i].upload(assets, PLATE_CANVAS_W, PLATE_CANVAS_H, &rgba)?;
                self.plate_tex[i].set_last_hash(ph);
            }
        }
        for (i, label) in ["<", ">"].into_iter().enumerate() {
            if self.pager_tex[i].desc_set().is_none() {
                let rgba = render_pager_rgba(label)?;
                self.pager_tex[i].upload(assets, PAGER_CANVAS_SZ, PAGER_CANVAS_SZ, &rgba)?;
            }
        }
        for cart in &snap.cartridges {
            if !cart.showing && cart.state == CartState::Shelf {
                continue;
            }
            let is_local = cart.owner == self.local_peer_id;
            let art_map = if is_local {
                &assets.local_cover_art
            } else {
                &assets.remote_cover_art
            };
            if art_map.contains_key(&cart.app_id) {
                continue;
            }
            let entry = self
                .cart_label_tex
                .entry(cart.key.clone())
                .or_default();
            if entry.desc_set().is_none() {
                let rgba = render_cart_label_rgba(&cart.name, cart.shared, is_local)?;
                entry.upload(assets, LABEL_W, LABEL_H, &rgba)?;
            }
        }
        Ok(())
    }

    pub fn emit_draw(
        &self,
        assets: &GpuAssets,
        hide_hover: bool,
        primitives: &mut Vec<RenderPrimitive>,
        quads: &mut Vec<TexturedQuadDraw>,
    ) {
        if !self.enabled {
            return;
        }
        let snap = self.desk.snapshot();
        let push_box = |primitives: &mut Vec<RenderPrimitive>, b: vr_lobby_games::BoxInstance| {
            primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Box,
                position: b.center.to_array(),
                rotation: b.rot.to_array(),
                scale: b.size.to_array(),
                color: srgb_hex_to_linear(b.color_rgb, 1.0),
                emissive: [0.0; 4],
                alpha_blend: false,
            });
        };
        push_box(primitives, snap.desk_top);
        for leg in snap.legs {
            push_box(primitives, leg);
        }
        push_box(primitives, snap.console_body);
        push_box(primitives, snap.console_slot);
        primitives.push(RenderPrimitive {
            kind: PrimitiveKind::Box,
            position: snap.console_led.center.to_array(),
            rotation: snap.console_led.rot.to_array(),
            scale: snap.console_led.size.to_array(),
            color: srgb_hex_to_linear(snap.console_led.color_rgb, 1.0),
            emissive: srgb_hex_to_linear(snap.console_led.color_rgb, 0.0),
            alpha_blend: false,
        });
        push_box(primitives, snap.tv_stand);
        push_box(primitives, snap.tv_bezel);

        for step in snap.rack_steps {
            if step.visible {
                primitives.push(RenderPrimitive {
                    kind: PrimitiveKind::Box,
                    position: step.pos.to_array(),
                    rotation: [0.0, 0.0, 0.0, 1.0],
                    scale: step.size.to_array(),
                    color: srgb_hex_to_linear(0x132234, 1.0),
                    emissive: [0.0; 4],
                    alpha_blend: false,
                });
            }
        }

        if let Some(set) = self.tv_tex.desc_set() {
            quads.push(TexturedQuadDraw {
                model: Mat4::from_scale_rotation_translation(
                    Vec3::new(snap.tv.width, snap.tv.height, 1.0),
                    snap.tv.rot,
                    snap.tv.pos + snap.tv.rot * Vec3::new(0.0, 0.0, 0.001),
                ),
                tex_set: set,
                uv_rect: [0.0, 0.0, 1.0, 1.0],
                tint: [1.0; 4],
                depth_test: true,
            });
        }
        for (i, plate) in snap.plates.iter().enumerate() {
            if plate.text.is_empty() {
                continue;
            }
            if let Some(set) = self.plate_tex[i].desc_set() {
                quads.push(TexturedQuadDraw {
                    model: Mat4::from_scale_rotation_translation(
                        Vec3::new(plate.width, plate.height, 1.0),
                        plate.rot,
                        plate.pos + Vec3::new(0.0, 0.002, 0.0),
                    ),
                    tex_set: set,
                    uv_rect: [0.0, 0.0, 1.0, 1.0],
                    tint: [1.0; 4],
                    depth_test: true,
                });
            }
        }
        for pager in snap.pagers {
            if !pager.visible {
                continue;
            }
            let idx = if pager.delta < 0 { 0 } else { 1 };
            let scale = if hide_hover { 1.0 } else { pager.scale };
            if let Some(set) = self.pager_tex[idx].desc_set() {
                quads.push(TexturedQuadDraw {
                    model: Mat4::from_scale_rotation_translation(
                        Vec3::new(pager.size * scale, pager.size * scale, 1.0),
                        pager.rot,
                        pager.pos + Vec3::new(0.0, 0.004, 0.0),
                    ),
                    tex_set: set,
                    uv_rect: [0.0, 0.0, 1.0, 1.0],
                    tint: [1.0; 4],
                    depth_test: true,
                });
            }
        }

        for cart in snap.cartridges {
            if !cart.showing && cart.state == CartState::Shelf {
                continue;
            }
            let scale = if hide_hover { 1.0 } else { cart.scale };
            let em_c = srgb_hex_to_linear(cart.emissive_color_rgb, 0.0);
            let hover_boost = if hide_hover { 0.0 } else { cart.hover * 0.28 };
            primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Box,
                position: cart.pos.to_array(),
                rotation: cart.rot.to_array(),
                scale: [CART_W * scale, CART_H * scale, CART_D * scale],
                color: srgb_hex_to_linear(cart.body_color_rgb, 1.0),
                emissive: [
                    em_c[0] + hover_boost * 0.4,
                    em_c[1] + hover_boost * 0.6,
                    em_c[2] + hover_boost * 0.9,
                    0.0,
                ],
                alpha_blend: false,
            });
            let is_local = cart.owner == self.local_peer_id;
            let art_set = if is_local {
                assets.local_cover_art.get(&cart.app_id)
            } else {
                assets.remote_cover_art.get(&cart.app_id)
            }
            .map(|g| g.desc_set)
            .or_else(|| self.cart_label_tex.get(&cart.key).and_then(DynamicTexture::desc_set));
            if let Some(set) = art_set {
                let front = cart.pos + cart.rot * Vec3::new(0.0, 0.0, CART_D * scale * 0.5 + 0.0012);
                quads.push(TexturedQuadDraw {
                    model: Mat4::from_scale_rotation_translation(
                        Vec3::new(CART_W * scale * 0.88, CART_H * scale * 0.86, 1.0),
                        cart.rot,
                        front,
                    ),
                    tex_set: set,
                    uv_rect: [0.0, 0.0, 1.0, 1.0],
                    tint: [1.0; 4],
                    depth_test: true,
                });
            }
        }
    }

    pub fn desk_pointer_from_ui(src: vr_lobby_ui::PointerSourceId) -> DeskPointer {
        match src {
            vr_lobby_ui::PointerSourceId::Left => DeskPointer::Left,
            vr_lobby_ui::PointerSourceId::Right => DeskPointer::Right,
            vr_lobby_ui::PointerSourceId::Flat => DeskPointer::Flat,
        }
    }

    pub fn destroy(&mut self, assets: &GpuAssets) {
        self.tv_tex.destroy(assets);
        for p in &mut self.plate_tex {
            p.destroy(assets);
        }
        for p in &mut self.pager_tex {
            p.destroy(assets);
        }
        for (_, mut t) in self.cart_label_tex.drain() {
            t.destroy(assets);
        }
    }
}

fn hash_tv(tv: &vr_lobby_games::TvQuad) -> u64 {
    let mut h = ContentHash::new();
    h.write_u32(tv.accent_color_rgb);
    h.write_str(&tv.state.headline);
    h.write_str(&tv.state.detail);
    if let Some(id) = tv.state.app_id {
        h.write_u32(id);
    }
    h.finish()
}
