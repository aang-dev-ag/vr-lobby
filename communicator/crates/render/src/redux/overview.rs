//! The Overview: fps and the game's session, the clock and title, and the headset's CPU and GPU frame times.

use cairo::LineCap;
use comm_core::metric::id;
use comm_core::printf::{printf, Arg};
use comm_core::series::History;
use comm_core::session::PC_STREAM_APP_KEY;
use comm_core::text::Text;

use super::{icons, pill, tile, GAP, PAD, RED, TEAL, YELLOW};
use crate::context::{Histories, WidgetContext};
use crate::draw::Pen;
use crate::graph::{grouped, level, level_low, num, time_of, Area, Level, CARD_W};
use crate::theme::{self, Color};

/// The fps tile and clock tile, with and without a game.
const TOP_H: f64 = 170.0;
const TOP_IDLE_H: f64 = 92.0;
/// Wide enough for "2880 × 2880 · 150 %".
const LEFT_W: f64 = 324.0;
/// The box with a CPU lane over a GPU lane.
const STRIPS_H: f64 = 116.0;
/// Room right of the graphs for two small millisecond labels.
const LABEL_W: f64 = 28.0;

pub fn height(app: bool) -> i32 {
    (PAD + if app { TOP_H } else { TOP_IDLE_H } + GAP + STRIPS_H + PAD) as i32
}

/// Play time: "2h 40m", "35m".
fn play_time(t: &Text, seconds: f64) -> String {
    if seconds.is_nan() || seconds < 0.0 {
        return String::new();
    }
    let minutes = (seconds / 60.0 + 0.5) as i64;
    if minutes >= 60 {
        printf(t.r_hours_format, &[Arg::I(minutes / 60), Arg::I(minutes % 60)])
    } else {
        printf(t.r_minutes_format, &[Arg::I(minutes)])
    }
}

/// Wraps the title into at most `max_lines` of `width`, the play time (`tail`, " - 42m") on the last. The play time
/// never splits and always stays: a title needing more lines ends in "…" before it.
fn wrap_title(title: &str, tail: &str, max_lines: usize, fits: impl Fn(&str) -> bool) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    let mut current = String::new();
    for word in title.split(' ').filter(|w| !w.is_empty()) {
        let longer = if current.is_empty() { word.to_string() } else { format!("{current} {word}") };
        if current.is_empty() || fits(&longer) {
            current = longer;
        } else {
            lines.push(std::mem::replace(&mut current, word.to_string()));
        }
    }
    if !tail.is_empty() {
        let last_space = current.rfind(' ');
        if current.is_empty() || fits(&format!("{current}{tail}")) {
            current.push_str(tail);
        } else if let Some(at) = last_space.filter(|&at| fits(&format!("{}{tail}", &current[at + 1..]))) {
            // Take the last word down with the play time rather than leave it alone.
            lines.push(current[..at].to_string());
            current = format!("{}{tail}", &current[at + 1..]);
        } else {
            lines.push(std::mem::replace(&mut current, tail.trim_start().to_string()));
        }
    }
    if !current.is_empty() {
        lines.push(current);
    }
    if lines.len() > max_lines {
        let rest = lines.split_off(max_lines - 1).join(" ");
        let mut body = rest.strip_suffix(tail.trim_start()).unwrap_or(&rest).trim_end().to_string();
        while !body.is_empty() && !fits(&format!("{body}…{tail}")) {
            body.pop();
        }
        lines.push(format!("{body}…{tail}"));
    }
    lines
}

/// A frame-time line coloured segment by segment.
fn level_series(pen: &Pen, area: &Area, history: &History, c: Color, warn: f64, crit: f64) {
    pen.save();
    area.clip(pen);
    pen.cr.set_line_width(2.0);
    pen.cr.set_line_cap(LineCap::Round);
    let mut last: Option<(f64, f64, f64)> = None;
    for p in history.points() {
        if p.v.is_nan() {
            last = None;
            continue;
        }
        let (x, y) = (area.x_of(p.t), area.y_of(p.v));
        if let Some((px, py, pv)) = last {
            let v = pv.max(p.v);
            pen.color(if v > crit {
                theme::DANGER
            } else if v > warn {
                theme::WARN
            } else {
                c
            });
            pen.cr.move_to(px, py);
            pen.cr.line_to(x, y);
            pen.stroke();
        }
        last = Some((x, y, p.v));
    }
    pen.restore();
}

/// CPU or GPU: its name, load and temperature.
fn load_line(pen: &Pen, x: f64, cy: f64, gpu: bool, ctx: &WidgetContext) {
    let th = &ctx.thresholds;
    let load = ctx.f(if gpu { id::GPU_BUSY_PCT } else { id::CPU_USAGE_PCT });
    let temp = ctx.f(if gpu { id::TEMP_GPU_C } else { id::TEMP_CPU_C });
    let load_level =
        if gpu { level(load, th.gpu_warn_pct, th.gpu_crit_pct) } else { level(load, th.cpu_warn_pct, th.cpu_crit_pct) };
    let (name, color) = if gpu { ("GPU", theme::GPU) } else { ("CPU", theme::ACCENT) };
    pen.bold(x + 10.0, cy + 5.0, name, 14.0, color);
    let mut lx = x + 48.0;
    let base = cy + 9.0;
    lx += pen.bold(lx, base, &num(load, 0), 25.0, load_level.color());
    lx += 3.0 + pen.text(lx + 3.0, base, "%", 14.0, theme::TEXT_MUTED);
    if !temp.is_nan() {
        let color = level(temp, th.temp_warn_c, th.temp_crit_c).color_or(theme::TEXT_MUTED);
        pen.text(lx + 8.0, base, &format!("{}°", num(temp, 0)), 15.0, color);
    }
}

fn lane(
    pen: &Pen,
    x: f64,
    (gx, gy, gw, gh): (f64, f64, f64, f64),
    gpu: bool,
    ctx: &WidgetContext,
    history: &History,
    budget: f64,
) {
    let th = &ctx.thresholds;
    load_line(pen, x, gy + gh / 2.0, gpu, ctx);
    pen.fill_rounded(gx, gy, gw, gh, 6.0, theme::BG);
    let max = if budget > 0.0 { budget * 1.5 } else { 16.7 };
    let area = Area::new((gx, gy, gw, gh), 0.0, max, ctx);
    if budget > 0.0 {
        area.guide(pen, budget, theme::TEXT_MUTED);
    }
    let color = if gpu { theme::GPU } else { theme::ACCENT };
    area.fill(pen, history, color, theme::GPU_FILL_ALPHA);
    let (warn, crit) =
        if budget > 0.0 { (budget * th.frame_warn_ratio, budget * th.frame_crit_ratio) } else { (1e9, 1e9) };
    level_series(pen, &area, history, color, warn, crit);
    // The budget beside its dashed line, the latest value at the bottom.
    let lx = gx + gw + 4.0;
    if budget > 0.0 {
        pen.text(lx, area.y_of(budget).round() + 3.5, &num(budget, 1), 9.0, theme::TEXT_MUTED);
    }
    if let Some(p) = history.points().back().filter(|p| !p.v.is_nan()) {
        pen.text(lx, gy + gh - 1.0, &num(p.v, 1), 9.0, theme::TEXT_MUTED);
    }
}

/// "Frame" with the fan and any cap, then the worst CPU and GPU frame times.
fn device_box(pen: &Pen, x: f64, y: f64, w: f64, ctx: &WidgetContext, h: &Histories, budget: f64) {
    let t = ctx.texts();
    let muted = theme::TEXT_MUTED;
    tile(pen, x, y, w, STRIPS_H);
    let cy = y + 14.0;
    icons::headset(pen, x + 10.0, cy, theme::TEXT);
    pen.bold(x + 38.0, y + 20.0, t.r_frame, 15.0, theme::TEXT);

    let mut rx = x + w - 10.0 - LABEL_W;
    rx -= pen.right(rx, cy + 4.5, " rpm", 13.5, muted);
    let rpm = grouped(ctx.f(id::FAN_RPM));
    rx -= pen.right_bold(rx, cy + 4.5, &rpm, 13.5, theme::TEXT) + 16.0;
    icons::fan(pen, rx, cy, muted);
    rx -= 10.0;

    let throttled = ctx.i(id::THROTTLE_CPU) != 0 || ctx.i(id::THROTTLE_GPU) != 0;
    if throttled {
        pill(pen, rx, y + 4.0, t.r_thermal_limit, RED, true);
    } else {
        // The fastest capped cluster's maximum.
        let capped = (0..id::CPU_CLUSTER_SLOTS).rev().find_map(|k| {
            let max = ctx.f(id::CPU_CLUSTER0_MAX_MHZ + k);
            (max < ctx.f(id::CPU_CLUSTER0_HW_MAX_MHZ + k) - 1.0).then_some(max)
        });
        if let Some(max) = capped {
            let text = printf(t.r_capped_format, &[Arg::F(max / 1000.0)]);
            pill(pen, rx, y + 4.0, &text, YELLOW, true);
        }
    }

    let (gx, gw, gy) = (x + 146.0, w - 146.0 - 10.0 - LABEL_W, y + 26.0);
    let lane_h = (STRIPS_H - 34.0 - 6.0) / 2.0;
    lane(pen, x, (gx, gy, gw, lane_h), false, ctx, &h.c, budget);
    lane(pen, x, (gx, gy + lane_h + 6.0, gw, lane_h), true, ctx, &h.d, budget);
    if throttled {
        pen.stroke_rounded(x + 1.5, y + 1.5, w - 3.0, STRIPS_H - 3.0, 7.0, RED, 3.0);
    }
}

fn fps_line(pen: &Pen, tx: f64, ty: f64, ctx: &WidgetContext) {
    let th = &ctx.thresholds;
    let t = ctx.texts();
    let muted = theme::TEXT_MUTED;
    let fps = ctx.f(id::FRAME_APP_FPS);
    let hz = ctx.f(id::FRAME_DISPLAY_HZ);
    let fps_level =
        if hz.is_nan() { Level::Normal } else { level_low(fps, hz * th.fps_warn_ratio, hz * th.fps_crit_ratio) };
    let mut cx = tx + 10.0;
    cx += pen.bold(cx, ty + 52.0, &num(fps, 0), 52.0, fps_level.color());
    cx += 4.0 + pen.text(cx + 4.0, ty + 52.0, "fps", 20.0, muted);
    let throttled = if ctx.ok(id::FRAME_APP_FPS) { ctx.i(id::FRAME_THROTTLED) } else { 0 };
    if throttled > 0 {
        let rate = printf(t.r_rate_format, &[Arg::I(throttled + 1)]);
        cx += 8.0 + pill(pen, cx + 8.0, ty + 37.0, &rate, YELLOW, false);
    } else if !hz.is_nan() {
        cx += 6.0 + pen.text(cx + 6.0, ty + 52.0, &format!("/ {} Hz", num(hz, 0)), 17.0, muted);
    }
    // Where the frames come from: "[headset] Frame".
    let (left, top) = (cx + 8.0, ty + 37.0);
    let width = 8.0 + 22.0 + 5.0 + pen.measure_bold(t.r_frame, 13.0) + 9.0;
    pen.fill_rounded(left, top, width, 21.0, 10.5, theme::CONTROL);
    icons::headset(pen, left + 8.0, top + 10.5, theme::TEXT);
    pen.bold(left + 35.0, top + 15.0, t.r_frame, 13.0, theme::TEXT);
}

/// Reprojected and dropped since the game started, the render resolution and the game's own multiplier.
fn session_boxes(pen: &Pen, tx: f64, ty: f64, ctx: &WidgetContext) {
    let th = &ctx.thresholds;
    let t = ctx.texts();
    let muted = theme::TEXT_MUTED;
    let text = theme::TEXT;
    let (gap, box_h, narrow) = (6.0, 40.0, 128.0);
    let wide = LEFT_W - 20.0 - gap - narrow;
    let (row1, row2) = (ty + 74.0, ty + 74.0 + box_h + gap);
    let (c1, c2) = (tx + 10.0, tx + 10.0 + narrow + gap);
    let frame = |x: f64, y: f64, w: f64, label: &str| {
        pen.fill_rounded(x, y, w, box_h, 6.0, theme::BG);
        pen.text(x + 9.0, y + 14.0, label, 10.0, muted);
    };
    let value = |x: f64, y: f64, v: &str, c: Color| {
        pen.bold(x + 9.0, y + 33.0, v, 16.0, c);
    };

    frame(c1, row1, narrow, t.r_reprojected);
    let reproj = ctx.f(id::SESSION_REPROJ_PCT);
    if reproj.is_nan() {
        value(c1, row1, "--", muted);
    } else {
        let color = level(reproj, th.reproj_warn_pct, th.reproj_crit_pct).color();
        value(c1, row1, &format!("{} %", num(reproj, usize::from(reproj < 10.0))), color);
    }
    frame(c1, row2, narrow, t.r_dropped);
    match ctx.store.int(id::SESSION_DROPPED) {
        Some(n) => {
            let color = if ctx.i(id::SESSION_DROP_RECENT) != 0 { theme::WARN } else { text };
            value(c1, row2, &grouped(n as f64), color);
        }
        None => value(c1, row2, "--", muted),
    }
    frame(c2, row1, wide, t.r_resolution);
    if ctx.ok(id::RENDER_W) && ctx.ok(id::RENDER_H) {
        let size = format!("{} × {}", num(ctx.f(id::RENDER_W), 0), num(ctx.f(id::RENDER_H), 0));
        let mut x = c2 + 9.0 + pen.bold(c2 + 9.0, row1 + 33.0, &size, 16.0, text);
        if ctx.ok(id::RENDER_VR_PCT) {
            x += pen.text(x, row1 + 33.0, " · ", 16.0, muted);
            // -1 is SteamVR on Auto.
            let percent = ctx.f(id::RENDER_VR_PCT);
            let shown = if percent < 0.0 { t.r_auto.to_string() } else { format!("{} %", num(percent, 0)) };
            pen.bold(x, row1 + 33.0, &shown, 16.0, text);
        }
    } else {
        value(c2, row1, "--", muted);
    }
    frame(c2, row2, wide, t.r_multiplier);
    let game = ctx.f(id::RENDER_GAME_PCT);
    if game.is_nan() {
        value(c2, row2, "--", muted);
    } else {
        // Turquoise when the game has its own setting.
        let color = if (game - 100.0).abs() > 0.5 { TEAL } else { text };
        value(c2, row2, &format!("{} %", num(game, 0)), color);
    }
}

/// The game and how long it has run, on up to three right-aligned lines.
fn title(pen: &Pen, right: f64, last_base: f64, width: f64, ctx: &WidgetContext) {
    let t = ctx.texts();
    let size = 14.0;
    // While PC streaming the scene app is vrlink, not the game.
    let key = ctx.s(id::SCENE_APP_KEY);
    let game = if key == PC_STREAM_APP_KEY {
        t.pc_stream
    } else if ctx.ok(id::SCENE_APP_NAME) {
        ctx.s(id::SCENE_APP_NAME)
    } else {
        key
    };
    let tail = if ctx.ok(id::SESSION_SECONDS) {
        format!(" - {}", play_time(t, ctx.i(id::SESSION_SECONDS) as f64))
    } else {
        String::new()
    };
    let lines = wrap_title(game, &tail, 3, |s| pen.measure(s, size) <= width);
    let count = lines.len();
    for (k, line) in lines.iter().enumerate() {
        let base = last_base - (count - 1 - k) as f64 * 18.0;
        // The title in white, the play time in grey.
        let split = if k + 1 == count && !tail.is_empty() {
            match line.strip_suffix(&tail) {
                Some(head) => Some((head, tail.as_str())),
                None => (line.as_str() == tail.trim_start()).then_some(("", line.as_str())),
            }
        } else {
            None
        };
        match split {
            Some((head, grey)) => {
                let grey_w = pen.right(right, base, grey, size, theme::TEXT_MUTED);
                pen.right(right - grey_w, base, head, size, theme::TEXT);
            }
            None => {
                pen.right(right, base, line, size, theme::TEXT);
            }
        }
    }
}

pub fn draw(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext, h: &Histories) {
    let app = ctx.app_running();
    let top_h = if app { TOP_H } else { TOP_IDLE_H };
    let inner = CARD_W - 2.0 * PAD;
    let right_w = inner - GAP - LEFT_W;
    let (tx, ty) = (x + PAD, y + PAD);
    tile(pen, tx, ty, LEFT_W, top_h);
    fps_line(pen, tx, ty, ctx);
    if app {
        session_boxes(pen, tx, ty, ctx);
    }

    let rx = tx + LEFT_W + GAP;
    tile(pen, rx, ty, right_w, top_h);
    let clock = time_of(ctx.s(id::CLOCK), ctx.clock_format).unwrap_or_else(|| "--".into());
    pen.right_bold(rx + right_w - 10.0, ty + 42.0, &clock, 34.0, theme::TEXT);
    let (right, last_base) = (rx + right_w - 10.0, ty + top_h - 14.0);
    if app {
        title(pen, right, last_base, right_w - 20.0, ctx);
    } else {
        pen.right(right, last_base, "SteamVR", 14.0, theme::TEXT_MUTED);
    }

    let hz = ctx.f(id::FRAME_DISPLAY_HZ);
    let budget = if hz > 0.0 { 1000.0 / hz } else { 0.0 };
    device_box(pen, tx, ty + top_h + GAP, inner, ctx, h, budget);
}

#[cfg(test)]
mod tests {
    use super::wrap_title;

    #[test]
    fn a_long_title_keeps_its_play_time() {
        let fits = |s: &str| s.chars().count() <= 10;
        assert_eq!(wrap_title("Beat", " - 1m", 3, fits), ["Beat - 1m"]);
        assert_eq!(wrap_title("Beat Saber", " - 1m", 3, fits), ["Beat", "Saber - 1m"]);
        let cut = wrap_title("one two three four five six seven", " - 1m", 2, fits);
        assert_eq!(cut.len(), 2);
        assert!(cut[1].ends_with("… - 1m") && fits(&cut[1]), "{cut:?}");
    }
}
