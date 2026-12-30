//! What the logs are (left), and a card for each of the four ways to log.

use comm_core::log::export::short_card;
use comm_core::log::{files::clock_time, LOG_COLUMNS};
use comm_core::text::{log_note, text, Text};
use comm_panel::config::Config;
use comm_render::theme::{self, Color};
use comm_system::logs::service::{LogsState, RecordStatus, SaveStatus};

use super::lobby::duration;
use crate::action::Action;
use crate::panel::{CARD_H, CARD_Y, GAP, PAD, WIDTH};
use crate::strings::{fill, UiText};
use crate::ui::{rect, Canvas, Style, CARD_PAD};

const LEFT_W: f64 = 410.0;
const GRID_X: f64 = PAD + LEFT_W + GAP + 2.0;
const CARD_W: f64 = (WIDTH as f64 - PAD - GRID_X - GAP) / 2.0;
const SMALL_CARD_H: f64 = (CARD_H - GAP) / 2.0;
const CONTROL_W: f64 = 230.0;
const CONTROL_H: f64 = 52.0;
const CONTROL_TOP: f64 = 16.0;

fn explanation(c: &Canvas) {
    let t = c.text;
    let (x, w, bottom) = (PAD, LEFT_W, CARD_Y + CARD_H - 4.0);
    let folders =
        [("sessions/", t.logs_sessions_what), ("saves/", t.logs_saves_what), ("crashes/", t.logs_crashes_what)];
    let intro = [(t.logs_intro, 0.0), (t.logs_summary, 16.0), (t.logs_timeline, 16.0)];
    // The title, the paragraphs, "saved in" with its folders, and the end: all one size, shrunk until it fits.
    let height = |size: f64| {
        let line = size * 1.35;
        let lines = |body: &str, width: f64| c.wrap(body, size, width, false).len() as f64;
        let rows: f64 = intro.iter().map(|&(body, indent)| lines(body, w - indent)).sum::<f64>()
            + lines(t.logs_where, w)
            + 4.0
            + lines(t.logs_four_ways, w);
        26.0 * 1.6 + rows * line + 2.0 * line * 0.6
    };
    let top = CARD_Y + 30.0;
    let mut size = 18.0;
    while size > 12.0 && top + height(size) > bottom {
        size -= 0.5;
    }
    let line = size * 1.35;
    c.pen.bold(x, top, t.logs_title, 26.0, theme::TEXT);
    let mut y = top + 26.0 * 1.6;
    for (body, indent) in intro {
        y = c.paragraph((x + indent, y), body, size, w - indent, theme::TEXT_MUTED, false);
    }
    y = c.paragraph((x, y + line * 0.6), t.logs_where, size, w, theme::TEXT_MUTED, false);
    let dir_size = c.pen.fit_size(t.logs_dir, size, size * 0.7, w, false);
    c.pen.text(x, y, t.logs_dir, dir_size, theme::TEXT);
    y += line;
    let dir_w = folders.iter().map(|(d, _)| c.pen.measure(d, size)).fold(0.0, f64::max) + 12.0;
    for (dir, what) in folders {
        c.pen.text(x + 16.0, y, dir, size, theme::TEXT);
        let at = x + 16.0 + dir_w;
        let what_size = c.pen.fit_size(what, size, size * 0.7, x + w - at, false);
        c.pen.text(at, y, what, what_size, theme::TEXT_MUTED);
        y += line;
    }
    c.paragraph((x, y + line * 0.6), t.logs_four_ways, size, w, theme::TEXT_MUTED, false);
}

struct Status {
    text: String,
    ink: Color,
    bold: bool,
    /// One line, cut with "…".
    path: bool,
    /// A filled dot before it: recording.
    dot: bool,
}

impl Status {
    fn new(text: impl Into<String>, ink: Color) -> Self {
        Self { text: text.into(), ink, bold: false, path: false, dot: false }
    }

    fn path(text: &str) -> Self {
        Self { path: true, ..Self::new(text, theme::TEXT_MUTED) }
    }
}

fn place(index: u8) -> (f64, f64) {
    let x = GRID_X + f64::from(index % 2) * (CARD_W + GAP);
    (x, CARD_Y + f64::from(index / 2) * (SMALL_CARD_H + GAP))
}

fn control(index: u8) -> crate::ui::Rect {
    let (x, y) = place(index);
    rect(x + CARD_W - CARD_PAD - CONTROL_W, y + CONTROL_TOP, CONTROL_W, CONTROL_H)
}

/// The name beside the control, then the hint and the status, shrunk together until they fit under it.
fn card(c: &Canvas, index: u8, name: &str, hint: &str, status: &[Status], outlined: bool) {
    let (cx, cy) = place(index);
    c.card(rect(cx, cy, CARD_W, SMALL_CARD_H), outlined.then_some(theme::DANGER));
    let (x, w) = (cx + CARD_PAD, CARD_W - 2.0 * CARD_PAD);
    let name_w = control(index).x - 12.0 - x;
    c.line(x, (cy + CONTROL_TOP, CONTROL_H), name, (24.0, name_w), theme::TEXT, true);

    let (top, bottom) = (cy + CONTROL_TOP + CONTROL_H + 10.0, cy + SMALL_CARD_H - 14.0);
    let (mut hint_size, mut status_size) = (17.0, 18.0);
    let rows = |size: f64| {
        status.iter().map(|s| if s.path { 1 } else { c.wrap(&s.text, size, w, s.bold).len() }).sum::<usize>() as f64
    };
    let fits = |hs: f64, ss: f64| {
        let hint_rows = c.wrap(hint, hs, w, false).len() as f64;
        top + hs * 0.9 + hint_rows * hs * 1.35 + 6.0 + rows(ss) * ss * 1.35 - ss * 0.35 <= bottom
    };
    while (hint_size > 12.0 || status_size > 12.0) && !fits(hint_size, status_size) {
        if status_size > hint_size {
            status_size -= 0.5;
        } else {
            hint_size -= 0.5;
        }
    }
    let y = c.paragraph((x, top + hint_size * 0.9), hint, hint_size, w, theme::TEXT_MUTED, false);
    let size = status_size;
    let mut y = y + 6.0 - hint_size * 1.35 + size * 1.35;
    for s in status {
        if s.path {
            let line = c.pen.ellipsize(&s.text, size * 0.9, w, false);
            c.pen.text(x, y, &line, size * 0.9, s.ink);
            y += size * 1.35;
            continue;
        }
        let mut at = x;
        if s.dot {
            c.pen.disc(x + size * 0.3, y - size * 0.35, size * 0.3, s.ink);
            at += size * 0.85;
        }
        y = c.paragraph((at, y), &s.text, size, x + w - at, s.ink, s.bold);
    }
}

fn session_status(t: &UiText, words: &Text, config: &Config, logs: &LogsState) -> Vec<Status> {
    if !config.session_logs {
        return vec![Status::new(t.session_record_off, theme::TEXT_MUTED)];
    }
    let Some(session) = &logs.last_session else {
        return vec![Status::new(t.no_session_yet, theme::TEXT_MUTED)];
    };
    let lines = short_card(session, &LOG_COLUMNS, words);
    lines.into_iter().take(3).enumerate().map(|(i, l)| Status { bold: i == 0, ..Status::new(l, theme::TEXT) }).collect()
}

fn record_status(t: &UiText, logs: &LogsState) -> Vec<Status> {
    let mut out = Vec::new();
    match &logs.record {
        RecordStatus::None => {}
        RecordStatus::Recording { seconds } => {
            let so_far = duration((*seconds).max(0) as u64);
            let text = fill(t.recording, &[&so_far]);
            out.push(Status { bold: true, dot: true, ..Status::new(text, theme::DANGER) });
        }
        RecordStatus::Recorded { rows } => {
            out.push(Status::new(fill(t.recorded, &[&rows.to_string()]), theme::TEXT));
        }
        RecordStatus::WriteFailed => {
            let why = fill(t.cant_write, &[&logs.record_path]);
            out.push(Status::new(fill(t.record_failed, &[&why]), theme::TEXT));
        }
        RecordStatus::StartFailed(why) => out.push(Status::new(fill(t.record_failed, &[why]), theme::TEXT)),
    }
    if !logs.record_path.is_empty() {
        out.push(Status::path(&logs.record_path));
    }
    out
}

fn save_status(t: &UiText, logs: &LogsState) -> Vec<Status> {
    let mut out = Vec::new();
    match &logs.save {
        SaveStatus::None => {}
        SaveStatus::Saved { unix, seconds } => {
            let text = fill(t.saved, &[&clock_time(*unix), &seconds.to_string()]);
            out.push(Status::new(text, theme::TEXT));
        }
        SaveStatus::Failed(why) => out.push(Status::new(fill(t.save_failed, &[why]), theme::TEXT)),
    }
    if !logs.save_path.is_empty() {
        out.push(Status::path(&logs.save_path));
    }
    out
}

fn crash_status(t: &UiText, words: &Text, logs: &LogsState) -> Vec<Status> {
    let mut out = Vec::new();
    if !logs.crash_error.is_empty() {
        let text = fill(t.crash_record_failed, &[&logs.crash_error]);
        out.push(Status { bold: true, ..Status::new(text, theme::DANGER) });
    } else if !logs.crash_note.is_empty() {
        out.push(Status { bold: true, ..Status::new(log_note(words, &logs.crash_note), theme::WARN) });
    }
    let reason =
        if logs.power_off.is_empty() { t.power_off_unknown.to_string() } else { log_note(words, &logs.power_off) };
    out.push(Status::new(format!("{}{reason}", t.row_power_off), theme::TEXT));
    out
}

fn on_off(c: &mut Canvas, index: u8, action: fn(bool) -> Action, on: bool) {
    let parts = [(action(true), c.text.on), (action(false), c.text.off)];
    c.segmented(control(index), &parts, Some(usize::from(!on)), true, 21.0);
}

pub fn draw(c: &mut Canvas, config: &Config, logs: &LogsState) {
    let t = c.text;
    let words = text(config.language);
    explanation(c);
    let session = session_status(t, words, config, logs);
    card(c, 0, t.card_session_record, t.session_record_hint, &session, false);
    on_off(c, 0, Action::SessionLogs, config.session_logs);
    let recording = matches!(logs.record, RecordStatus::Recording { .. });
    card(c, 1, t.card_direct_record, t.direct_record_hint, &record_status(t, logs), recording);
    on_off(c, 1, Action::Record, recording);
    card(c, 2, t.card_direct_save, t.direct_save_hint, &save_status(t, logs), false);
    c.button(Action::SaveNow, control(2), t.save_now, 21.0, Style::default());
    card(c, 3, t.card_crash_record, t.crash_record_hint, &crash_status(t, words, logs), false);
    on_off(c, 3, Action::CrashRecorder, config.crash_recorder);
}
