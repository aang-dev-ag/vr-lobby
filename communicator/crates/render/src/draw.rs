//! Shared drawing: fonts, text, rounded boxes, cards, the segmented pill and the pixel conversion for OpenVR.

use cairo::{Context, FontFace, FontSlant, FontWeight, ImageSurface, LineCap, LineJoin};
use std::f64::consts::PI;

use crate::theme::{self, Color};

/// The regular and bold faces, loaded once.
pub struct Fonts {
    // The library must outlive the faces.
    library: Option<freetype::Library>,
    pub regular: FontFace,
    pub bold: FontFace,
    paths: (String, String),
}

/// SteamOS's own interface font: one variable file, with the arrows and signs the panel and the tab draw.
pub const DEFAULT_FONT: &str = "/usr/share/fonts/Adwaita/AdwaitaSans-Regular.ttf";
pub const DEFAULT_BOLD_FONT: &str = DEFAULT_FONT;

fn face(library: Option<&freetype::Library>, path: &str, weight: FontWeight) -> FontFace {
    let loaded = library.and_then(|l| open(l, path, weight)).and_then(|f| FontFace::create_from_ft(&f).ok());
    loaded.unwrap_or_else(|| {
        log::warn!("can't read the font {path}, asking for a sans font instead");
        FontFace::toy_create("sans-serif", FontSlant::Normal, weight).expect("cairo has a fallback font")
    })
}

/// The file's first face; for bold, a variable font's instance named "Bold" where it has one.
fn open(library: &freetype::Library, path: &str, weight: FontWeight) -> Option<freetype::Face> {
    let first = library.new_face(path, 0).ok()?;
    if weight != FontWeight::Bold || first.style_name().as_deref() == Some("Bold") {
        return Some(first);
    }
    // FreeType counts named instances from 1, in the upper half of the face index.
    let bold = (1..)
        .map_while(|instance| library.new_face(path, instance << 16).ok())
        .find(|face| face.style_name().as_deref() == Some("Bold"));
    Some(bold.unwrap_or(first))
}

impl Fonts {
    pub fn load(regular_path: &str, bold_path: &str) -> Self {
        let library = freetype::Library::init().ok();
        Self {
            regular: face(library.as_ref(), regular_path, FontWeight::Normal),
            bold: face(library.as_ref(), bold_path, FontWeight::Bold),
            paths: (regular_path.into(), bold_path.into()),
            library,
        }
    }

    /// Reloads only when a path changed.
    pub fn reload(&mut self, regular_path: &str, bold_path: &str) {
        if (self.paths.0.as_str(), self.paths.1.as_str()) != (regular_path, bold_path) {
            self.regular = face(self.library.as_ref(), regular_path, FontWeight::Normal);
            self.bold = face(self.library.as_ref(), bold_path, FontWeight::Bold);
            self.paths = (regular_path.into(), bold_path.into());
        }
    }
}

impl Default for Fonts {
    fn default() -> Self {
        Self::load(DEFAULT_FONT, DEFAULT_BOLD_FONT)
    }
}

/// VR pixels have no fixed subpixel order, so no subpixel antialiasing.
pub fn set_font_options(cr: &Context) {
    if let Ok(mut options) = cairo::FontOptions::new() {
        options.set_antialias(cairo::Antialias::Gray);
        options.set_hint_style(cairo::HintStyle::Slight);
        cr.set_font_options(&options);
    }
}

/// cairo and the fonts. Drawing errors leave cairo in an error state it reports at the surface, so they are not
/// handled one by one.
pub struct Pen<'a> {
    pub cr: &'a Context,
    pub fonts: &'a Fonts,
}

impl Pen<'_> {
    pub fn color(&self, c: Color) {
        self.cr.set_source_rgb(c.r, c.g, c.b);
    }

    pub fn color_a(&self, c: Color, alpha: f64) {
        self.cr.set_source_rgba(c.r, c.g, c.b, alpha);
    }

    pub fn fill(&self) {
        let _ = self.cr.fill();
    }

    pub fn stroke(&self) {
        let _ = self.cr.stroke();
    }

    pub fn save(&self) {
        let _ = self.cr.save();
    }

    pub fn restore(&self) {
        let _ = self.cr.restore();
    }

    fn use_font(&self, size: f64, bold: bool) {
        self.cr.set_font_face(if bold { &self.fonts.bold } else { &self.fonts.regular });
        self.cr.set_font_size(size);
    }

    fn advance(&self, text: &str, size: f64, bold: bool) -> f64 {
        self.use_font(size, bold);
        self.cr.text_extents(text).map_or(0.0, |e| e.x_advance())
    }

    pub fn measure(&self, text: &str, size: f64) -> f64 {
        self.advance(text, size, false)
    }

    pub fn measure_bold(&self, text: &str, size: f64) -> f64 {
        self.advance(text, size, true)
    }

    pub fn measure_in(&self, text: &str, size: f64, bold: bool) -> f64 {
        self.advance(text, size, bold)
    }

    /// Left-aligned at `x` on the baseline `y`. Returns the width.
    fn put(&self, x: f64, y: f64, text: &str, size: f64, c: Color, bold: bool) -> f64 {
        self.color(c);
        self.use_font(size, bold);
        self.cr.move_to(x, y);
        // A NUL would end the string early and cairo refuses it.
        let _ = self.cr.show_text(&text.replace('\0', ""));
        self.cr.current_point().map_or(0.0, |(end, _)| end - x)
    }

    pub fn text(&self, x: f64, y: f64, text: &str, size: f64, c: Color) -> f64 {
        self.put(x, y, text, size, c, false)
    }

    pub fn bold(&self, x: f64, y: f64, text: &str, size: f64, c: Color) -> f64 {
        self.put(x, y, text, size, c, true)
    }

    pub fn text_in(&self, x: f64, y: f64, text: &str, size: f64, c: Color, bold: bool) -> f64 {
        self.put(x, y, text, size, c, bold)
    }

    /// Right-aligned: ends at `right`.
    pub fn right(&self, right: f64, y: f64, text: &str, size: f64, c: Color) -> f64 {
        let width = self.advance(text, size, false);
        self.put(right - width, y, text, size, c, false);
        width
    }

    pub fn right_bold(&self, right: f64, y: f64, text: &str, size: f64, c: Color) -> f64 {
        let width = self.advance(text, size, true);
        self.put(right - width, y, text, size, c, true);
        width
    }

    pub fn centered(&self, cx: f64, y: f64, text: &str, size: f64, c: Color, bold: bool) {
        let width = self.advance(text, size, bold);
        self.put(cx - width / 2.0, y, text, size, c, bold);
    }

    pub fn rounded_rect(&self, x: f64, y: f64, w: f64, h: f64, r: f64) {
        self.cr.new_sub_path();
        self.cr.arc(x + w - r, y + r, r, -PI / 2.0, 0.0);
        self.cr.arc(x + w - r, y + h - r, r, 0.0, PI / 2.0);
        self.cr.arc(x + r, y + h - r, r, PI / 2.0, PI);
        self.cr.arc(x + r, y + r, r, PI, 1.5 * PI);
        self.cr.close_path();
    }

    pub fn fill_rounded(&self, x: f64, y: f64, w: f64, h: f64, r: f64, c: Color) {
        self.color(c);
        self.rounded_rect(x, y, w, h, r);
        self.fill();
    }

    pub fn stroke_rounded(&self, x: f64, y: f64, w: f64, h: f64, r: f64, c: Color, width: f64) {
        self.color(c);
        self.cr.set_line_width(width);
        let r = (r - width / 2.0).max(0.0);
        self.rounded_rect(x + width / 2.0, y + width / 2.0, w - width, h - width, r);
        self.stroke();
    }

    /// The small legend dot.
    pub fn dot(&self, x: f64, y: f64, c: Color) {
        self.disc(x, y, 4.0, c);
    }

    pub fn disc(&self, cx: f64, cy: f64, r: f64, c: Color) {
        self.color(c);
        self.cr.new_sub_path();
        self.cr.arc(cx, cy, r, 0.0, 2.0 * PI);
        self.fill();
    }

    /// A card: stacked shadows, the fill, a border if `border_width` > 0, and a light top edge.
    pub fn card(&self, x: f64, y: f64, w: f64, h: f64, r: f64, fill: Color, border: Color, border_width: f64) {
        self.cr.set_source_rgba(0.0, 0.0, 0.0, 0.22);
        self.rounded_rect(x - 2.0, y + 5.0, w + 4.0, h + 4.0, r + 2.0);
        self.fill();
        self.cr.set_source_rgba(0.0, 0.0, 0.0, 0.30);
        self.rounded_rect(x, y + 2.0, w, h + 1.0, r);
        self.fill();
        self.fill_rounded(x, y, w, h, r, fill);
        if border_width > 0.0 {
            self.stroke_rounded(x, y, w, h, r, border, border_width);
        }
        self.cr.set_source_rgba(1.0, 1.0, 1.0, 0.07);
        self.cr.set_line_width(1.0);
        let inset = border_width + 0.5;
        self.cr.move_to(x + r, y + inset);
        self.cr.line_to(x + w - r, y + inset);
        self.stroke();
    }

    /// A tick drawn with lines, whatever the font has.
    pub fn check(&self, cx: f64, cy: f64, s: f64, c: Color) {
        self.color(c);
        self.cr.set_line_width(s * 0.16);
        self.cr.set_line_cap(LineCap::Round);
        self.cr.set_line_join(LineJoin::Round);
        self.cr.move_to(cx - s * 0.36, cy + s * 0.02);
        self.cr.line_to(cx - s * 0.10, cy + s * 0.28);
        self.cr.line_to(cx + s * 0.38, cy - s * 0.26);
        self.stroke();
    }

    /// The largest size from `size` down to `min_size` at which the text fits.
    pub fn fit_size(&self, text: &str, mut size: f64, min_size: f64, max_width: f64, bold: bool) -> f64 {
        while size > min_size && self.advance(text, size, bold) > max_width {
            size -= 1.0;
        }
        size
    }

    /// Cut to fit, ending in "..", one whole character at a time.
    pub fn ellipsize(&self, text: &str, size: f64, max_width: f64, bold: bool) -> String {
        if self.advance(text, size, bold) <= max_width {
            return text.into();
        }
        let mut cut = text.to_string();
        while cut.pop().is_some() && !cut.is_empty() {
            let candidate = format!("{cut}..");
            if self.advance(&candidate, size, bold) <= max_width {
                return candidate;
            }
        }
        "..".into()
    }

    /// The dashboard's segmented pill: the parts split the width evenly, the selected one filled with a tick.
    /// `parts` is (label, pressed, hovered); an unusable pill is faded and has no border.
    pub fn segmented_pill(
        &self,
        (x, y, w, h): (f64, f64, f64, f64),
        parts: &[(&str, bool, bool)],
        selected: Option<usize>,
        usable: bool,
        size: f64,
    ) {
        if parts.is_empty() {
            return;
        }
        let r = h / 2.0;
        self.fill_rounded(x, y, w, h, r, theme::CONTROL);
        if usable {
            self.stroke_rounded(x, y, w, h, r, theme::BORDER, 2.0);
        }
        let inset = 5.0;
        let part = (w - inset * 2.0) / parts.len() as f64;
        for (i, &(label, pressed, hovered)) in parts.iter().enumerate() {
            let (sx, sy, sh) = (x + inset + part * i as f64, y + inset, h - inset * 2.0);
            let (pressed, hovered) = (usable && pressed, usable && hovered);
            let chosen = selected == Some(i);
            if chosen {
                let fill = if pressed { theme::ACCENT_PRESSED } else { theme::ACCENT };
                self.color_a(fill, if usable { 1.0 } else { 0.35 });
                self.rounded_rect(sx, sy, part, sh, sh / 2.0);
                self.fill();
            } else if pressed || hovered {
                self.fill_rounded(sx, sy, part, sh, sh / 2.0, theme::CONTROL_HOVER);
            }
            let color = match (usable, chosen) {
                (false, _) => theme::TEXT_DISABLED,
                (true, true) => theme::ON_ACCENT,
                (true, false) => theme::TEXT,
            };
            let check_w = if chosen { size * 0.9 } else { 0.0 };
            let label_size = self.fit_size(label, size, size * 0.7, part - 20.0 - check_w, chosen);
            let tx = sx + (part - self.advance(label, label_size, chosen) - check_w) / 2.0;
            if chosen {
                let tick = if usable { theme::ON_ACCENT } else { theme::TEXT_DISABLED };
                self.check(tx + check_w * 0.4, sy + sh / 2.0, size * 0.72, tick);
            }
            self.put(tx + check_w, center_baseline(sy, sh, label_size), label, label_size, color, chosen);
        }
    }
}

/// The baseline that centres text of `size` in a band.
pub fn center_baseline(top: f64, h: f64, size: f64) -> f64 {
    top + h / 2.0 + size * 0.36
}

/// cairo's premultiplied ARGB to the straight-alpha RGBA OpenVR takes.
pub fn to_rgba(surface: &mut ImageSurface, out: &mut Vec<u8>) {
    surface.flush();
    let (width, height) = (surface.width() as usize, surface.height() as usize);
    let stride = surface.stride() as usize;
    out.clear();
    out.resize(width * height * 4, 0);
    let Ok(data) = surface.data() else {
        log::error!("the panel's pixels are still borrowed");
        return;
    };
    for (row, dst) in data.chunks_exact(stride).zip(out.chunks_exact_mut(width * 4)) {
        for (src, dst) in row.as_chunks::<4>().0.iter().zip(dst.as_chunks_mut::<4>().0) {
            let p = u32::from_ne_bytes(*src);
            let a = p >> 24;
            let straight = |c: u32| match a {
                0 => 0,
                255 => c as u8,
                _ => ((c * 255 + a / 2) / a).min(255) as u8,
            };
            *dst = [straight((p >> 16) & 255), straight((p >> 8) & 255), straight(p & 255), a as u8];
        }
    }
}
