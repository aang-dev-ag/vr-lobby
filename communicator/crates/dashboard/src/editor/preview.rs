//! The popover over a hovered chip: that widget alone, drawn as on the panel with the values it has.

use comm_core::layout::{Layout, Widget};
use comm_core::metric::WidgetType as W;
use comm_render::context::Histories;
use comm_render::grid::Geometry;
use comm_render::{theme, widgets, GridRenderer, Pen, WidgetContext};

use super::{find_kind, LayoutEditor};
use crate::strings::{fill, UiText};
use crate::ui::{rect, Rect};

/// The widget's width in it (a panel column is 512), its padding and title.
const MAX_W: f64 = 420.0;
const PAD: f64 = 14.0;
const TITLE_H: f64 = 34.0;
const GAP: f64 = 14.0;
const MARGIN: f64 = 12.0;

struct Popover {
    outer: Rect,
    scale: f64,
    geometry: Geometry,
    widget: Widget,
}

impl LayoutEditor {
    /// The chip being previewed.
    pub fn hovered_chip(&self) -> Option<W> {
        let (kind, _) = self.chips.get(self.hover_chip?)?;
        self.press.is_none().then_some(*kind)
    }

    fn popover(&self, ctx: &WidgetContext) -> Option<Popover> {
        let kind = self.hovered_chip()?;
        let &(_, chip) = self.chips.get(self.hover_chip?)?;
        let at = find_kind(&self.layout, kind);
        let widget = at.map_or_else(|| Widget::new(kind), |at| self.layout.columns[at.column][at.index]);
        let one = Layout { version: 1, columns: vec![vec![widget]] };
        let geometry = Geometry::of(&one, Some(ctx));
        if geometry.slots.is_empty() || geometry.width <= 0 || geometry.height <= 0 {
            return None;
        }
        let max_h = self.bounds.h - 2.0 * MARGIN - TITLE_H - 2.0 * PAD;
        let scale = (MAX_W / f64::from(geometry.width)).min(max_h / f64::from(geometry.height));
        let w = f64::from(geometry.width) * scale + 2.0 * PAD;
        let h = f64::from(geometry.height) * scale + TITLE_H + 2.0 * PAD;
        let x = self.palette_card.x - GAP - w;
        let top = self.bounds.y + MARGIN;
        let y = (chip.y + chip.h / 2.0 - h / 2.0).clamp(top, (self.bounds.y + self.bounds.h - MARGIN - h).max(top));
        Some(Popover { outer: rect(x, y, w, h), scale, geometry, widget })
    }

    pub(super) fn draw_preview(
        &self,
        pen: &Pen,
        t: &'static UiText,
        source: Option<(&WidgetContext, Option<&GridRenderer>)>,
    ) {
        let Some((ctx, panel)) = source else { return };
        let Some(p) = self.popover(ctx) else { return };
        let b = p.outer;
        // A soft shadow, then the card with the accent's border.
        for i in (1..=4).rev() {
            let grow = f64::from(i) * 2.0;
            pen.cr.set_source_rgba(0.0, 0.0, 0.0, 0.10);
            pen.rounded_rect(b.x - grow + 4.0, b.y - grow + 8.0, b.w + 2.0 * grow, b.h + 2.0 * grow, 18.0 + grow);
            pen.fill();
        }
        pen.fill_rounded(b.x, b.y, b.w, b.h, 18.0, theme::CARD);
        pen.stroke_rounded(b.x, b.y, b.w, b.h, 18.0, theme::ACCENT, 2.0);
        let title = fill(t.preview, &[self.chip_label(p.widget.kind, t)]);
        let size = pen.fit_size(&title, 17.0, 12.0, b.w - 2.0 * PAD - 8.0, true);
        pen.bold(b.x + PAD + 4.0, b.y + PAD + 20.0, &title, size, theme::TEXT);

        let slot = p.geometry.slots[0];
        let (x, y) = (f64::from(slot.x), f64::from(slot.y));
        let (width, height) = (f64::from(p.geometry.width), f64::from(p.geometry.height));
        let mut own = Histories::default();
        let history = panel.and_then(|g| g.histories(p.widget.kind)).unwrap_or_else(|| {
            // Not on the panel: one sample of what there is now.
            widgets::push_history(&p.widget, ctx, &mut own);
            &own
        });
        pen.save();
        pen.cr.translate(b.x + PAD, b.y + PAD + TITLE_H);
        pen.cr.scale(p.scale, p.scale);
        pen.cr.rectangle(0.0, 0.0, width, height);
        pen.cr.clip();
        pen.fill_rounded(0.0, 0.0, width, height, 16.0, theme::BG);
        widgets::draw_static(pen, x, y, &slot.widget, ctx.lang, Some(slot.h));
        widgets::draw(pen, x, y, &slot.widget, ctx, history);
        pen.restore();
    }
}
