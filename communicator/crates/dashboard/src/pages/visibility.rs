//! When the wrist panel shows, and what goes with staying out of the way.

use comm_panel::config::{Attachment, Config};
use comm_panel::WristShow;
use comm_render::theme;

use crate::action::Action;
use crate::panel::{CARD_H, CARD_Y, GAP, PAD, WIDTH};
use crate::ui::{rect, Canvas, Style, BUTTON_H, CARD_PAD};

const BUTTON_GAP: f64 = 11.0;
const CARD_W: f64 = (WIDTH as f64 - 2.0 * PAD - 2.0 * GAP) / 3.0;
const INNER: f64 = CARD_W - 2.0 * CARD_PAD;
const CONTROL_W: f64 = 260.0;

fn row_y(row: u8) -> f64 {
    CARD_Y + 64.0 + f64::from(row) * (BUTTON_H + BUTTON_GAP)
}

/// Draws the card and its title; the left edge of what goes in it.
fn card(c: &mut Canvas, column: u8, title: &str) -> f64 {
    let left = PAD + f64::from(column) * (CARD_W + GAP);
    c.card(rect(left, CARD_Y, CARD_W, CARD_H), None);
    c.pen.bold(left + CARD_PAD, CARD_Y + 42.0, title, 24.0, theme::TEXT);
    left + CARD_PAD
}

fn label(c: &Canvas, x: f64, row: u8, text: &str) {
    c.line(x, (row_y(row), BUTTON_H), text, (22.0, INNER - CONTROL_W - 10.0), theme::TEXT_MUTED, false);
}

fn control(x: f64, row: u8) -> crate::ui::Rect {
    rect(x + INNER - CONTROL_W, row_y(row), CONTROL_W, BUTTON_H)
}

fn switch(c: &mut Canvas, x: f64, row: u8, text: &str, on: bool, to: fn(bool) -> Action) {
    label(c, x, row, text);
    let parts = [(to(true), c.text.on), (to(false), c.text.off)];
    c.segmented(control(x, row), &parts, Some(usize::from(!on)), true, 24.0);
}

/// What a press on a stepper's end does.
type Step = fn(i8) -> Action;

fn limits_card(c: &mut Canvas, config: &Config) {
    let t = c.text;
    let x = card(c, 0, t.card_show_when);
    let show = &config.wrist_show;
    label(c, x, 0, t.row_show_wrist);
    let parts = [(Action::Fade(true), t.show_looking), (Action::Fade(false), t.show_always)];
    c.segmented(control(x, 0), &parts, Some(usize::from(!config.wrist_fade)), true, 22.0);
    let rows: [(&str, String, Step); 4] = [
        (t.row_face_limit, format!("{:.0}°", show.face_deg), Action::FaceLimit),
        (t.row_look_limit, format!("{:.0}°", show.look_deg), Action::LookLimit),
        (t.row_distance_limit, format!("{:.0} cm", show.distance_m * 100.0), Action::DistanceLimit),
        (t.row_delay, format!("{:.1} s", show.delay_s), Action::Delay),
    ];
    for (row, (text, value, action)) in (1..).zip(rows) {
        label(c, x, row, text);
        c.stepper(control(x, row), &value, [action(-1), action(1)]);
    }
}

fn pose_card(c: &mut Canvas, config: &Config) {
    let t = c.text;
    let x = card(c, 1, t.card_pose);
    let recorded = config.wrist_show.face_dir != WristShow::default().face_dir;
    let on_wrist = matches!(config.attachment, Attachment::LeftWrist | Attachment::RightWrist);
    let y = c.paragraph((x, CARD_Y + 86.0), t.pose_hint, 21.0, INNER, theme::TEXT, false);
    let state = if !on_wrist {
        t.pose_not_on_wrist
    } else if recorded {
        t.pose_own
    } else {
        t.pose_default
    };
    c.paragraph((x, y + 14.0), state, 20.0, INNER, theme::TEXT_MUTED, false);
    let record = Style { disabled: !on_wrist, ..Style::primary() };
    c.button(Action::RecordPose, rect(x, row_y(3), INNER, BUTTON_H), t.record_pose, 26.0, record);
    let forget = Style { disabled: !recorded, ..Style::default() };
    c.button(Action::ForgetPose, rect(x, row_y(4), INNER, BUTTON_H), t.forget_pose, 24.0, forget);
}

fn quiet_card(c: &mut Canvas, config: &Config) {
    let t = c.text;
    let x = card(c, 2, t.card_quiet);
    switch(c, x, 0, t.row_mute_away, config.mute_when_away, Action::MuteWhenAway);
    switch(c, x, 1, t.row_warnings, config.warning_colors, Action::Warnings);
    switch(c, x, 2, t.row_transparent, config.transparent, Action::Transparent);
    switch(c, x, 3, t.row_show, config.visible, Action::Show);
}

pub fn draw(c: &mut Canvas, config: &Config) {
    limits_card(c, config);
    pose_card(c, config);
    quiet_card(c, config);
}
