//! Saved layouts: the list on the left, what can be done with the chosen one on the right.

use comm_panel::profiles::MAX_PROFILES;
use comm_render::draw::center_baseline;
use comm_render::theme;

use crate::action::Action;
use crate::model::ProfilesView;
use crate::panel::{CARD_H, CARD_Y, GAP, PAD, WIDTH};
use crate::strings::{fill, preset_name};
use crate::ui::{rect, Canvas, Style, BUTTON_H, CARD_PAD};

const LIST_W: f64 = 640.0;
const ROW_H: f64 = 44.0;
const ROW_GAP: f64 = 4.0;
const ACTIONS_X: f64 = PAD + LIST_W + GAP;

fn list(c: &mut Canvas, view: &ProfilesView, selected: &str) {
    let t = c.text;
    let x = PAD + CARD_PAD;
    let w = LIST_W - 2.0 * CARD_PAD;
    c.card(rect(PAD, CARD_Y, LIST_W, CARD_H), None);
    c.pen.bold(x, CARD_Y + 42.0, t.card_profiles, 24.0, theme::TEXT);
    let count = fill(t.profile_count, &[&view.items.len().to_string(), &MAX_PROFILES.to_string()]);
    c.pen.right(x + w, CARD_Y + 42.0, &count, 18.0, theme::TEXT_MUTED);
    if view.items.is_empty() {
        c.paragraph((x, CARD_Y + 94.0), t.profile_none, 18.0, w, theme::TEXT_MUTED, false);
    }
    for (i, item) in view.items.iter().take(MAX_PROFILES as usize).enumerate() {
        let action = Action::ProfileRow(i as u8);
        let y = CARD_Y + 64.0 + i as f64 * (ROW_H + ROW_GAP);
        let chosen = item.id == selected;
        let active = item.id == view.active_id;
        let fill_colour = if chosen || c.is_hot(action) { theme::CONTROL_HOVER } else { theme::CONTROL };
        c.pen.fill_rounded(x, y, w, ROW_H, 12.0, fill_colour);
        if chosen {
            c.pen.stroke_rounded(x, y, w, ROW_H, 12.0, theme::ACCENT, 2.0);
        }
        // "Active" and "unsaved changes" on the right, the name in what is left.
        let mut right = x + w - 14.0;
        let baseline = center_baseline(y, ROW_H, 16.0);
        if active {
            if view.unsaved {
                right -= c.pen.right_bold(right, baseline, t.profile_unsaved, 16.0, theme::WARN) + 14.0;
            }
            right -= c.pen.right_bold(right, baseline, t.profile_active, 16.0, theme::ACCENT_TEXT) + 16.0;
        }
        c.line(x + 16.0, (y, ROW_H), &item.name, (20.0, right - (x + 16.0)), theme::TEXT, active);
        c.hit(action, rect(x, y, w, ROW_H));
    }
}

/// What the live layout is, in words.
fn live_state(c: &Canvas, view: &ProfilesView) -> (String, bool) {
    let t = c.text;
    if let Some(active) = view.items.iter().find(|p| p.id == view.active_id) {
        let mut state = format!("{}: {}", t.profile_active, active.name);
        if view.unsaved {
            state = format!("{state} · {}", t.profile_unsaved);
        }
        (state, view.unsaved)
    } else if !view.built_in.is_empty() {
        (format!("{}: {}", t.profile_built_in, preset_name(t, &view.built_in)), false)
    } else if view.unsaved {
        (t.profile_not_saved.into(), true)
    } else {
        (String::new(), false)
    }
}

fn actions(c: &mut Canvas, view: &ProfilesView, selected: &str, armed: Option<Action>) {
    let t = c.text;
    let card_w = f64::from(WIDTH) - PAD - ACTIONS_X;
    let x = ACTIONS_X + CARD_PAD;
    let w = card_w - 2.0 * CARD_PAD;
    c.card(rect(ACTIONS_X, CARD_Y, card_w, CARD_H), None);
    let chosen = view.items.iter().find(|p| p.id == selected);
    let title = chosen.map_or("-", |p| p.name.as_str());
    c.line(x, (CARD_Y + 16.0, 36.0), title, (24.0, w), theme::TEXT, true);

    let third = (w - 2.0 * 11.0) / 3.0;
    let half = (w - 11.0) / 2.0;
    let (row0, row1) = (CARD_Y + 70.0, CARD_Y + 70.0 + BUTTON_H + 11.0);
    let have_active = view.items.iter().any(|p| p.id == view.active_id);
    let room = view.items.len() < MAX_PROFILES as usize;
    let use_label = if armed == Some(Action::ProfileUse) { t.tap_again } else { t.profile_use };
    let delete_label = if armed == Some(Action::ProfileDelete) { t.profile_delete_again } else { t.profile_delete };
    for (action, label, r, enabled, primary) in [
        (Action::ProfileUse, use_label, rect(x, row0, third, BUTTON_H), chosen.is_some(), true),
        (
            Action::ProfileRename,
            t.profile_rename,
            rect(x + third + 11.0, row0, third, BUTTON_H),
            chosen.is_some(),
            false,
        ),
        (
            Action::ProfileDelete,
            delete_label,
            rect(x + 2.0 * (third + 11.0), row0, third, BUTTON_H),
            chosen.is_some(),
            false,
        ),
        (Action::ProfileNew, t.profile_new, rect(x, row1, half, BUTTON_H), room, false),
        (Action::ProfileSave, t.profile_save, rect(x + half + 11.0, row1, half, BUTTON_H), have_active, false),
    ] {
        let style = Style { selected: primary, disabled: !enabled, armed: armed == Some(action), ..Style::default() };
        c.button(action, r, label, 22.0, style);
    }

    let mut y = row1 + BUTTON_H + 44.0;
    let (state, warn) = live_state(c, view);
    if !state.is_empty() {
        let ink = if warn { theme::WARN } else { theme::TEXT_MUTED };
        let size = c.pen.fit_size(&state, 19.0, 13.0, w, true);
        c.pen.bold(x, y, &state, size, ink);
        y += 30.0;
    }
    if armed == Some(Action::ProfileUse) {
        let size = c.pen.fit_size(t.profile_tap_again, 18.0, 12.0, w, true);
        c.pen.bold(x, y, t.profile_tap_again, size, theme::DANGER);
        y += 28.0;
    }
    if !view.status.is_empty() {
        let size = c.pen.fit_size(&view.status, 18.0, 12.0, w, false);
        c.pen.text(x, y, &view.status, size, theme::TEXT);
    }
    for (text, up) in [(t.profile_presets_moved, 30.0), (t.profile_hint, 0.0)] {
        let size = c.pen.fit_size(text, 16.0, 11.0, w, false);
        c.pen.text(x, CARD_Y + CARD_H - CARD_PAD - up, text, size, theme::TEXT_MUTED);
    }
}

pub fn draw(c: &mut Canvas, view: &ProfilesView, selected: &str, armed: Option<Action>) {
    list(c, view, selected);
    actions(c, view, selected, armed);
}
