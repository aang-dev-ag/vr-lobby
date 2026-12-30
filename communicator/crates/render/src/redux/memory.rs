//! The Memory bar: the GPU's share and the apps'.

use comm_core::metric::id;
use comm_core::text::ENGLISH;

use super::EDGE;
use crate::context::WidgetContext;
use crate::draw::Pen;
use crate::graph::{level, num, CARD_W};
use crate::theme::{self, Color};

const WARN_PCT: f64 = 85.0;
const CRIT_PCT: f64 = 95.0;

struct Part {
    gib: f64,
    color: Color,
    label: String,
}

/// Text inside the bar, dark over the fill and `light` over the empty part.
#[allow(clippy::too_many_arguments)]
fn bar_text(pen: &Pen, left: f64, baseline: f64, text: &str, size: f64, bar: (f64, f64), fill_end: f64, light: Color) {
    let (y, h) = bar;
    pen.save();
    pen.cr.rectangle(left - 2.0, y, (fill_end - left + 2.0).max(0.0), h);
    pen.cr.clip();
    pen.bold(left, baseline, text, size, theme::BG);
    pen.restore();
    pen.save();
    pen.cr.rectangle(fill_end, y, 4000.0, h);
    pen.cr.clip();
    pen.bold(left, baseline, text, size, light);
    pen.restore();
}

pub fn draw(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext) {
    let t = &ENGLISH;
    let (used, total) = (ctx.f(id::RAM_USED_GIB), ctx.f(id::RAM_TOTAL_GIB));
    let pct = if total > 0.0 { 100.0 * used / total } else { f64::NAN };
    let (bx, bw, by, bh) = (x + EDGE, CARD_W - 2.0 * EDGE, y + 34.0, 22.0);
    let amount = if used.is_nan() { "--".into() } else { format!("{} / {} GB", num(used, 1), num(total, 1)) };
    let gpu = ctx.f(id::GPU_MEM_GIB).min(used);
    // Without the GPU's share it is one plain bar.
    let parts = if ctx.ok(id::GPU_MEM_GIB) && !used.is_nan() {
        vec![
            Part { gib: gpu, color: theme::GPU, label: format!("GPU {}", num(gpu, 1)) },
            Part { gib: used - gpu, color: theme::ACCENT, label: format!("{} {}", t.r_apps, num(used - gpu, 1)) },
        ]
    } else {
        vec![Part { gib: used, color: theme::ACCENT, label: String::new() }]
    };

    pen.fill_rounded(bx, by, bw, bh, 6.0, theme::BG);
    let shown = |p: &&Part| total > 0.0 && !p.gib.is_nan();
    let mut fill_end = bx;
    pen.save();
    pen.rounded_rect(bx, by, bw, bh, 6.0);
    pen.cr.clip();
    for (k, p) in parts.iter().filter(shown).filter(|p| p.gib > 0.0).enumerate() {
        let start = fill_end + if k == 0 { 0.0 } else { 2.0 };
        let w = (bx + bw).min(start + bw * p.gib / total) - start;
        if w > 0.0 {
            pen.color(p.color);
            pen.cr.rectangle(start, by, w, bh);
            pen.fill();
            fill_end = start + w;
        }
    }
    pen.restore();

    let size = 13.0;
    let base = by + bh / 2.0 + size * 0.35;
    let amount_x = bx + bw - 8.0 - pen.measure_bold(&amount, size);
    let color = level(pct, WARN_PCT, CRIT_PCT).color();
    bar_text(pen, amount_x, base, &amount, size, (by, bh), fill_end, color);
    // Each label inside its own share, when it fits there clear of the amount.
    let label_size = 10.0;
    let mut start = bx;
    for (k, p) in parts.iter().filter(shown).enumerate() {
        let w = bw * p.gib.max(0.0) / total;
        let left = start + if k == 0 { 0.0 } else { 2.0 };
        let only = parts.len() == 1;
        let mut label = p.label.as_str();
        // Too narrow for "GPU 1.7": try "GPU".
        if !only && pen.measure_bold(label, label_size) + 14.0 > w {
            label = label.split(' ').next().unwrap_or(label);
        }
        let label_w = pen.measure_bold(label, label_size);
        if !label.is_empty() && (only || label_w + 14.0 <= w) && left + 17.0 + label_w <= amount_x {
            let base = by + bh / 2.0 + label_size * 0.35;
            bar_text(pen, left + 7.0, base, label, label_size, (by, bh), fill_end, theme::TEXT_MUTED);
        }
        start = left + w;
    }
}
