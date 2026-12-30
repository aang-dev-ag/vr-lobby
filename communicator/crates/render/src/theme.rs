//! Every colour in one place, and the WCAG 2.x contrast of the pairs the panel draws.

/// RGB in 0..1.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Color {
    pub r: f64,
    pub g: f64,
    pub b: f64,
}

/// From `0xRRGGBB`.
pub const fn hex(rgb: u32) -> Color {
    Color {
        r: ((rgb >> 16) & 0xFF) as f64 / 255.0,
        g: ((rgb >> 8) & 0xFF) as f64 / 255.0,
        b: (rgb & 0xFF) as f64 / 255.0,
    }
}

/// How `top` at `alpha` looks over the opaque `bottom`.
pub const fn blend(top: Color, bottom: Color, alpha: f64) -> Color {
    Color {
        r: top.r * alpha + bottom.r * (1.0 - alpha),
        g: top.g * alpha + bottom.g * (1.0 - alpha),
        b: top.b * alpha + bottom.b * (1.0 - alpha),
    }
}

/// The panel's ground and graph beds.
pub const BG: Color = hex(0x0d1117);
pub const CARD: Color = hex(0x161b22);
/// Buttons and pills.
pub const CONTROL: Color = hex(0x21262d);
pub const CONTROL_HOVER: Color = hex(0x30363d);
pub const TEXT: Color = hex(0xe6edf3);
pub const TEXT_MUTED: Color = hex(0x9198a1);
pub const TEXT_DISABLED: Color = hex(0x7d8590);
/// 3:1 or more against the ground (WCAG 1.4.11).
pub const BORDER: Color = hex(0x6e7681);
pub const ACCENT: Color = hex(0xe27dfd);
pub const ACCENT_PRESSED: Color = hex(0xc45fe0);
/// Text on a fill of the accent, yellow or red (white is only 2.4:1).
pub const ON_ACCENT: Color = hex(0x0d1117);
pub const ACCENT_TINT_ALPHA: f64 = 0.20;
/// Pink text on a card.
pub const ACCENT_TEXT: Color = hex(0xf0c4fa);
/// The GPU's colour.
pub const GPU: Color = hex(0x58a6ff);
pub const GPU_FILL_ALPHA: f64 = 0.22;
pub const GPU_FILL: Color = blend(GPU, BG, GPU_FILL_ALPHA);
/// Never colour alone: a dot or a word goes with these.
pub const SUCCESS: Color = hex(0x3fb950);
pub const SUCCESS_TINT: Color = blend(SUCCESS, BG, 0.15);
pub const WARN: Color = hex(0xd29922);
pub const DANGER: Color = hex(0xf85149);
pub const QUIT_FILL: Color = blend(DANGER, BG, 0.12);

fn channel(c: f64) -> f64 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

pub fn luminance(c: Color) -> f64 {
    0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b)
}

/// 1 to 21.
pub fn contrast(a: Color, b: Color) -> f64 {
    let (a, b) = (luminance(a), luminance(b));
    (a.max(b) + 0.05) / (a.min(b) + 0.05)
}

/// Text needs 4.5:1; borders, graph lines and disabled labels 3:1.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Contrast {
    Text,
    Ui,
    Disabled,
}

impl Contrast {
    pub fn required(self) -> f64 {
        if self == Contrast::Text {
            4.5
        } else {
            3.0
        }
    }
}

/// Where, foreground, background, kind.
pub const PAIRS: &[(&str, Color, Color, Contrast)] = &[
    ("panel: values on a card", TEXT, CARD, Contrast::Text),
    ("panel: headings and units on a card", TEXT_MUTED, CARD, Contrast::Text),
    ("panel: a yellow value", WARN, CARD, Contrast::Text),
    ("panel: a red value", DANGER, CARD, Contrast::Text),
    ("panel: the word GPU", GPU, CARD, Contrast::Text),
    ("panel: graph scale labels", TEXT_MUTED, BG, Contrast::Text),
    ("panel: throttled badge", ON_ACCENT, WARN, Contrast::Text),
    ("panel: thermal badge", ON_ACCENT, DANGER, Contrast::Text),
    ("panel: fps, power and CPU lines", ACCENT, BG, Contrast::Ui),
    ("panel: fps line over the GPU fill", ACCENT, GPU_FILL, Contrast::Ui),
    ("panel: GPU temperature line", GPU, BG, Contrast::Ui),
    ("panel: warn guide", WARN, BG, Contrast::Ui),
    ("panel: crit guide", DANGER, BG, Contrast::Ui),
    ("panel: target guide", TEXT_MUTED, BG, Contrast::Ui),
    ("panel: accent dot", ACCENT, CARD, Contrast::Ui),
    ("panel: GPU dot", GPU, CARD, Contrast::Ui),
    ("panel: Wi-Fi icon", TEXT, CARD, Contrast::Ui),
    ("panel: thermal frame", DANGER, BG, Contrast::Ui),
    ("panel: friend talking ring", SUCCESS, CARD, Contrast::Ui),
    ("dashboard: headings", TEXT, BG, Contrast::Text),
    ("dashboard: notes on the ground", TEXT_MUTED, BG, Contrast::Text),
    ("dashboard: button labels", TEXT, CONTROL, Contrast::Text),
    ("dashboard: hovered button labels", TEXT, CONTROL_HOVER, Contrast::Text),
    ("dashboard: selected label", ON_ACCENT, ACCENT, Contrast::Text),
    ("dashboard: pressed selected label", ON_ACCENT, ACCENT_PRESSED, Contrast::Text),
    ("dashboard: disabled label", TEXT_DISABLED, CONTROL, Contrast::Disabled),
    ("dashboard: shown pill", SUCCESS, SUCCESS_TINT, Contrast::Text),
    ("dashboard: hidden pill", TEXT_MUTED, CONTROL, Contrast::Text),
    ("dashboard: failure text", DANGER, BG, Contrast::Text),
    ("dashboard: quit label", TEXT, QUIT_FILL, Contrast::Text),
    ("dashboard: quit confirm", ON_ACCENT, DANGER, Contrast::Text),
    ("dashboard: borders on a card", BORDER, CARD, Contrast::Ui),
    ("dashboard: borders on the ground", BORDER, BG, Contrast::Ui),
    ("dashboard: selection on a card", ACCENT, CARD, Contrast::Ui),
    ("dashboard: selection in a pill", ACCENT, CONTROL, Contrast::Ui),
    ("dashboard: update notice text", ACCENT_TEXT, CARD, Contrast::Text),
];

fn hex_text(c: Color) -> String {
    let byte = |v: f64| (v * 255.0).round() as u8;
    format!("#{:02x}{:02x}{:02x}", byte(c.r), byte(c.g), byte(c.b))
}

/// `--contrast-report`: the text and whether every pair passes.
pub fn contrast_report() -> (String, bool) {
    let mut out = String::from("result fg      bg      ratio  need  where\n");
    let mut failures = 0;
    for &(what, fg, bg, kind) in PAIRS {
        let (ratio, need) = (contrast(fg, bg), kind.required());
        failures += u32::from(ratio < need);
        let result = if ratio >= need { "pass" } else { "FAIL" };
        out.push_str(&format!("{result:<6} {} {} {ratio:6.2} {need:5.1}  {what}\n", hex_text(fg), hex_text(bg)));
    }
    out.push_str(&format!("{failures} of {} pairs fail\n", PAIRS.len()));
    (out, failures == 0)
}

#[cfg(test)]
mod tests {
    #[test]
    fn every_pair_has_enough_contrast() {
        let (report, ok) = super::contrast_report();
        assert!(ok, "{report}");
    }
}
