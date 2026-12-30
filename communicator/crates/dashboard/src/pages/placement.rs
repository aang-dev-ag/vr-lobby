//! Where the panel is and how it looks: the Panel, Position and Facing cards.

use comm_panel::config::{Attachment, Config};
use comm_panel::detached::clamp_curve_deg;
use comm_panel::rotation::is_facing_head;
use comm_render::theme;

use crate::action::{Action, Facing, Nudge, Spot};
use crate::apply::{matches_spot, matches_wrist_default, wrist_distance_from_default};
use crate::panel::{CARD_H, CARD_Y, GAP, PAD, WIDTH};
use crate::strings::fill;
use crate::ui::{rect, Canvas, Spin, Style, BUTTON_H, CARD_PAD};

const BUTTON_GAP: f64 = 11.0;
const PANEL_W: f64 = 448.0;
const POSITION_X: f64 = PAD + PANEL_W + GAP;
const POSITION_W: f64 = 560.0;
const FACING_X: f64 = POSITION_X + POSITION_W + GAP;

fn row_y(row: u8) -> f64 {
    CARD_Y + 64.0 + f64::from(row) * (BUTTON_H + BUTTON_GAP)
}

fn title(c: &Canvas, x: f64, text: &str) -> f64 {
    c.pen.bold(x, CARD_Y + 42.0, text, 24.0, theme::TEXT)
}

/// A muted label at the left of a row.
fn label(c: &Canvas, x: f64, row: u8, text: &str, max: f64) {
    c.line(x, (row_y(row), BUTTON_H), text, (24.0, max), theme::TEXT_MUTED, false);
}

/// The current values, small, at the right of a card's title line.
fn now(c: &Canvas, right: f64, text: &str, max: f64) {
    let size = c.pen.fit_size(text, 18.0, 12.0, max, false);
    c.pen.right(right, CARD_Y + 40.0, text, size, theme::TEXT_MUTED);
}

/// Whole units, with a real minus sign.
fn signed(value: f64) -> String {
    let whole = value.round() as i64;
    if whole < 0 {
        format!("−{}", -whole)
    } else {
        whole.to_string()
    }
}

fn panel_card(c: &mut Canvas, config: &Config) {
    let t = c.text;
    let x = PAD + 140.0;
    let control_w = 288.0;
    c.card(rect(PAD, CARD_Y, PANEL_W, CARD_H), None);
    title(c, PAD + CARD_PAD, t.card_panel);
    for (row, text) in [t.row_show, t.row_size, t.row_opacity, t.row_clock].into_iter().enumerate() {
        label(c, PAD + CARD_PAD, row as u8, text, 108.0);
    }
    let show = [(Action::Show(true), t.on), (Action::Show(false), t.off)];
    c.segmented(rect(x, row_y(0), 260.0, BUTTON_H), &show, Some(usize::from(!config.visible)), true, 24.0);
    let size = format!("{:.0} cm", config.width_m * 100.0);
    c.stepper(rect(x, row_y(1), control_w, BUTTON_H), &size, [Action::Size(-1), Action::Size(1)]);
    let opacity = format!("{:.0}%", config.alpha * 100.0);
    c.stepper(rect(x, row_y(2), control_w, BUTTON_H), &opacity, [Action::Opacity(-1), Action::Opacity(1)]);
    let clocks = [(Action::Clock(0), t.off), (Action::Clock(12), t.clock_12), (Action::Clock(24), t.clock_24)];
    let selected = match config.clock_format {
        12 => 1,
        24 => 2,
        _ => 0,
    };
    c.segmented(rect(x, row_y(3), control_w, BUTTON_H), &clocks, Some(selected), true, 24.0);
    c.button(Action::Reset, rect(x, row_y(4), control_w, BUTTON_H), t.reset, 24.0, Style::default());
}

/// "Now x −15 y −12 z 50 cm": where the panel is, in the terms its buttons move it.
fn where_it_is(c: &Canvas, config: &Config) -> String {
    let t = c.text;
    let xyz = |x: f64, y: f64, z: f64| {
        let (x, y, z) = (signed(x * 100.0), signed(y * 100.0), signed(z * 100.0));
        format!("{}  {} {x}  {} {y}  {} {z} cm", t.position_now, t.pos_x, t.pos_y, t.pos_z)
    };
    match config.attachment {
        Attachment::Head => xyz(config.pos_x, config.pos_y, -config.pos_z),
        Attachment::Detached if !config.detached_pose.valid => t.room_not_placed.into(),
        // Standing space: the origin is SteamVR's, on the floor.
        Attachment::Detached => {
            let m = &config.detached_pose.m;
            xyz(m[0][3], m[1][3], m[2][3])
        }
        // On a wrist the buttons move along the panel's own axes, so a distance says more than controller coordinates.
        Attachment::LeftWrist | Attachment::RightWrist => {
            let cm = signed(wrist_distance_from_default(config.selected_wrist()) * 100.0);
            format!("{}  {}", t.position_now, fill(t.wrist_offset, &[&cm]))
        }
    }
}

fn position_buttons(c: &mut Canvas, config: &Config) {
    let t = c.text;
    let x = POSITION_X + CARD_PAD;
    let w = POSITION_W - 2.0 * CARD_PAD;
    let spot_w = (w - 2.0 * BUTTON_GAP) / 3.0;
    let column = |i: u8| x + f64::from(i) * (spot_w + BUTTON_GAP);
    match config.attachment {
        Attachment::Detached => {
            c.button(Action::BringInFront, rect(x, row_y(1), w, BUTTON_H), t.bring_in_front, 24.0, Style::default());
            c.line(x, (row_y(2), BUTTON_H), t.room_hint, (20.0, w), theme::TEXT_MUTED, false);
        }
        Attachment::LeftWrist | Attachment::RightWrist => {
            let style = Style::selected(matches_wrist_default(config.selected_wrist()));
            c.button(Action::WristDefault, rect(x, row_y(1), w, BUTTON_H), t.wrist_preset, 24.0, style);
        }
        Attachment::Head => {
            // Placed as they are seen.
            for (spot, label, col, row) in [
                (Spot::LeftTop, t.top_left, 0, 1),
                (Spot::RightTop, t.top_right, 2, 1),
                (Spot::LeftBottom, t.bottom_left, 0, 2),
                (Spot::CenterBottom, t.bottom_center, 1, 2),
                (Spot::RightBottom, t.bottom_right, 2, 2),
            ] {
                let style = Style::selected(matches_spot(spot, config));
                c.button(Action::Spot(spot), rect(column(col), row_y(row), spot_w, BUTTON_H), label, 24.0, style);
            }
        }
    }
}

fn position_card(c: &mut Canvas, config: &Config) {
    let t = c.text;
    let x = POSITION_X + CARD_PAD;
    let w = POSITION_W - 2.0 * CARD_PAD;
    c.card(rect(POSITION_X, CARD_Y, POSITION_W, CARD_H), None);
    let title_w = title(c, x, t.row_position);
    now(c, x + w, &where_it_is(c, config), w - title_w - 16.0);
    label(c, x, 0, t.row_attachment, 98.0);
    let attach = [Attachment::Head, Attachment::LeftWrist, Attachment::RightWrist, Attachment::Detached];
    let parts = [
        (Action::Attach(attach[0]), t.attach_head),
        (Action::Attach(attach[1]), t.attach_left),
        (Action::Attach(attach[2]), t.attach_right),
        (Action::Attach(attach[3]), t.attach_room),
    ];
    let selected = attach.iter().position(|&a| a == config.attachment);
    c.segmented(rect(x + 110.0, row_y(0), w - 110.0, BUTTON_H), &parts, selected, true, 24.0);
    position_buttons(c, config);

    // The nudges: a cross for left, right, up and down, nearer and farther beside it.
    const ARROW_W: f64 = 106.0;
    const DEPTH_W: f64 = 170.0;
    c.line(x, (row_y(3), BUTTON_H), t.row_nudge, (20.0, ARROW_W), theme::TEXT_MUTED, false);
    let column = |i: u8| x + f64::from(i) * (ARROW_W + BUTTON_GAP);
    for (to, label, col, row) in [
        (Nudge::Up, t.move_up, 1, 3),
        (Nudge::Left, t.move_left, 0, 4),
        (Nudge::Down, t.move_down, 1, 4),
        (Nudge::Right, t.move_right, 2, 4),
    ] {
        c.button(Action::Move(to), rect(column(col), row_y(row), ARROW_W, BUTTON_H), label, 24.0, Style::default());
    }
    for (to, label, row) in [(Nudge::Near, t.nearer, 3), (Nudge::Far, t.farther, 4)] {
        let r = rect(x + w - DEPTH_W, row_y(row), DEPTH_W, BUTTON_H);
        c.button(Action::Move(to), r, label, 24.0, Style::default());
    }
}

/// The two rows under the facing buttons, which depend on what the panel is attached to.
fn facing_extras(c: &mut Canvas, config: &Config, x: f64, w: f64) {
    let t = c.text;
    let right = x + w;
    let control_w = 288.0;
    match config.attachment {
        Attachment::Detached => {
            c.button(Action::FaceMe, rect(x, row_y(3), w, BUTTON_H), t.face_me, 24.0, Style::default());
            label(c, x, 4, t.row_curve, w - control_w - 12.0);
            let degrees = format!("{}°", clamp_curve_deg(f64::from(config.detached_curve_deg)));
            let r = rect(right - control_w, row_y(4), control_w, BUTTON_H);
            c.stepper(r, &degrees, [Action::Curve(-1), Action::Curve(1)]);
        }
        Attachment::LeftWrist | Attachment::RightWrist => {
            label(c, x, 3, t.row_wrist_fade, w - 260.0 - 12.0);
            label(c, x, 4, t.row_fade_angle, w - control_w - 12.0);
            let parts = [(Action::Fade(true), t.on), (Action::Fade(false), t.off)];
            let selected = Some(usize::from(!config.wrist_fade));
            c.segmented(rect(right - 260.0, row_y(3), 260.0, BUTTON_H), &parts, selected, true, 24.0);
            // From where it starts to fade to where it is gone.
            let range = format!("{:.0}–{:.0}°", config.wrist_fade_end_deg - 30.0, config.wrist_fade_end_deg);
            let r = rect(right - control_w, row_y(4), control_w, BUTTON_H);
            c.stepper(r, &range, [Action::FadeAngle(-1), Action::FadeAngle(1)]);
        }
        Attachment::Head => {
            let half = (w - BUTTON_GAP) / 2.0;
            let r = rect(x, row_y(3), half, BUTTON_H);
            c.button(Action::FaceMe, r, t.face_me, 24.0, Style::selected(is_facing_head(config)));
            let forward = (config.yaw_deg, config.pitch_deg, config.roll_deg) == (0.0, 0.0, 0.0);
            let r = rect(x + half + BUTTON_GAP, row_y(3), half, BUTTON_H);
            c.button(Action::FaceForward, r, t.face_forward, 24.0, Style::selected(forward));
        }
    }
}

fn facing_card(c: &mut Canvas, config: &Config, angle_step: u8) {
    let t = c.text;
    let card_w = f64::from(WIDTH) - PAD - FACING_X;
    let x = FACING_X + CARD_PAD;
    let w = card_w - 2.0 * CARD_PAD;
    c.card(rect(FACING_X, CARD_Y, card_w, CARD_H), None);
    let title_w = title(c, x, t.card_facing);
    // A room pose has no yaw, pitch or roll of its own.
    if config.attachment != Attachment::Detached {
        let (yaw, pitch, roll) = match config.attachment {
            Attachment::Head => (config.yaw_deg, config.pitch_deg, config.roll_deg),
            _ => {
                let pose = config.selected_wrist();
                (pose.yaw, pose.pitch, pose.roll)
            }
        };
        let text = format!(
            "{}  {} {}°  {} {}°  {} {}°",
            t.position_now,
            t.yaw_name,
            signed(yaw),
            t.pitch_name,
            signed(pitch),
            t.roll_name,
            signed(roll)
        );
        now(c, x + w, &text, w - title_w - 16.0);
    }

    let arrow_w = (w - 2.0 * BUTTON_GAP) / 3.0;
    let column = |i: u8| x + f64::from(i) * (arrow_w + BUTTON_GAP);
    for (facing, label, col, row, spin) in [
        (Facing::RollLeft, t.roll_left, 0, 0, Some(Spin::CounterClockwise)),
        (Facing::PitchUp, t.pitch_up, 1, 0, None),
        (Facing::RollRight, t.roll_right, 2, 0, Some(Spin::Clockwise)),
        (Facing::YawLeft, t.yaw_left, 0, 1, None),
        (Facing::PitchDown, t.pitch_down, 1, 1, None),
        (Facing::YawRight, t.yaw_right, 2, 1, None),
    ] {
        let r = rect(column(col), row_y(row), arrow_w, BUTTON_H);
        c.button(Action::Turn(facing), r, label, 24.0, Style { spin, ..Style::default() });
    }
    let steps = [(Action::AngleStep(1), t.angle_step_1), (Action::AngleStep(5), t.angle_step_5)];
    c.segmented(rect(x, row_y(2), w, BUTTON_H), &steps, Some(usize::from(angle_step == 5)), true, 24.0);
    facing_extras(c, config, x, w);
}

pub fn draw(c: &mut Canvas, config: &Config, angle_step: u8) {
    panel_card(c, config);
    position_card(c, config);
    facing_card(c, config, angle_step);
}
