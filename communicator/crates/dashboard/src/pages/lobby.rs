//! The voice connection to the friend: who is there, the microphone, and which lobby.

use comm_core::store::LobbyState;
use comm_core::text::{text, Text};
use comm_render::theme::{self, Color};

use crate::action::Action;
use crate::model::{LobbyView, View};
use crate::panel::{CARD_H, CARD_Y, GAP, PAD, WIDTH};
use crate::strings::fill;
use crate::ui::{rect, Canvas, Style, BUTTON_H, CARD_PAD};

const VOICE_W: f64 = 760.0;
const INVITE_X: f64 = PAD + VOICE_W + GAP;

/// `m:ss`, or `h:mm:ss` from an hour.
pub fn duration(seconds: u64) -> String {
    let (h, m, s) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}

fn state_line(c: &Canvas, words: &Text, lobby: &LobbyView) -> (String, Color) {
    match lobby.state {
        LobbyState::Off => (c.text.lobby_disabled.into(), theme::TEXT_MUTED),
        LobbyState::Reaching => (words.lobby_reaching.into(), theme::WARN),
        LobbyState::Waiting => (words.lobby_waiting.into(), theme::WARN),
        LobbyState::Connecting => (words.lobby_connecting.into(), theme::WARN),
        LobbyState::Connected => (fill(c.text.lobby_in_call, &[&duration(lobby.connected_s)]), theme::SUCCESS),
    }
}

/// A person's row: a dot that lights while they talk, the name, and what is up with them.
fn person(c: &Canvas, y: f64, name: &str, talking: bool, note: (&str, Color)) {
    let x = PAD + CARD_PAD;
    let pen = &c.pen;
    pen.fill_rounded(x, y, VOICE_W - 2.0 * CARD_PAD, 62.0, 14.0, theme::CONTROL);
    pen.disc(x + 32.0, y + 31.0, 11.0, if talking { theme::SUCCESS } else { theme::BORDER });
    if talking {
        pen.stroke_rounded(x + 15.0, y + 14.0, 34.0, 34.0, 17.0, theme::SUCCESS, 2.0);
    }
    c.line(x + 62.0, (y, 62.0), name, (26.0, 420.0), theme::TEXT, true);
    let size = pen.fit_size(note.0, 20.0, 14.0, 200.0, true);
    pen.right_bold(x + VOICE_W - 2.0 * CARD_PAD - 18.0, y + 31.0 + size * 0.36, note.0, size, note.1);
}

fn voice_card(c: &mut Canvas, view: &View) {
    let t = c.text;
    let words = text(view.config.language);
    let lobby = view.lobby;
    let x = PAD + CARD_PAD;
    let w = VOICE_W - 2.0 * CARD_PAD;
    c.card(rect(PAD, CARD_Y, VOICE_W, CARD_H), None);
    c.pen.bold(x, CARD_Y + 42.0, t.card_connection, 24.0, theme::TEXT);

    let (line, ink) = state_line(c, words, lobby);
    c.pen.disc(x + 12.0, CARD_Y + 90.0, 12.0, ink);
    c.line(x + 40.0, (CARD_Y + 68.0, 44.0), &line, (34.0, w - 40.0), theme::TEXT, true);

    let connected = lobby.state == LobbyState::Connected;
    let friend = if lobby.friend.is_empty() { words.lobby_friend } else { &lobby.friend };
    let friend_note = if !connected {
        ("", theme::TEXT_MUTED)
    } else if lobby.friend_muted {
        (words.lobby_friend_muted, theme::WARN)
    } else if lobby.friend_talking {
        (words.lobby_talking, theme::SUCCESS)
    } else {
        ("", theme::TEXT_MUTED)
    };
    person(c, CARD_Y + 128.0, friend, connected && lobby.friend_talking, friend_note);
    let muted = view.config.lobby.muted;
    let own_note = if muted {
        (words.lobby_mic_muted, theme::DANGER)
    } else if lobby.talking {
        (words.lobby_talking, theme::SUCCESS)
    } else {
        ("", theme::TEXT_MUTED)
    };
    person(c, CARD_Y + 200.0, t.you, lobby.talking && !muted, own_note);

    if !lobby.problem.is_empty() {
        c.paragraph((x, CARD_Y + 292.0), &lobby.problem, 18.0, w, theme::DANGER, true);
    }

    let row = CARD_Y + CARD_H - CARD_PAD - BUTTON_H;
    let upper = row - BUTTON_H - 11.0;
    for (y, label) in [(upper, t.row_microphone), (row, t.row_voice)] {
        c.line(x, (y, BUTTON_H), label, (24.0, 190.0), theme::TEXT_MUTED, false);
    }
    let mic = [(Action::Mute(false), t.mic_live), (Action::Mute(true), t.mic_muted)];
    c.segmented(rect(x + 210.0, upper, w - 210.0, BUTTON_H), &mic, Some(usize::from(muted)), true, 26.0);
    let voice = [(Action::VoiceEnabled(true), t.on), (Action::VoiceEnabled(false), t.off)];
    let selected = Some(usize::from(!view.config.lobby.enabled));
    c.segmented(rect(x + 210.0, row, w - 210.0, BUTTON_H), &voice, selected, true, 26.0);
}

fn invite_card(c: &mut Canvas, view: &View, armed: bool) {
    let t = c.text;
    let settings = &view.config.lobby;
    let card_w = f64::from(WIDTH) - PAD - INVITE_X;
    let x = INVITE_X + CARD_PAD;
    let w = card_w - 2.0 * CARD_PAD;
    c.card(rect(INVITE_X, CARD_Y, card_w, CARD_H), None);
    c.pen.bold(x, CARD_Y + 42.0, t.card_invite, 24.0, theme::TEXT);

    let joining = !settings.invite.is_empty();
    let line = if joining {
        t.joining_invite
    } else if view.lobby.own_invite.is_empty() {
        t.hosting_wait
    } else {
        t.hosting_invite
    };
    let mut y = c.paragraph((x, CARD_Y + 86.0), line, 22.0, w, theme::TEXT, false) + 6.0;
    if !joining {
        // One unbroken word, so cut by characters.
        let chars: Vec<char> = view.lobby.own_invite.chars().collect();
        for piece in chars.chunks(52).take(4) {
            let piece: String = piece.iter().collect();
            let size = c.pen.fit_size(&piece, 20.0, 12.0, w, false);
            c.pen.text(x, y, &piece, size, theme::ACCENT_TEXT);
            y += 27.0;
        }
    }
    let hint_y = CARD_Y + 232.0;
    c.paragraph((x, hint_y.max(y + 8.0)), t.invite_hint, 17.0, w, theme::TEXT_MUTED, false);

    let row = CARD_Y + CARD_H - CARD_PAD - BUTTON_H;
    let upper = row - BUTTON_H - 11.0;
    let half = (w - 11.0) / 2.0;
    c.button(Action::TypeInvite, rect(x, upper, half, BUTTON_H), t.type_invite, 24.0, Style::default());
    let forget = Style { disabled: !joining, armed, ..Style::default() };
    let label = if armed { t.tap_again } else { t.forget_invite };
    c.button(Action::ForgetInvite, rect(x + half + 11.0, upper, half, BUTTON_H), label, 24.0, forget);

    let name = format!("{}: {}", t.row_name, settings.name);
    c.line(x, (row, BUTTON_H), &name, (24.0, half), theme::TEXT, true);
    let r = rect(x + half + 11.0, row, half, BUTTON_H);
    c.button(Action::ChangeName, r, t.change_name, 24.0, Style::default());
}

pub fn draw(c: &mut Canvas, view: &View, armed: Option<Action>) {
    voice_card(c, view);
    invite_card(c, view, armed == Some(Action::ForgetInvite));
}
