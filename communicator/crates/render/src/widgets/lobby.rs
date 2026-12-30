//! The lobby card: whether your friend is there, who is talking and whether your microphone is on.

use comm_core::metric::id;
use comm_core::store::LobbyState;
use comm_core::text::ENGLISH;

use crate::context::WidgetContext;
use crate::draw::Pen;
use crate::graph::{duration, CARD_W, IN_R, IN_X, LINE_H, TOP};
use crate::theme::{self, Color};

fn state_text(ctx: &WidgetContext) -> (&'static str, Color) {
    let t = &ENGLISH;
    match ctx.lobby_state() {
        LobbyState::Off => (t.lobby_off, theme::TEXT_MUTED),
        LobbyState::Reaching => (t.lobby_reaching, theme::WARN),
        LobbyState::Waiting => (t.lobby_waiting, theme::WARN),
        LobbyState::Connecting => (t.lobby_connecting, theme::WARN),
        LobbyState::Connected => (t.lobby_connected, theme::SUCCESS),
    }
}

/// A microphone about 14 px tall; crossed out when muted.
fn microphone(pen: &Pen, x: f64, baseline: f64, c: Color, muted: bool) {
    pen.fill_rounded(x + 4.0, baseline - 13.0, 6.0, 9.0, 3.0, c);
    pen.save();
    pen.color(c);
    pen.cr.set_line_width(1.6);
    pen.cr.new_sub_path();
    pen.cr.arc(x + 7.0, baseline - 7.0, 6.0, 0.0, std::f64::consts::PI);
    pen.stroke();
    pen.cr.move_to(x + 7.0, baseline - 1.0);
    pen.cr.line_to(x + 7.0, baseline + 2.0);
    pen.stroke();
    if muted {
        pen.color(theme::DANGER);
        pen.cr.set_line_width(2.2);
        pen.cr.move_to(x, baseline - 14.0);
        pen.cr.line_to(x + 14.0, baseline + 1.0);
        pen.stroke();
    }
    pen.restore();
}

pub fn draw(pen: &Pen, x: f64, y: f64, ctx: &WidgetContext) {
    let t = &ENGLISH;
    let (cx, right, top) = (x + IN_X + 8.0, x + IN_R, y + TOP);
    let (state, color) = state_text(ctx);
    let width = pen.right(right, top + 17.0, state, 15.0, color);
    pen.dot(right - width - 10.0, top + 12.0, color);

    let connected = ctx.lobby_state() == LobbyState::Connected;
    let friend_y = top + 20.0 + LINE_H + 6.0;
    let speaking = connected && ctx.i(id::LOBBY_FRIEND_SPEAKING) != 0;
    let name = match ctx.s(id::LOBBY_FRIEND_NAME) {
        "" => t.lobby_friend,
        name => name,
    };
    // The friend's disc: ringed while they talk.
    let (dx, dy) = (cx + 11.0, friend_y - 7.0);
    pen.disc(dx, dy, 8.0, if connected { theme::ACCENT } else { theme::CONTROL_HOVER });
    if speaking {
        pen.color(theme::SUCCESS);
        pen.cr.set_line_width(3.0);
        pen.cr.new_sub_path();
        pen.cr.arc(dx, dy, 11.5, 0.0, 2.0 * std::f64::consts::PI);
        pen.stroke();
    }
    let status = if !connected {
        ""
    } else if ctx.i(id::LOBBY_FRIEND_MUTED) != 0 {
        t.lobby_friend_muted
    } else if speaking {
        t.lobby_talking
    } else {
        ""
    };
    let status_w = pen.right(right, friend_y, status, 14.0, theme::TEXT_MUTED);
    let room = right - status_w - 12.0 - (cx + 30.0);
    let name = pen.ellipsize(name, 20.0, room, true);
    let name_color = if connected { theme::TEXT } else { theme::TEXT_MUTED };
    pen.bold(cx + 30.0, friend_y, &name, 20.0, name_color);

    let mic_y = friend_y + LINE_H + 8.0;
    let muted = ctx.i(id::LOBBY_MUTED) != 0;
    let talking = !muted && ctx.i(id::LOBBY_SPEAKING) != 0;
    microphone(pen, cx + 4.0, mic_y, if talking { theme::SUCCESS } else { theme::TEXT_MUTED }, muted);
    let label = if muted { t.lobby_mic_muted } else { t.lobby_mic_on };
    pen.text(cx + 30.0, mic_y, label, 15.0, if muted { theme::DANGER } else { theme::TEXT_MUTED });
    if connected && ctx.ok(id::LOBBY_CONNECTED_S) {
        let time = duration(ctx.i(id::LOBBY_CONNECTED_S) as f64);
        pen.right(right.min(x + CARD_W), mic_y, &time, 14.0, theme::TEXT_MUTED);
    }
}
