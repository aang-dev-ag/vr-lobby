//! The icon SteamVR shows for the dashboard tab: a speech bubble with a voice in it.

use cairo::{Context, Format, ImageSurface};
use comm_render::draw::{set_font_options, to_rgba};
use comm_render::{theme, Fonts, Pen};

/// `size × size` straight-alpha RGBA, and the same as a PNG when a path is given.
pub fn render(fonts: &Fonts, size: i32, png: Option<&std::path::Path>) -> Result<Vec<u8>, cairo::Error> {
    let mut surface = ImageSurface::create(Format::ARgb32, size, size)?;
    {
        let cr = Context::new(&surface)?;
        set_font_options(&cr);
        let pen = Pen { cr: &cr, fonts };
        cr.scale(f64::from(size) / 256.0, f64::from(size) / 256.0);
        pen.fill_rounded(8.0, 8.0, 240.0, 240.0, 48.0, theme::BG);
        // The bubble and its tail.
        pen.fill_rounded(36.0, 40.0, 184.0, 124.0, 36.0, theme::CARD);
        pen.stroke_rounded(36.0, 40.0, 184.0, 124.0, 36.0, theme::ACCENT, 6.0);
        pen.color(theme::ACCENT);
        cr.move_to(72.0, 160.0);
        cr.line_to(64.0, 196.0);
        cr.line_to(108.0, 160.0);
        cr.close_path();
        pen.fill();
        for (i, h) in [30.0, 62.0, 90.0, 52.0, 26.0].into_iter().enumerate() {
            pen.fill_rounded(70.0 + 26.0 * i as f64, 102.0 - h / 2.0, 14.0, h, 7.0, theme::ACCENT);
        }
        pen.centered(128.0, 232.0, "Comm", 40.0, theme::TEXT, true);
        cr.status()?;
    }
    if let Some(path) = png {
        match std::fs::File::create(path) {
            Ok(mut file) => {
                if let Err(e) = surface.write_to_png(&mut file) {
                    log::warn!("can't write the icon to {}: {e}", path.display());
                }
            }
            Err(e) => log::warn!("can't write the icon to {}: {e}", path.display()),
        }
    }
    let mut rgba = Vec::new();
    to_rgba(&mut surface, &mut rgba);
    Ok(rgba)
}
