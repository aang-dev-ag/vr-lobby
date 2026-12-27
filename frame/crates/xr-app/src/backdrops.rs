//! All 8 procedural backdrops matching `web/src/scene/backdrops.ts`.

use vr_lobby_avatar::srgb_hex_to_linear;

#[derive(Clone, Copy, Debug)]
pub struct BackdropDef {
    pub id: &'static str,
    pub shader_id: i32, // 0 = live void, 1..=7 = baked cubemap
    pub cheap_sky: bool,
    pub floor_hex: u32,
    pub grid_center_hex: u32,
    pub grid_hex: u32,
    pub grid_opacity: f32,
}

pub const DEFAULT_BACKDROP_ID: &str = "void";

pub const BACKDROPS: [BackdropDef; 8] = [
    BackdropDef {
        id: "void",
        shader_id: 0,
        cheap_sky: true,
        floor_hex: 0x091320,
        grid_center_hex: 0x284e6f,
        grid_hex: 0x162b40,
        grid_opacity: 0.36,
    },
    BackdropDef {
        id: "swirls",
        shader_id: 1,
        cheap_sky: false,
        floor_hex: 0x10203c,
        grid_center_hex: 0x5f86b8,
        grid_hex: 0x2a4675,
        grid_opacity: 0.30,
    },
    BackdropDef {
        id: "synthwave",
        shader_id: 2,
        cheap_sky: false,
        floor_hex: 0x12062a,
        grid_center_hex: 0x35e0ff,
        grid_hex: 0xd52fae,
        grid_opacity: 0.75,
    },
    BackdropDef {
        id: "nebula",
        shader_id: 3,
        cheap_sky: false,
        floor_hex: 0x0d0a22,
        grid_center_hex: 0x7d5bd0,
        grid_hex: 0x33265f,
        grid_opacity: 0.34,
    },
    BackdropDef {
        id: "ink-mountains",
        shader_id: 4,
        cheap_sky: false,
        floor_hex: 0x26343a,
        grid_center_hex: 0x7f959a,
        grid_hex: 0x4a5e64,
        grid_opacity: 0.28,
    },
    BackdropDef {
        id: "stained-glass",
        shader_id: 5,
        cheap_sky: false,
        floor_hex: 0x15131c,
        grid_center_hex: 0xb08a4a,
        grid_hex: 0x4a3c36,
        grid_opacity: 0.30,
    },
    BackdropDef {
        id: "aurora",
        shader_id: 6,
        cheap_sky: false,
        floor_hex: 0x0c1c26,
        grid_center_hex: 0x3fa58c,
        grid_hex: 0x1c4650,
        grid_opacity: 0.34,
    },
    BackdropDef {
        id: "marble",
        shader_id: 7,
        cheap_sky: false,
        floor_hex: 0x0b242b,
        grid_center_hex: 0xc79a45,
        grid_hex: 0x2c5a60,
        grid_opacity: 0.32,
    },
];

pub fn find_backdrop(id: &str) -> Option<&'static BackdropDef> {
    BACKDROPS.iter().find(|b| b.id == id)
}

pub fn next_backdrop_id(current: &str) -> &'static str {
    let idx = BACKDROPS.iter().position(|b| b.id == current).unwrap_or(0);
    BACKDROPS[(idx + 1) % BACKDROPS.len()].id
}

impl BackdropDef {
    pub fn floor_color(&self) -> [f32; 4] {
        srgb_hex_to_linear(self.floor_hex, 1.0)
    }

    pub fn grid_center_color(&self) -> [f32; 4] {
        srgb_hex_to_linear(self.grid_center_hex, 1.0)
    }

    pub fn grid_color(&self) -> [f32; 4] {
        srgb_hex_to_linear(self.grid_hex, self.grid_opacity)
    }
}
