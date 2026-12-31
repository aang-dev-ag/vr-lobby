//! Draws a layout into one panel image: the columns side by side, each card at its natural height. The static layer
//! (background, cards, graph beds, titles) is rebuilt only when the slots change, and [`GridRenderer::render`] says
//! whether any pixel changed, so the caller uploads only then.

use std::path::Path;

use cairo::{Context, Format, ImageSurface, Operator};
use comm_core::layout::{default_layout, Layout, Widget};
use comm_core::metric::WidgetType;

use crate::context::{Histories, WidgetContext};
use crate::draw::{set_font_options, to_rgba, Fonts, Pen};
use crate::menu::{self, Menu, Press};
use crate::theme;
use crate::widgets;
use crate::COLUMN_WIDTH;

/// Largest texture side.
pub const MAX_TEXTURE_SIDE: i32 = 2048;

/// Above the first card and below the last.
const PAD_Y: i32 = 8;
const INSET_X: i32 = 8;
const CARD_GAP: i32 = 12;
const EMPTY_HEIGHT: i32 = 48;

/// Where one widget sits, in unscaled panel pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Slot {
    pub widget: Widget,
    pub column: usize,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

#[derive(Clone, Debug, Default)]
pub struct Geometry {
    pub width: i32,
    pub height: i32,
    /// At most 1: applied so the texture fits [`MAX_TEXTURE_SIDE`].
    pub scale: f64,
    pub texture_width: i32,
    pub texture_height: i32,
    pub slots: Vec<Slot>,
}

impl Geometry {
    /// An empty layout gets a one-column panel of minimal height.
    pub fn of(layout: &Layout, ctx: Option<&WidgetContext>) -> Self {
        let width = layout.columns.len().max(1) as i32 * COLUMN_WIDTH;
        let mut slots = Vec::new();
        let mut tallest = 0;
        for (column, list) in layout.columns.iter().enumerate() {
            let mut y = PAD_Y;
            let mut first = true;
            for &widget in list {
                let h = widgets::height(&widget, ctx);
                if h <= 0 {
                    continue;
                }
                if !first {
                    y += CARD_GAP;
                }
                first = false;
                let x = column as i32 * COLUMN_WIDTH + INSET_X;
                slots.push(Slot { widget, column, x, y, w: COLUMN_WIDTH - 2 * INSET_X, h });
                y += h;
            }
            tallest = tallest.max(y - PAD_Y);
        }
        let height = if tallest > 0 { tallest + 2 * PAD_Y } else { EMPTY_HEIGHT };
        Self::sized(width, height, slots)
    }

    fn sized(width: i32, height: i32, slots: Vec<Slot>) -> Self {
        let max = f64::from(MAX_TEXTURE_SIDE);
        let scale = (max / f64::from(width)).min(max / f64::from(height)).min(1.0);
        let side = |v: i32| ((f64::from(v) * scale - 1e-9).ceil() as i32).min(MAX_TEXTURE_SIDE);
        Self { width, height, scale, texture_width: side(width), texture_height: side(height), slots }
    }

    fn same(&self, other: &Geometry) -> bool {
        (self.width, self.height, self.texture_width, self.texture_height)
            == (other.width, other.height, other.texture_width, other.texture_height)
            && self.slots.len() == other.slots.len()
            && self
                .slots
                .iter()
                .zip(&other.slots)
                .all(|(a, b)| (a.column, a.x, a.y, a.w, a.h) == (b.column, b.x, b.y, b.w, b.h))
    }
}

/// One slot's state between redraws.
#[derive(Default)]
struct State {
    histories: Histories,
    signature: Option<u64>,
}

struct Surfaces {
    panel: ImageSurface,
    background: ImageSurface,
}

impl Surfaces {
    fn new(width: i32, height: i32) -> Result<Self, cairo::Error> {
        let make = || ImageSurface::create(Format::ARgb32, width, height);
        Ok(Self { panel: make()?, background: make()? })
    }
}

#[derive(Default)]
pub struct GridRenderer {
    layout: Option<Layout>,
    geometry: Geometry,
    states: Vec<State>,
    surfaces: Option<Surfaces>,
    static_dirty: bool,
    all_dirty: bool,
    overlay: Vec<String>,
    menu: Menu,
    rgba: Vec<u8>,
    static_builds: u64,
    transparent: bool,
}

impl GridRenderer {
    pub fn new() -> Self {
        Self { all_dirty: true, static_dirty: true, ..Self::default() }
    }

    pub fn geometry(&self) -> &Geometry {
        &self.geometry
    }

    /// How many times the static layer was built.
    pub fn static_builds(&self) -> u64 {
        self.static_builds
    }

    /// Rebuilds only if the widgets changed. Graphs of widgets that keep their type and slot survive.
    pub fn set_layout(&mut self, layout: &Layout) -> bool {
        if self.layout.as_ref().is_some_and(|old| old.same_widgets(layout)) {
            self.layout = Some(layout.clone());
            return false;
        }
        let geometry = self.with_menu(Geometry::of(layout, None));
        self.layout = Some(layout.clone());
        self.apply(geometry);
        true
    }

    /// Reflows the cards whose height follows their data. True if a slot or the texture size changed.
    pub fn update_geometry(&mut self, ctx: &WidgetContext) -> bool {
        if self.layout.is_none() {
            self.set_layout(&default_layout());
        }
        let Some(layout) = &self.layout else { return false };
        let geometry = self.with_menu(Geometry::of(layout, Some(ctx)));
        if geometry.same(&self.geometry) {
            return false;
        }
        self.apply(geometry);
        true
    }

    /// The cards' geometry with room for the buttons below, if there are any.
    fn with_menu(&self, cards: Geometry) -> Geometry {
        if self.menu.height() == 0 {
            return cards;
        }
        Geometry::sized(cards.width, cards.height + self.menu.height(), cards.slots)
    }

    /// The buttons under the cards; empty for none. True if they changed.
    pub fn set_menu(&mut self, menu: Menu) -> bool {
        if self.menu == menu {
            return false;
        }
        self.menu = menu;
        self.all_dirty = true;
        true
    }

    /// The button at a point of the texture, origin at its top left.
    pub fn menu_at(&self, x: f64, y: f64) -> Option<Press> {
        let g = &self.geometry;
        let top = f64::from(g.height - self.menu.height());
        menu::hit(&self.menu, f64::from(g.width), x / g.scale, y / g.scale - top)
    }

    fn apply(&mut self, geometry: Geometry) {
        let mut old = std::mem::take(&mut self.states);
        self.states = geometry
            .slots
            .iter()
            .enumerate()
            .map(|(k, slot)| {
                let same = self.geometry.slots.get(k).is_some_and(|s| s.widget.kind == slot.widget.kind);
                let histories = if same { std::mem::take(&mut old[k].histories) } else { Histories::default() };
                State { histories, signature: None }
            })
            .collect();
        let resized = (geometry.texture_width, geometry.texture_height)
            != (self.geometry.texture_width, self.geometry.texture_height);
        if resized {
            self.surfaces = None;
        }
        self.geometry = geometry;
        self.static_dirty = true;
    }

    /// Cards alone, with nothing behind them.
    pub fn set_transparent(&mut self, transparent: bool) {
        self.static_dirty |= self.transparent != transparent;
        self.transparent = transparent;
    }

    /// Forces the static layer to be rebuilt (fonts or theme changed).
    pub fn invalidate(&mut self) {
        self.static_dirty = true;
    }

    /// A card over the top of the panel (the end-of-session card), first line bold. Empty for none.
    pub fn set_overlay(&mut self, lines: &[String]) {
        if self.overlay != lines {
            self.overlay = lines.to_vec();
            self.all_dirty = true;
        }
    }

    fn context(surface: &ImageSurface) -> Result<Context, cairo::Error> {
        let cr = Context::new(surface)?;
        set_font_options(&cr);
        Ok(cr)
    }

    fn build_static(&mut self, fonts: &Fonts, background: &ImageSurface) -> Result<(), cairo::Error> {
        let cr = Self::context(background)?;
        cr.set_operator(Operator::Clear);
        cr.paint()?;
        cr.set_operator(Operator::Over);
        cr.scale(self.geometry.scale, self.geometry.scale);
        let pen = Pen { cr: &cr, fonts };
        // Opaque: the overlay's alpha fades the whole panel.
        let (w, h) = (f64::from(self.geometry.width), f64::from(self.geometry.height));
        if !self.transparent {
            pen.fill_rounded(0.0, 0.0, w, h, 16.0, theme::BG);
        }
        for slot in &self.geometry.slots {
            let (x, y) = (f64::from(slot.x), f64::from(slot.y));
            widgets::draw_static(&pen, x, y, &slot.widget, Some(slot.h));
        }
        self.static_dirty = false;
        self.static_builds += 1;
        Ok(())
    }

    /// Draws the widgets whose inputs changed; the others keep their pixels. Returns true if any pixel may have changed.
    pub fn render(&mut self, fonts: &Fonts, ctx: &WidgetContext) -> Result<bool, cairo::Error> {
        self.update_geometry(ctx);
        let surfaces = match self.surfaces.take() {
            Some(surfaces) => surfaces,
            None => {
                self.static_dirty = true;
                Surfaces::new(self.geometry.texture_width, self.geometry.texture_height)?
            }
        };
        let changed = self.paint(fonts, ctx, &surfaces);
        surfaces.panel.flush();
        self.surfaces = Some(surfaces);
        changed
    }

    fn paint(&mut self, fonts: &Fonts, ctx: &WidgetContext, surfaces: &Surfaces) -> Result<bool, cairo::Error> {
        let mut full = std::mem::take(&mut self.all_dirty);
        if self.static_dirty {
            self.build_static(fonts, &surfaces.background)?;
            full = true;
        }
        let cr = Self::context(&surfaces.panel)?;
        let restore_background = |cr: &Context| -> Result<(), cairo::Error> {
            cr.save()?;
            cr.identity_matrix();
            cr.set_operator(Operator::Source);
            cr.set_source_surface(&surfaces.background, 0.0, 0.0)?;
            cr.paint()?;
            cr.restore()
        };
        if full {
            restore_background(&cr)?;
            self.states.iter_mut().for_each(|s| s.signature = None);
        }
        let mut redrawn = 0;
        let pen = Pen { cr: &cr, fonts };
        for (slot, state) in self.geometry.slots.iter().zip(&mut self.states) {
            let signature = widgets::signature(&slot.widget, ctx);
            if state.signature == Some(signature) {
                continue;
            }
            state.signature = Some(signature);
            redrawn += 1;
            widgets::push_history(&slot.widget, ctx, &mut state.histories);
            cr.save()?;
            cr.scale(self.geometry.scale, self.geometry.scale);
            // Only this card and what it may draw just outside it.
            let out = 1 + widgets::bleed(slot.widget.kind);
            let (x, y) = (f64::from(slot.x), f64::from(slot.y));
            cr.rectangle(
                x - f64::from(out),
                y - f64::from(out),
                f64::from(slot.w + 2 * out),
                f64::from(slot.h + 2 * out),
            );
            cr.clip();
            if !full {
                restore_background(&cr)?;
            }
            widgets::draw(&pen, x, y, &slot.widget, ctx, &state.histories);
            cr.restore()?;
        }
        // Only a full redraw changes the buttons: a change of them asks for one.
        if full && self.menu.height() > 0 {
            cr.save()?;
            cr.scale(self.geometry.scale, self.geometry.scale);
            let top = f64::from(self.geometry.height - self.menu.height());
            menu::draw(&pen, top, f64::from(self.geometry.width), &self.menu);
            cr.restore()?;
        }
        if !self.overlay.is_empty() && (full || redrawn > 0) {
            self.draw_overlay(&pen)?;
        }
        cr.status()?;
        Ok(full || redrawn > 0)
    }

    fn draw_overlay(&self, pen: &Pen) -> Result<(), cairo::Error> {
        pen.cr.save()?;
        pen.cr.scale(self.geometry.scale, self.geometry.scale);
        let (pad, line_h) = (18.0, 28.0);
        let height = f64::from(self.geometry.height);
        let w = (f64::from(self.geometry.width) - 24.0).clamp(120.0, 488.0);
        // A short panel shows fewer lines, the first always.
        let room = height - 24.0 - pad * 2.0 - 6.0;
        let lines = self.overlay.len().min(((room / line_h) as usize).max(1));
        let h = (pad * 2.0 + 6.0 + line_h * lines as f64).min((height - 24.0).max(0.0));
        pen.card(12.0, 12.0, w, h, 16.0, theme::CARD, theme::ACCENT, 2.0);
        let mut y = 12.0 + pad + 20.0;
        for (i, line) in self.overlay.iter().take(lines).enumerate() {
            let first = i == 0;
            let (size, color) = if first { (20.0, theme::TEXT) } else { (17.0, theme::TEXT_MUTED) };
            let size = pen.fit_size(line, size, size * 0.7, w - pad * 2.0, first);
            pen.text_in(12.0 + pad, y, line, size, color, first);
            y += line_h + if first { 6.0 } else { 0.0 };
        }
        pen.cr.restore()
    }

    /// The graphs a widget on the panel has gathered (the dashboard's preview draws with them).
    pub fn histories(&self, kind: WidgetType) -> Option<&Histories> {
        let at = self.geometry.slots.iter().position(|s| s.widget.kind == kind)?;
        self.states.get(at).map(|s| &s.histories)
    }

    /// Hands `take` the last render as cairo holds it (premultiplied ARGB32), without converting it.
    pub fn with_premultiplied<R>(&mut self, take: impl FnOnce(&[u8]) -> R) -> Option<R> {
        let surface = &mut self.surfaces.as_mut()?.panel;
        surface.flush();
        let data = surface.data().ok()?;
        Some(take(&data))
    }

    /// The last render as straight-alpha RGBA, `texture_width × texture_height × 4` bytes.
    pub fn rgba(&mut self) -> Option<&[u8]> {
        to_rgba(&mut self.surfaces.as_mut()?.panel, &mut self.rgba);
        Some(&self.rgba)
    }

    pub fn write_png(&self, path: &Path) -> std::io::Result<()> {
        let surfaces = self.surfaces.as_ref().ok_or_else(|| std::io::Error::other("nothing rendered yet"))?;
        let mut file = std::fs::File::create(path)?;
        surfaces.panel.write_to_png(&mut file).map_err(std::io::Error::other)
    }
}
