//! Crisp RGBA8 overlays matching `web/`:
//! - Bust nameplate pill (`web/src/avatar/minimalBustRenderer.ts`)
//! - Agent caption panel (`web/src/world/captionPanel.ts`)
//! - Agent talk indicator strip (`web/src/world/talkIndicator.ts`)
//! - Floating world entity labels (`web/src/world/worldView.ts`)

use anyhow::Result;
use glam::Vec3;
use serde::{Deserialize, Serialize};

use crate::canvas::{
    measure_text, wrap_label, Canvas, ContentHash, FontWeight, Rect, RenderedSurface, TextAlign,
    TextBaseline, UiColor,
};
use crate::wrist_menu::{look_at_panel_quat, PanelPose};

// --- Nameplate ---

pub const NAMEPLATE_W: u32 = 512;
pub const NAMEPLATE_H: u32 = 96;

/// Dirty-tracking key for a peer's bust nameplate.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct NameplateKey {
    pub label: String,
    pub muted: bool,
    pub speaking: bool,
}

impl NameplateKey {
    pub fn new(label: impl Into<String>, muted: bool, speaking: bool) -> Self {
        Self {
            label: label.into(),
            muted,
            speaking,
        }
    }

    pub fn hash(&self) -> u64 {
        let mut h = ContentHash::new();
        h.write_str(&self.label);
        h.write_bool(self.muted);
        h.write_bool(self.speaking);
        h.finish()
    }
}

/// Renders the `512x96` bust nameplate pill matching `MinimalVoxelBustRenderer.drawNameplate`.
pub fn render_nameplate(label: &str, muted: bool, speaking: bool) -> Result<Vec<u8>> {
    let mut c = Canvas::new(NAMEPLATE_W, NAMEPLATE_H)?;
    let pill = Rect::new(48.0, 12.0, 416.0, 72.0);
    c.fill_rounded_rect(pill, 36.0, UiColor::rgba(13, 21, 34, 199));
    if speaking {
        c.stroke_glow_rounded_rect(
            pill,
            36.0,
            UiColor::from_hex(0x4ade80, 255),
            UiColor::rgba(74, 222, 128, 242),
            12.0,
            6.0,
        );
    } else {
        let border = if muted {
            UiColor::rgba(248, 113, 113, 178)
        } else {
            UiColor::rgba(125, 211, 252, 128)
        };
        c.stroke_rounded_rect(pill, 36.0, border, 3.0);
    }

    let text = if muted {
        format!("{label}  [muted]")
    } else {
        label.to_string()
    };
    c.draw_text_max_width(
        &text,
        256.0,
        49.0,
        32.0,
        370.0,
        FontWeight::Bold,
        UiColor::from_hex(0xedf4fc, 255),
        TextAlign::Center,
        TextBaseline::Middle,
    );
    Ok(c.into_rgba8())
}

// --- Caption panel ---

/// How long an agent caption remains visible (ms).
pub const CAPTION_MS: u64 = 8000;
/// Fade-out duration at the end of a caption's lifetime (ms).
pub const CAPTION_FADE_MS: u64 = 600;
const CAPTION_DISTANCE_M: f32 = 1.2;
const CAPTION_BELOW_EYES_M: f32 = 0.22;
const CAPTION_TEXT_HEIGHT_M: f32 = 0.036;
const CAPTION_MAX_WIDTH_EM: f32 = 24.0;
const CAPTION_MAX_LINES: usize = 12;
const CAPTION_EM_PX: f32 = 40.0;

/// World-anchored caption panel matching `web/src/world/captionPanel.ts`.
#[derive(Clone, Debug, Default)]
pub struct CaptionPanelState {
    pose: Option<PanelPose>,
    surface: Option<RenderedSurface>,
    until_ms: u64,
    opacity: f32,
}

impl CaptionPanelState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn visible(&self) -> bool {
        self.pose.is_some()
    }

    pub fn opacity(&self) -> f32 {
        self.opacity
    }

    pub fn pose(&self) -> Option<PanelPose> {
        self.pose
    }

    pub fn surface(&self) -> Option<&RenderedSurface> {
        self.surface.as_ref()
    }

    /// Shows `text` anchored straight ahead of the player at eye level minus `0.22 m`.
    /// Replaces any currently visible caption.
    pub fn show(
        &mut self,
        text: &str,
        head_pos: Vec3,
        head_forward: Vec3,
        now_ms: u64,
    ) -> Result<Option<RenderedSurface>> {
        self.hide();
        let Some((surf, width_m, height_m)) = render_caption_panel(text, CAPTION_EM_PX)? else {
            return Ok(None);
        };
        let flat = head_forward.x.hypot(head_forward.z);
        let (fx, fz) = if flat > 1e-3 {
            (head_forward.x / flat, head_forward.z / flat)
        } else {
            (0.0, -1.0)
        };
        let pos = Vec3::new(
            head_pos.x + fx * CAPTION_DISTANCE_M,
            head_pos.y - CAPTION_BELOW_EYES_M,
            head_pos.z + fz * CAPTION_DISTANCE_M,
        );
        self.pose = Some(PanelPose {
            position: pos,
            quaternion: look_at_panel_quat(head_pos, pos, Vec3::Y),
            width_m,
            height_m,
        });
        self.until_ms = now_ms.saturating_add(CAPTION_MS);
        self.opacity = 1.0;
        self.surface = Some(surf.clone());
        Ok(Some(surf))
    }

    /// Advances fade-out opacity and hides once expired.
    pub fn update(&mut self, now_ms: u64) {
        if self.pose.is_none() {
            return;
        }
        if now_ms >= self.until_ms {
            self.hide();
        } else {
            let left_ms = self.until_ms - now_ms;
            self.opacity = (left_ms as f32 / CAPTION_FADE_MS as f32).min(1.0);
        }
    }

    pub fn hide(&mut self) {
        self.pose = None;
        self.surface = None;
        self.opacity = 0.0;
        self.until_ms = 0;
    }
}

/// Renders a caption surface and returns its physical size `(width_m, height_m)`.
pub fn render_caption_panel(text: &str, em: f32) -> Result<Option<(RenderedSurface, f32, f32)>> {
    let mut lines = wrap_label(
        text,
        |s| measure_text(s, em, FontWeight::Regular),
        em * CAPTION_MAX_WIDTH_EM,
    );
    if lines.is_empty() {
        return Ok(None);
    }
    if lines.len() > CAPTION_MAX_LINES {
        lines.truncate(CAPTION_MAX_LINES);
        lines[CAPTION_MAX_LINES - 1].push_str(" …");
    }
    let pad = em * 0.7;
    let line_height = em * 1.3;
    let max_line_w = lines
        .iter()
        .map(|s| measure_text(s, em, FontWeight::Regular))
        .fold(0.0f32, f32::max);
    let w = (max_line_w + pad * 2.0).ceil().max(1.0) as u32;
    let h = (lines.len() as f32 * line_height + pad * 1.4).ceil().max(1.0) as u32;

    let mut c = Canvas::new(w, h)?;
    c.fill_rounded_rect(
        Rect::new(0.0, 0.0, w as f32, h as f32),
        em * 0.5,
        UiColor::rgba(11, 22, 38, 219),
    );
    for (i, line) in lines.iter().enumerate() {
        c.draw_text(
            line,
            w as f32 * 0.5,
            pad * 0.7 + (i as f32 + 0.5) * line_height,
            em,
            FontWeight::Regular,
            UiColor::from_hex(0xeaf3fc, 255),
            TextAlign::Center,
            TextBaseline::Middle,
        );
    }
    let mut hash = ContentHash::new();
    hash.write_str(text);
    hash.write_f32(em);
    let metres = CAPTION_TEXT_HEIGHT_M / em;
    Ok(Some((
        RenderedSurface {
            width: w,
            height: h,
            rgba8: c.into_rgba8(),
            content_hash: hash.finish(),
        },
        w as f32 * metres,
        h as f32 * metres,
    )))
}

// --- Talk indicator ---

const TALK_DISTANCE_M: f32 = 0.9;
const TALK_BELOW_EYES_M: f32 = 0.3;
pub const TALK_HEIGHT_M: f32 = 0.045;
pub const TALK_CANVAS_W: u32 = 512;
pub const TALK_CANVAS_H: u32 = 72;
pub const TALK_WIDTH_M: f32 = TALK_HEIGHT_M * (TALK_CANVAS_W as f32 / TALK_CANVAS_H as f32);
const TALK_FOLLOW_RATE: f32 = 6.0;

/// Head-following strip indicating push-to-talk speech to the agent (`web/src/world/talkIndicator.ts`).
#[derive(Clone, Debug, Default)]
pub struct TalkIndicatorState {
    visible: bool,
    position: Vec3,
    quaternion: glam::Quat,
    text: Option<String>,
    live: bool,
}

impl TalkIndicatorState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn visible(&self) -> bool {
        self.visible
    }

    pub fn text(&self) -> Option<&str> {
        self.text.as_deref()
    }

    pub fn is_live(&self) -> bool {
        self.live
    }

    pub fn pose(&self) -> Option<PanelPose> {
        self.visible.then_some(PanelPose {
            position: self.position,
            quaternion: self.quaternion,
            width_m: TALK_WIDTH_M,
            height_m: TALK_HEIGHT_M,
        })
    }

    /// Updates pose and returns a newly rendered RGBA8 surface when `(text, live)` changes.
    /// Passing `text: None` hides the indicator.
    pub fn update(
        &mut self,
        text: Option<&str>,
        live: bool,
        dt_sec: f32,
        head_pos: Vec3,
        head_forward: Vec3,
    ) -> Result<Option<RenderedSurface>> {
        let Some(label) = text else {
            self.visible = false;
            return Ok(None);
        };
        let appearing = !self.visible;
        let flat = head_forward.x.hypot(head_forward.z);
        let (fx, fz) = if flat > 1e-3 {
            (head_forward.x / flat, head_forward.z / flat)
        } else {
            (0.0, -1.0)
        };
        let target = Vec3::new(
            head_pos.x + fx * TALK_DISTANCE_M,
            head_pos.y - TALK_BELOW_EYES_M,
            head_pos.z + fz * TALK_DISTANCE_M,
        );
        let t = if appearing {
            1.0
        } else {
            1.0 - (-TALK_FOLLOW_RATE * dt_sec.max(0.0)).exp()
        };
        self.position = self.position.lerp(target, t);
        self.quaternion = look_at_panel_quat(head_pos, self.position, Vec3::Y);
        self.visible = true;

        if self.text.as_deref() == Some(label) && self.live == live {
            return Ok(None);
        }
        self.text = Some(label.to_string());
        self.live = live;
        let rgba8 = render_talk_indicator(label, live)?;
        let mut h = ContentHash::new();
        h.write_str(label);
        h.write_bool(live);
        Ok(Some(RenderedSurface {
            width: TALK_CANVAS_W,
            height: TALK_CANVAS_H,
            rgba8,
            content_hash: h.finish(),
        }))
    }
}

/// Renders the `512x72` pill with a red live mic dot (`#f87171`) or muted slate dot (`#64748b`).
pub fn render_talk_indicator(text: &str, live: bool) -> Result<Vec<u8>> {
    let mut c = Canvas::new(TALK_CANVAS_W, TALK_CANVAS_H)?;
    c.fill_pill(
        Rect::new(0.0, 0.0, TALK_CANVAS_W as f32, TALK_CANVAS_H as f32),
        UiColor::rgba(11, 22, 38, 219),
    );
    let r = TALK_CANVAS_H as f32 * 0.5;
    c.fill_circle(
        r,
        r,
        13.0,
        UiColor::from_hex(if live { 0xf87171 } else { 0x64748b }, 255),
    );
    c.draw_text_max_width(
        text,
        TALK_CANVAS_H as f32 * 0.9,
        r + 1.0,
        32.0,
        TALK_CANVAS_W as f32 - TALK_CANVAS_H as f32 * 1.3,
        FontWeight::Regular,
        UiColor::from_hex(0xeaf3fc, 255),
        TextAlign::Left,
        TextBaseline::Middle,
    );
    Ok(c.into_rgba8())
}

// --- World entity label ---

const ENTITY_LABEL_MAX_WIDTH_EM: f32 = 18.0;
const ENTITY_LABEL_EM_PX: f32 = 40.0;

#[derive(Clone, Debug, PartialEq)]
pub struct EntityLabelSurface {
    pub width: u32,
    pub height: u32,
    pub width_m: f32,
    pub height_m: f32,
    pub rgba8: Vec<u8>,
}

/// Renders a rounded pill label for a world entity matching `WorldView::makeLabel`.
/// Uses `em = 40` (Steam Frame profile). Returns `Ok(None)` when `text` is blank.
pub fn render_entity_label(
    text: &str,
    size_m: f32,
    color_hex: &str,
) -> Result<Option<EntityLabelSurface>> {
    render_entity_label_with_em(text, size_m, color_hex, ENTITY_LABEL_EM_PX)
}

pub fn render_entity_label_with_em(
    text: &str,
    size_m: f32,
    color_hex: &str,
    em: f32,
) -> Result<Option<EntityLabelSurface>> {
    if text.trim().is_empty() || em <= 0.0 {
        return Ok(None);
    }
    let color = UiColor::from_css_hex(color_hex).unwrap_or(UiColor::from_hex(0xeaf3fc, 255));
    let lines = wrap_label(
        text,
        |s| measure_text(s, em, FontWeight::Bold),
        em * ENTITY_LABEL_MAX_WIDTH_EM,
    );
    if lines.is_empty() {
        return Ok(None);
    }
    let pad = em * 0.4;
    let line_height = em * 1.25;
    let max_line_w = lines
        .iter()
        .map(|s| measure_text(s, em, FontWeight::Bold))
        .fold(0.0f32, f32::max);
    let w = (max_line_w + pad * 2.0).ceil().max(1.0) as u32;
    let h = (lines.len() as f32 * line_height + pad).ceil().max(1.0) as u32;

    let mut c = Canvas::new(w, h)?;
    c.fill_rounded_rect(
        Rect::new(0.0, 0.0, w as f32, h as f32),
        em * 0.3,
        UiColor::rgba(11, 22, 38, 184),
    );
    for (i, line) in lines.iter().enumerate() {
        c.draw_text(
            line,
            w as f32 * 0.5,
            pad * 0.5 + (i as f32 + 0.5) * line_height,
            em,
            FontWeight::Bold,
            color,
            TextAlign::Center,
            TextBaseline::Middle,
        );
    }
    let metres = size_m / em;
    Ok(Some(EntityLabelSurface {
        width: w,
        height: h,
        width_m: w as f32 * metres,
        height_m: h as f32 * metres,
        rgba8: c.into_rgba8(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nameplate_renders_muted_and_speaking_states() {
        let k1 = NameplateKey::new("Alice", false, false);
        let k2 = NameplateKey::new("Alice", true, false);
        let k3 = NameplateKey::new("Alice", false, true);
        assert_ne!(k1.hash(), k2.hash());
        assert_ne!(k1.hash(), k3.hash());

        let quiet = render_nameplate("Alice", true, false).unwrap();
        let loud = render_nameplate("Alice", false, true).unwrap();
        assert_eq!(quiet.len(), (NAMEPLATE_W * NAMEPLATE_H * 4) as usize);
        assert_eq!(loud.len(), quiet.len());
        // Top border center pixel (256, 12) should be green-dominant when speaking.
        let i = (12 * NAMEPLATE_W + 256) as usize * 4;
        assert!(loud[i + 1] > loud[i] && loud[i + 1] > loud[i + 2]);
        assert!(quiet[i] > quiet[i + 1]);
    }

    #[test]
    fn caption_panel_anchors_and_fades_over_lifetime() {
        let mut cap = CaptionPanelState::new();
        let surf = cap
            .show(
                "Spawning a glowing torus over the table.",
                Vec3::new(0.0, 1.6, 0.0),
                Vec3::new(0.0, -0.8, -0.6).normalize(),
                1000,
            )
            .unwrap()
            .unwrap();
        assert!(surf.width > 0 && surf.height > 0);
        let pose = cap.pose().unwrap();
        // Horizontal distance stays 1.2 m even when looking sharply downward.
        assert!((pose.position.x.hypot(pose.position.z) - CAPTION_DISTANCE_M).abs() < 1e-3);
        assert!((pose.position.y - (1.6 - CAPTION_BELOW_EYES_M)).abs() < 1e-3);

        cap.update(1000 + CAPTION_MS - 300);
        assert!(cap.visible());
        assert!((cap.opacity() - 0.5).abs() < 1e-3);
        cap.update(1000 + CAPTION_MS);
        assert!(!cap.visible());
    }

    #[test]
    fn talk_indicator_re_renders_only_when_text_or_live_changes() {
        let mut ind = TalkIndicatorState::new();
        let head = Vec3::new(0.0, 1.6, 0.0);
        let first = ind.update(Some("Listening…"), true, 0.016, head, Vec3::NEG_Z).unwrap();
        assert!(first.is_some());
        assert!(ind.visible());
        assert!(ind.is_live());
        // Same text and live state -> no re-render.
        assert!(ind.update(Some("Listening…"), true, 0.016, head, Vec3::NEG_Z).unwrap().is_none());
        // Toggling live state triggers re-render.
        let muted_surf = ind.update(Some("Listening…"), false, 0.016, head, Vec3::NEG_Z).unwrap();
        assert!(muted_surf.is_some());
        // Passing None hides.
        assert!(ind.update(None, false, 0.016, head, Vec3::NEG_Z).unwrap().is_none());
        assert!(!ind.visible());
    }

    #[test]
    fn entity_label_respects_size_and_color_and_skips_blank() {
        assert!(render_entity_label("   ", 0.08, "#ffffff").unwrap().is_none());
        let lbl = render_entity_label("Score: 42", 0.12, "#ffaa00").unwrap().unwrap();
        assert!(lbl.width > 0 && lbl.height > 0);
        assert!((lbl.height_m - lbl.height as f32 * (0.12 / ENTITY_LABEL_EM_PX)).abs() < 1e-5);
    }
}
