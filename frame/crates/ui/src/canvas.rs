//! Crisp 2D RGBA8 vector and anti-aliased TrueType text canvas backed by `tiny-skia`,
//! `fontdue`, embedded DejaVu Sans fonts, and `qrcode`.

use std::sync::OnceLock;

use anyhow::{anyhow, Result};
use fontdue::{Font, FontSettings};
use qrcode::{Color as QrColor, QrCode};
use serde::{Deserialize, Serialize};
use tiny_skia::{
    Color, FillRule, FilterQuality, GradientStop, LineCap, LineJoin, LinearGradient, Mask, Paint,
    Path, PathBuilder, Pixmap, PixmapPaint, Point, PremultipliedColorU8, SpreadMode, Stroke,
    Transform,
};

static FONT_REGULAR: OnceLock<Font> = OnceLock::new();
static FONT_BOLD: OnceLock<Font> = OnceLock::new();

fn font_regular() -> &'static Font {
    FONT_REGULAR.get_or_init(|| {
        Font::from_bytes(dejavu::sans::regular(), FontSettings::default())
            .expect("embedded DejaVu Sans Regular TTF must parse")
    })
}

fn font_bold() -> &'static Font {
    FONT_BOLD.get_or_init(|| {
        Font::from_bytes(dejavu::sans::bold(), FontSettings::default())
            .expect("embedded DejaVu Sans Bold TTF must parse")
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FontWeight {
    Regular,
    Bold,
}

impl FontWeight {
    fn font(self) -> &'static Font {
        match self {
            Self::Regular => font_regular(),
            Self::Bold => font_bold(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextAlign {
    Left,
    Center,
    Right,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextBaseline {
    Top,
    Middle,
    Baseline,
}

/// Straight (unpremultiplied) sRGBA color.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct UiColor {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

impl UiColor {
    pub const TRANSPARENT: Self = Self::rgba(0, 0, 0, 0);
    pub const WHITE: Self = Self::rgb(255, 255, 255);
    pub const BLACK: Self = Self::rgb(0, 0, 0);

    pub const fn rgba(r: u8, g: u8, b: u8, a: u8) -> Self {
        Self { r, g, b, a }
    }

    pub const fn rgb(r: u8, g: u8, b: u8) -> Self {
        Self { r, g, b, a: 255 }
    }

    pub const fn from_hex(hex: u32, a: u8) -> Self {
        Self {
            r: ((hex >> 16) & 0xff) as u8,
            g: ((hex >> 8) & 0xff) as u8,
            b: (hex & 0xff) as u8,
            a,
        }
    }

    /// Parses `#rgb`, `#rgba`, `#rrggbb`, or `#rrggbbaa`.
    pub fn from_css_hex(s: &str) -> Option<Self> {
        let hex = s.trim().strip_prefix('#')?;
        match hex.len() {
            3 => {
                let r = u8::from_str_radix(&hex[0..1], 16).ok()?;
                let g = u8::from_str_radix(&hex[1..2], 16).ok()?;
                let b = u8::from_str_radix(&hex[2..3], 16).ok()?;
                Some(Self::rgb(r * 17, g * 17, b * 17))
            }
            4 => {
                let r = u8::from_str_radix(&hex[0..1], 16).ok()?;
                let g = u8::from_str_radix(&hex[1..2], 16).ok()?;
                let b = u8::from_str_radix(&hex[2..3], 16).ok()?;
                let a = u8::from_str_radix(&hex[3..4], 16).ok()?;
                Some(Self::rgba(r * 17, g * 17, b * 17, a * 17))
            }
            6 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
                let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
                Some(Self::rgb(r, g, b))
            }
            8 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
                let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
                let a = u8::from_str_radix(&hex[6..8], 16).ok()?;
                Some(Self::rgba(r, g, b, a))
            }
            _ => None,
        }
    }

    pub const fn with_alpha(self, a: u8) -> Self {
        Self { a, ..self }
    }

    pub fn to_tiny_skia(self) -> Color {
        Color::from_rgba8(self.r, self.g, self.b, self.a)
    }
}

/// Axis-aligned pixel rectangle.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Rect {
    pub const fn new(x: f32, y: f32, w: f32, h: f32) -> Self {
        Self { x, y, w, h }
    }

    pub fn contains(&self, px: f32, py: f32) -> bool {
        px >= self.x && px < self.x + self.w && py >= self.y && py < self.y + self.h
    }

    pub fn center(&self) -> (f32, f32) {
        (self.x + self.w * 0.5, self.y + self.h * 0.5)
    }

    pub fn inset(&self, dx: f32, dy: f32) -> Self {
        Self {
            x: self.x + dx,
            y: self.y + dy,
            w: (self.w - 2.0 * dx).max(0.0),
            h: (self.h - 2.0 * dy).max(0.0),
        }
    }
}

/// Rendered straight RGBA8 surface ready to upload to a GPU texture.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RenderedSurface {
    pub width: u32,
    pub height: u32,
    /// Straight (unpremultiplied) sRGBA pixels, row-major top-to-bottom.
    pub rgba8: Vec<u8>,
    pub content_hash: u64,
}

/// Deterministic 64-bit FNV-1a hasher for dirty tracking UI textures.
#[derive(Clone, Copy, Debug)]
pub struct ContentHash(u64);

impl Default for ContentHash {
    fn default() -> Self {
        Self::new()
    }
}

impl ContentHash {
    const OFFSET_BASIS: u64 = 0xcbf29ce484222325;
    const PRIME: u64 = 0x100000001b3;

    pub const fn new() -> Self {
        Self(Self::OFFSET_BASIS)
    }

    pub fn write_bytes(&mut self, bytes: &[u8]) {
        let mut h = self.0;
        for &b in bytes {
            h ^= u64::from(b);
            h = h.wrapping_mul(Self::PRIME);
        }
        self.0 = h;
    }

    pub fn write_str(&mut self, s: &str) {
        self.write_u64(s.len() as u64);
        self.write_bytes(s.as_bytes());
    }

    pub fn write_bool(&mut self, v: bool) {
        self.write_bytes(&[u8::from(v)]);
    }

    pub fn write_u32(&mut self, v: u32) {
        self.write_bytes(&v.to_le_bytes());
    }

    pub fn write_u64(&mut self, v: u64) {
        self.write_bytes(&v.to_le_bytes());
    }

    pub fn write_f32(&mut self, v: f32) {
        self.write_bytes(&v.to_bits().to_le_bytes());
    }

    pub const fn finish(self) -> u64 {
        self.0
    }
}

/// Tracks the last rendered content hash to avoid redundant CPU rasterization and GPU uploads.
#[derive(Clone, Copy, Debug, Default)]
pub struct DirtyTracker {
    last_hash: Option<u64>,
}

impl DirtyTracker {
    pub const fn new() -> Self {
        Self { last_hash: None }
    }

    pub fn invalidate(&mut self) {
        self.last_hash = None;
    }

    pub fn is_dirty(&self, hash: u64) -> bool {
        self.last_hash != Some(hash)
    }

    pub fn mark_clean(&mut self, hash: u64) {
        self.last_hash = Some(hash);
    }

    /// Returns `true` if `hash` differs from the previously recorded hash, updating it.
    pub fn check_and_update(&mut self, hash: u64) -> bool {
        if self.last_hash == Some(hash) {
            false
        } else {
            self.last_hash = Some(hash);
            true
        }
    }
}

/// Measures text width in pixels for the given font weight and size.
pub fn measure_text(text: &str, px: f32, weight: FontWeight) -> f32 {
    if text.is_empty() || px <= 0.0 {
        return 0.0;
    }
    let font = weight.font();
    let mut width = 0.0f32;
    let mut prev: Option<char> = None;
    for ch in text.chars() {
        if let Some(p) = prev {
            if let Some(k) = font.horizontal_kern(p, ch, px) {
                width += k;
            }
        }
        width += font.metrics(ch, px).advance_width;
        prev = Some(ch);
    }
    width
}

/// Breaks text at spaces and newlines; a single word wider than `max_width` is cut on char boundaries.
/// Exact port of `wrapLabel` in `web/src/world/worldView.ts`.
pub fn wrap_label(text: &str, measure: impl Fn(&str) -> f32, max_width: f32) -> Vec<String> {
    let mut lines = Vec::new();
    for paragraph in text.split('\n') {
        let mut line = String::new();
        for word in paragraph.split_whitespace() {
            let joined = if line.is_empty() {
                word.to_string()
            } else {
                format!("{line} {word}")
            };
            if measure(&joined) <= max_width {
                line = joined;
                continue;
            }
            if !line.is_empty() {
                lines.push(std::mem::take(&mut line));
            }
            let mut rest = word;
            while measure(rest) > max_width && rest.chars().count() > 1 {
                let chars: Vec<(usize, char)> = rest.char_indices().collect();
                let mut n = chars.len() - 1;
                while n > 1 {
                    let byte_end = chars[n].0;
                    if measure(&rest[..byte_end]) <= max_width {
                        break;
                    }
                    n -= 1;
                }
                let split = chars[n].0;
                lines.push(rest[..split].to_string());
                rest = &rest[split..];
            }
            line = rest.to_string();
        }
        if !line.is_empty() {
            lines.push(line);
        }
    }
    lines
}

/// Builds a rounded-rectangle vector path (cubic Bézier corners).
pub fn rounded_rect_path(rect: Rect, radius: f32) -> Option<Path> {
    if rect.w <= 0.0 || rect.h <= 0.0 {
        return None;
    }
    let r = radius.clamp(0.0, rect.w.min(rect.h) * 0.5);
    let mut pb = PathBuilder::new();
    if r <= 0.01 {
        let tr = tiny_skia::Rect::from_xywh(rect.x, rect.y, rect.w, rect.h)?;
        pb.push_rect(tr);
        return pb.finish();
    }
    // Classic circular-arc cubic Bézier factor: 4 * (sqrt(2) - 1) / 3.
    const K: f32 = 0.552_284_8;
    let c = r * K;
    let x0 = rect.x;
    let y0 = rect.y;
    let x1 = rect.x + rect.w;
    let y1 = rect.y + rect.h;

    pb.move_to(x0 + r, y0);
    pb.line_to(x1 - r, y0);
    pb.cubic_to(x1 - r + c, y0, x1, y0 + r - c, x1, y0 + r);
    pb.line_to(x1, y1 - r);
    pb.cubic_to(x1, y1 - r + c, x1 - r + c, y1, x1 - r, y1);
    pb.line_to(x0 + r, y1);
    pb.cubic_to(x0 + r - c, y1, x0, y1 - r + c, x0, y1 - r);
    pb.line_to(x0, y0 + r);
    pb.cubic_to(x0, y0 + r - c, x0 + r - c, y0, x0 + r, y0);
    pb.close();
    pb.finish()
}

/// CPU 2D vector and text canvas producing straight sRGBA8 buffers.
pub struct Canvas {
    pixmap: Pixmap,
}

impl Canvas {
    pub fn new(width: u32, height: u32) -> Result<Self> {
        let pixmap = Pixmap::new(width, height)
            .ok_or_else(|| anyhow!("invalid canvas dimensions {width}x{height}"))?;
        Ok(Self { pixmap })
    }

    pub fn width(&self) -> u32 {
        self.pixmap.width()
    }

    pub fn height(&self) -> u32 {
        self.pixmap.height()
    }

    pub fn clear(&mut self) {
        self.pixmap.fill(Color::TRANSPARENT);
    }

    pub fn fill_rect(&mut self, rect: Rect, color: UiColor) {
        self.fill_rounded_rect(rect, 0.0, color);
    }

    pub fn fill_rounded_rect(&mut self, rect: Rect, radius: f32, color: UiColor) {
        let Some(path) = rounded_rect_path(rect, radius) else {
            return;
        };
        let mut paint = Paint::default();
        paint.set_color(color.to_tiny_skia());
        paint.anti_alias = true;
        self.pixmap
            .fill_path(&path, &paint, FillRule::Winding, Transform::identity(), None);
    }

    pub fn fill_rounded_rect_masked(
        &mut self,
        rect: Rect,
        radius: f32,
        color: UiColor,
        mask: Option<&Mask>,
    ) {
        let Some(path) = rounded_rect_path(rect, radius) else {
            return;
        };
        let mut paint = Paint::default();
        paint.set_color(color.to_tiny_skia());
        paint.anti_alias = true;
        self.pixmap
            .fill_path(&path, &paint, FillRule::Winding, Transform::identity(), mask);
    }

    pub fn stroke_rounded_rect(&mut self, rect: Rect, radius: f32, color: UiColor, line_width: f32) {
        let Some(path) = rounded_rect_path(rect, radius) else {
            return;
        };
        let mut paint = Paint::default();
        paint.set_color(color.to_tiny_skia());
        paint.anti_alias = true;
        let stroke = Stroke {
            width: line_width,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            ..Stroke::default()
        };
        self.pixmap
            .stroke_path(&path, &paint, &stroke, Transform::identity(), None);
    }

    /// Draws a soft outer glow border around a rounded rectangle (approximates Canvas2D `shadowBlur`).
    pub fn stroke_glow_rounded_rect(
        &mut self,
        rect: Rect,
        radius: f32,
        border_color: UiColor,
        glow_color: UiColor,
        blur_radius: f32,
        border_width: f32,
    ) {
        let steps = 4;
        for i in (1..=steps).rev() {
            let frac = i as f32 / steps as f32;
            let width = border_width + blur_radius * 1.4 * frac;
            let alpha = ((glow_color.a as f32) * (1.0 - frac * 0.72) * 0.28)
                .round()
                .clamp(0.0, 255.0) as u8;
            self.stroke_rounded_rect(rect, radius, glow_color.with_alpha(alpha), width);
        }
        self.stroke_rounded_rect(rect, radius, border_color, border_width);
    }

    pub fn fill_pill(&mut self, rect: Rect, color: UiColor) {
        self.fill_rounded_rect(rect, rect.h * 0.5, color);
    }

    pub fn stroke_pill(&mut self, rect: Rect, color: UiColor, line_width: f32) {
        self.stroke_rounded_rect(rect, rect.h * 0.5, color, line_width);
    }

    pub fn fill_circle(&mut self, cx: f32, cy: f32, radius: f32, color: UiColor) {
        if radius <= 0.0 {
            return;
        }
        let Some(path) = PathBuilder::from_circle(cx, cy, radius) else {
            return;
        };
        let mut paint = Paint::default();
        paint.set_color(color.to_tiny_skia());
        paint.anti_alias = true;
        self.pixmap
            .fill_path(&path, &paint, FillRule::Winding, Transform::identity(), None);
    }

    pub fn stroke_circle(&mut self, cx: f32, cy: f32, radius: f32, color: UiColor, line_width: f32) {
        if radius <= 0.0 {
            return;
        }
        let Some(path) = PathBuilder::from_circle(cx, cy, radius) else {
            return;
        };
        let mut paint = Paint::default();
        paint.set_color(color.to_tiny_skia());
        paint.anti_alias = true;
        let stroke = Stroke {
            width: line_width,
            ..Stroke::default()
        };
        self.pixmap
            .stroke_path(&path, &paint, &stroke, Transform::identity(), None);
    }

    pub fn fill_linear_gradient_rect(
        &mut self,
        rect: Rect,
        start: (f32, f32),
        end: (f32, f32),
        stops: &[(f32, UiColor)],
        mask: Option<&Mask>,
    ) {
        let Some(tr) = tiny_skia::Rect::from_xywh(rect.x, rect.y, rect.w, rect.h) else {
            return;
        };
        let gs: Vec<GradientStop> = stops
            .iter()
            .map(|(pos, c)| GradientStop::new(*pos, c.to_tiny_skia()))
            .collect();
        let Some(shader) = LinearGradient::new(
            Point::from_xy(start.0, start.1),
            Point::from_xy(end.0, end.1),
            gs,
            SpreadMode::Pad,
            Transform::identity(),
        ) else {
            return;
        };
        let paint = Paint {
            shader,
            anti_alias: true,
            ..Paint::default()
        };
        self.pixmap
            .fill_rect(tr, &paint, Transform::identity(), mask);
    }

    /// Creates an anti-aliased alpha mask matching a rounded rectangle.
    pub fn make_rounded_rect_mask(&self, rect: Rect, radius: f32) -> Option<Mask> {
        let path = rounded_rect_path(rect, radius)?;
        let mut mask = Mask::new(self.width(), self.height())?;
        mask.fill_path(&path, FillRule::Winding, true, Transform::identity());
        Some(mask)
    }

    /// Draws straight RGBA8 pixels center-cropped to cover `dst` without stretching.
    pub fn draw_rgba_image_cover(
        &mut self,
        src_rgba8: &[u8],
        src_w: u32,
        src_h: u32,
        dst: Rect,
        mask: Option<&Mask>,
    ) {
        if src_w == 0 || src_h == 0 || dst.w <= 0.0 || dst.h <= 0.0 {
            return;
        }
        let expected = (src_w as usize) * (src_h as usize) * 4;
        if src_rgba8.len() < expected {
            return;
        }
        let Some(mut src_pixmap) = Pixmap::new(src_w, src_h) else {
            return;
        };
        let (chunks, _) = src_rgba8[..expected].as_chunks::<4>();
        for (out_px, &[cr, cg, cb, a]) in src_pixmap.pixels_mut().iter_mut().zip(chunks) {
            let af = a as f32 / 255.0;
            let r = (cr as f32 * af).round().clamp(0.0, a as f32) as u8;
            let g = (cg as f32 * af).round().clamp(0.0, a as f32) as u8;
            let b = (cb as f32 * af).round().clamp(0.0, a as f32) as u8;
            *out_px = PremultipliedColorU8::from_rgba(r, g, b, a)
                .unwrap_or(PremultipliedColorU8::TRANSPARENT);
        }

        // Compute cover scale and centered offset matching WristMenu thumbnail cropping.
        let scale = (dst.w / src_w as f32).max(dst.h / src_h as f32);
        let draw_w = src_w as f32 * scale;
        let draw_h = src_h as f32 * scale;
        let tx = dst.x + (dst.w - draw_w) * 0.5;
        let ty = dst.y + (dst.h - draw_h) * 0.5;
        let transform = Transform::from_scale(scale, scale).post_translate(tx, ty);
        let paint = PixmapPaint {
            opacity: 1.0,
            blend_mode: tiny_skia::BlendMode::SourceOver,
            quality: FilterQuality::Bilinear,
        };
        self.pixmap
            .draw_pixmap(0, 0, src_pixmap.as_ref(), &paint, transform, mask);
    }

    pub fn measure_text(&self, text: &str, px: f32, weight: FontWeight) -> f32 {
        measure_text(text, px, weight)
    }

    /// Draws anti-aliased TrueType text composited in premultiplied source-over space.
    #[allow(clippy::too_many_arguments)]
    pub fn draw_text(
        &mut self,
        text: &str,
        x: f32,
        y: f32,
        px: f32,
        weight: FontWeight,
        color: UiColor,
        align: TextAlign,
        baseline: TextBaseline,
    ) {
        if text.is_empty() || px <= 0.0 || color.a == 0 {
            return;
        }
        let font = weight.font();
        let total_w = measure_text(text, px, weight);
        let mut cursor_x = match align {
            TextAlign::Left => x,
            TextAlign::Center => x - total_w * 0.5,
            TextAlign::Right => x - total_w,
        };
        let baseline_y = if let Some(lm) = font.horizontal_line_metrics(px) {
            match baseline {
                TextBaseline::Top => y + lm.ascent,
                TextBaseline::Middle => y + (lm.ascent + lm.descent) * 0.5,
                TextBaseline::Baseline => y,
            }
        } else {
            y
        };

        let w = self.pixmap.width() as i32;
        let h = self.pixmap.height() as i32;
        let pixels = self.pixmap.pixels_mut();
        let base_a = color.a as f32 / 255.0;
        let base_r = color.r as f32 / 255.0;
        let base_g = color.g as f32 / 255.0;
        let base_b = color.b as f32 / 255.0;

        let mut prev: Option<char> = None;
        for ch in text.chars() {
            if let Some(p) = prev {
                if let Some(k) = font.horizontal_kern(p, ch, px) {
                    cursor_x += k;
                }
            }
            let (metrics, bitmap) = font.rasterize(ch, px);
            let gx0 = (cursor_x + metrics.xmin as f32).round() as i32;
            let gy0 = (baseline_y - metrics.height as f32 - metrics.ymin as f32).round() as i32;

            for row in 0..metrics.height {
                let dy = gy0 + row as i32;
                if dy < 0 || dy >= h {
                    continue;
                }
                let row_off = row * metrics.width;
                let dst_row = dy as usize * w as usize;
                for col in 0..metrics.width {
                    let dx = gx0 + col as i32;
                    if dx < 0 || dx >= w {
                        continue;
                    }
                    let cov = bitmap[row_off + col];
                    if cov == 0 {
                        continue;
                    }
                    let src_a = base_a * (cov as f32 / 255.0);
                    let inv_a = 1.0 - src_a;
                    let dst = pixels[dst_row + dx as usize];
                    let dr = dst.red() as f32 / 255.0;
                    let dg = dst.green() as f32 / 255.0;
                    let db = dst.blue() as f32 / 255.0;
                    let da = dst.alpha() as f32 / 255.0;

                    let out_a = (src_a + da * inv_a).clamp(0.0, 1.0);
                    let out_r = (base_r * src_a + dr * inv_a).clamp(0.0, out_a);
                    let out_g = (base_g * src_a + dg * inv_a).clamp(0.0, out_a);
                    let out_b = (base_b * src_a + db * inv_a).clamp(0.0, out_a);

                    let oa = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
                    let or = (out_r * 255.0).round().clamp(0.0, oa as f32) as u8;
                    let og = (out_g * 255.0).round().clamp(0.0, oa as f32) as u8;
                    let ob = (out_b * 255.0).round().clamp(0.0, oa as f32) as u8;
                    pixels[dst_row + dx as usize] = PremultipliedColorU8::from_rgba(or, og, ob, oa)
                        .unwrap_or(PremultipliedColorU8::TRANSPARENT);
                }
            }
            cursor_x += metrics.advance_width;
            prev = Some(ch);
        }
    }

    /// Draws text scaled down proportionally if wider than `max_width`, keeping glyphs crisp.
    #[allow(clippy::too_many_arguments)]
    pub fn draw_text_max_width(
        &mut self,
        text: &str,
        x: f32,
        y: f32,
        px: f32,
        max_width: f32,
        weight: FontWeight,
        color: UiColor,
        align: TextAlign,
        baseline: TextBaseline,
    ) {
        if text.is_empty() || max_width <= 0.0 {
            return;
        }
        let measured = measure_text(text, px, weight);
        let fit_px = if measured > max_width && measured > 0.0 {
            (px * (max_width / measured) * 0.99).max(8.0)
        } else {
            px
        };
        self.draw_text(text, x, y, fit_px, weight, color, align, baseline);
    }

    /// Encodes `data` into a crisp, integer-snapped scannable QR code inside `rect`.
    pub fn draw_qr_code(
        &mut self,
        data: &str,
        rect: Rect,
        quiet_modules: usize,
        fg: UiColor,
        bg: UiColor,
    ) -> Result<()> {
        let code = QrCode::new(data.as_bytes()).map_err(|e| anyhow!("QR encode failed: {e}"))?;
        let modules = code.width();
        let total = modules + quiet_modules * 2;
        if total == 0 || rect.w <= 0.0 || rect.h <= 0.0 {
            return Ok(());
        }
        let side = rect.w.min(rect.h);
        let cell = (side / total as f32).floor().max(1.0);
        let actual_side = cell * total as f32;
        let ox = (rect.x + (rect.w - actual_side) * 0.5).floor();
        let oy = (rect.y + (rect.h - actual_side) * 0.5).floor();

        self.fill_rounded_rect(
            Rect::new(ox, oy, actual_side, actual_side),
            cell.min(8.0),
            bg,
        );
        for my in 0..modules {
            for mx in 0..modules {
                if code[(mx, my)] == QrColor::Dark {
                    let rx = ox + (mx + quiet_modules) as f32 * cell;
                    let ry = oy + (my + quiet_modules) as f32 * cell;
                    self.fill_rect(Rect::new(rx, ry, cell, cell), fg);
                }
            }
        }
        Ok(())
    }

    /// Returns straight (unpremultiplied) sRGBA8 pixels, consuming the canvas.
    pub fn into_rgba8(self) -> Vec<u8> {
        self.pixmap.take_demultiplied()
    }

    /// Returns a cloned straight (unpremultiplied) sRGBA8 pixel buffer.
    pub fn to_rgba8(&self) -> Vec<u8> {
        self.pixmap.clone().take_demultiplied()
    }

    /// Exposes the underlying premultiplied RGBA8 buffer without copying.
    pub fn as_premultiplied_rgba8(&self) -> &[u8] {
        self.pixmap.data()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn css_hex_parses_rgb_rgba_and_short_forms() {
        assert_eq!(UiColor::from_css_hex("#abc"), Some(UiColor::rgb(0xaa, 0xbb, 0xcc)));
        assert_eq!(UiColor::from_css_hex("#eaf3fc"), Some(UiColor::rgb(0xea, 0xf3, 0xfc)));
        assert_eq!(UiColor::from_css_hex("#11223380"), Some(UiColor::rgba(0x11, 0x22, 0x33, 0x80)));
        assert_eq!(UiColor::from_css_hex("nope"), None);
    }

    #[test]
    fn wrap_label_wraps_words_newlines_and_long_tokens() {
        let lines = wrap_label("hello world\nsupercalifragilistic", |s| s.chars().count() as f32, 8.0);
        assert_eq!(lines, vec!["hello", "world", "supercal", "ifragili", "stic"]);
    }

    #[test]
    fn canvas_renders_shapes_gradients_text_and_qr() {
        let mut c = Canvas::new(256, 256).unwrap();
        c.fill_rounded_rect(Rect::new(8.0, 8.0, 240.0, 240.0), 20.0, UiColor::from_hex(0x0a121e, 240));
        c.fill_linear_gradient_rect(
            Rect::new(16.0, 16.0, 224.0, 40.0),
            (0.0, 16.0),
            (0.0, 56.0),
            &[
                (0.0, UiColor::from_hex(0x14296b, 255)),
                (1.0, UiColor::from_hex(0xe8c45a, 255)),
            ],
            None,
        );
        c.draw_text(
            "Hello VR",
            128.0,
            80.0,
            28.0,
            FontWeight::Bold,
            UiColor::from_hex(0xeaf3fc, 255),
            TextAlign::Center,
            TextBaseline::Middle,
        );
        c.draw_qr_code(
            "https://example.com/#invite=abc123",
            Rect::new(64.0, 112.0, 128.0, 128.0),
            2,
            UiColor::BLACK,
            UiColor::WHITE,
        )
        .unwrap();

        let rgba = c.into_rgba8();
        assert_eq!(rgba.len(), 256 * 256 * 4);
        // Corner outside rounded rect should stay transparent.
        assert_eq!(rgba[3], 0);
        // Center of QR code should have both dark and light pixels.
        let mut dark = 0usize;
        let mut light = 0usize;
        for y in 120..232 {
            for x in 72..184 {
                let i = (y * 256 + x) * 4;
                if rgba[i] < 32 {
                    dark += 1;
                } else if rgba[i] > 220 {
                    light += 1;
                }
            }
        }
        assert!(dark > 100 && light > 100, "expected QR modules dark={dark} light={light}");
    }

    #[test]
    fn dirty_tracker_detects_changes() {
        let mut d = DirtyTracker::new();
        let mut h1 = ContentHash::new();
        h1.write_str("alpha");
        let k1 = h1.finish();
        assert!(d.check_and_update(k1));
        assert!(!d.check_and_update(k1));
        let mut h2 = ContentHash::new();
        h2.write_str("beta");
        assert!(d.check_and_update(h2.finish()));
    }
}
