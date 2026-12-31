//! The top row: the title, the page switch, the update bar and the "panel shown" pill.

use comm_render::draw::center_baseline;
use comm_render::theme::{self, Color};

use crate::action::{Action, Page, UpdateButton};
use crate::model::{UpdateState, UpdateStatus, View};
use crate::panel::{HEADER_H, HEADER_Y, PAD, WIDTH};
use crate::strings::{fill, UiText};
use crate::ui::{rect, Canvas, Rect, Style, BUTTON_H, CARD_PAD};

const SWITCH_W: f64 = 630.0;
const TITLE_SIZE: f64 = 28.0;

fn page_label(t: &'static UiText, page: Page) -> &'static str {
    match page {
        Page::Lobby => t.page_lobby,
        Page::Placement => t.page_placement,
        Page::Visibility => t.page_visibility,
        Page::Layout => t.page_layout,
        Page::Profiles => t.page_profiles,
        Page::Logs => t.page_logs,
    }
}

/// "Panel shown" in green with a dot, or "hidden" in grey with a ring: never by colour alone. Returns its left edge.
fn pill(c: &Canvas, shown: bool) -> f64 {
    let pen = &c.pen;
    let label = if shown { c.text.panel_shown } else { c.text.panel_hidden };
    let (size, h) = (20.0, 42.0);
    let w = pen.measure_bold(label, size) + 58.0;
    let (x, y) = (f64::from(WIDTH) - PAD - w, HEADER_Y + (HEADER_H - h) / 2.0);
    pen.fill_rounded(x, y, w, h, h / 2.0, if shown { theme::SUCCESS_TINT } else { theme::CONTROL });
    let ink = if shown { theme::SUCCESS } else { theme::TEXT_MUTED };
    if shown {
        pen.disc(x + 24.0, y + h / 2.0, 6.5, ink);
    } else {
        pen.color(ink);
        pen.cr.set_line_width(2.5);
        pen.cr.new_sub_path();
        pen.cr.arc(x + 24.0, y + h / 2.0, 5.5, 0.0, std::f64::consts::TAU);
        pen.stroke();
    }
    pen.bold(x + 40.0, center_baseline(y, h, size), label, size, ink);
    x
}

struct Bar {
    text: String,
    ink: Color,
    bold: bool,
    border: Option<Color>,
    buttons: Vec<UpdateButton>,
}

fn bar_content(t: &UiText, update: &UpdateStatus, confirming: bool) -> Bar {
    use UpdateButton as B;
    let mut bar = Bar { text: String::new(), ink: theme::TEXT_MUTED, bold: false, border: None, buttons: Vec::new() };
    let check = if update.checking { vec![] } else { vec![B::CheckNow] };
    match &update.state {
        UpdateState::Available { latest, .. } if confirming => {
            bar.text = fill(t.update_confirm, &[latest]);
            (bar.ink, bar.bold, bar.border) = (theme::TEXT, true, Some(theme::ACCENT));
            bar.buttons = vec![B::ConfirmNo, B::ConfirmYes];
        }
        UpdateState::Unknown => {
            bar.text = if update.checking { t.update_checking.into() } else { update.current.clone() };
            bar.buttons = check;
        }
        UpdateState::UpToDate => {
            bar.text = fill(t.update_up_to_date, &[&update.current]);
            bar.buttons = check;
        }
        UpdateState::Available { latest, installable } => {
            bar.text = fill(t.update_available, &[latest]);
            (bar.ink, bar.bold, bar.border) = (theme::ACCENT_TEXT, true, Some(theme::ACCENT));
            bar.buttons = check;
            if *installable {
                bar.buttons.push(B::Install);
            } else {
                bar.text = format!("{}  {}", bar.text, t.update_manual);
            }
        }
        UpdateState::Installing => {
            let text = format!("{}. {}", t.update_installing, t.update_confirm_hint);
            (bar.text, bar.ink) = (text, theme::TEXT);
        }
        UpdateState::Installed { version } => {
            bar.text = fill(t.update_installed, &[version]);
            (bar.ink, bar.bold) = (theme::SUCCESS, true);
            bar.buttons = vec![B::Dismiss];
        }
        UpdateState::CheckFailed(why) => {
            bar.text = format!("{} {why}", t.update_check_failed);
            (bar.ink, bar.bold) = (theme::DANGER, true);
            bar.buttons = check;
        }
        UpdateState::InstallFailed(why) => {
            bar.text = format!("{} {why}", t.update_install_failed);
            (bar.ink, bar.bold, bar.border) = (theme::DANGER, true, Some(theme::DANGER));
            bar.buttons = vec![B::Retry, B::Dismiss];
        }
    }
    bar
}

fn button_label(t: &'static UiText, button: UpdateButton) -> &'static str {
    match button {
        UpdateButton::CheckNow => t.update_check_now,
        UpdateButton::Install => t.update_button,
        UpdateButton::ConfirmYes => t.update_confirm_yes,
        UpdateButton::ConfirmNo => t.update_confirm_no,
        UpdateButton::Retry => t.update_retry,
        UpdateButton::Dismiss => t.update_dismiss,
    }
}

/// The text fits left of the buttons: one line if it can, else up to three smaller ones.
fn bar_text(c: &Canvas, r: Rect, bar: &Bar) {
    let pen = &c.pen;
    let size = pen.fit_size(&bar.text, 22.0, 17.0, r.w, bar.bold);
    if pen.measure_in(&bar.text, size, bar.bold) <= r.w {
        pen.text_in(r.x, center_baseline(r.y, r.h, size), &bar.text, size, bar.ink, bar.bold);
        return;
    }
    let mut size = 18.0;
    let mut lines = c.wrap(&bar.text, size, r.w, bar.bold);
    while lines.len() > 3 && size > 13.0 {
        size -= 1.0;
        lines = c.wrap(&bar.text, size, r.w, bar.bold);
    }
    lines.truncate(3);
    let line_h = size * 1.3;
    let top = r.y + (r.h - lines.len() as f64 * line_h) / 2.0;
    for (i, line) in lines.iter().enumerate() {
        let line = pen.ellipsize(line, size, r.w, bar.bold);
        pen.text_in(r.x, center_baseline(top + i as f64 * line_h, line_h, size), &line, size, bar.ink, bar.bold);
    }
}

fn update_bar(c: &mut Canvas, update: &UpdateStatus, confirming: bool, (left, right): (f64, f64)) {
    let bar = bar_content(c.text, update, confirming);
    c.card(rect(left, HEADER_Y, right - left, HEADER_H), bar.border);
    let y = HEADER_Y + (HEADER_H - BUTTON_H) / 2.0;
    let mut x = right - 8.0;
    for &button in bar.buttons.iter().rev() {
        let label = button_label(c.text, button);
        let w = c.pen.measure_bold(label, 20.0) + 32.0;
        x -= w;
        let primary = matches!(button, UpdateButton::Install | UpdateButton::ConfirmYes);
        let style = if primary { Style::primary() } else { Style::default() };
        c.button(Action::Update(button), rect(x, y, w, BUTTON_H), label, 20.0, style);
        x -= 10.0;
    }
    let text_right = if bar.buttons.is_empty() { right - CARD_PAD } else { x - 4.0 };
    let text_left = left + CARD_PAD;
    bar_text(c, rect(text_left, HEADER_Y + 4.0, text_right - text_left, HEADER_H - 8.0), &bar);
}

pub fn draw(c: &mut Canvas, view: &View, page: Page, confirming: bool) {
    let pill_left = pill(c, view.config.visible);
    c.pen.bold(PAD, center_baseline(HEADER_Y, HEADER_H, TITLE_SIZE), c.text.title, TITLE_SIZE, theme::TEXT);
    let switch_x = PAD + c.pen.measure_bold(c.text.title, TITLE_SIZE) + 20.0;
    let parts = Page::ALL.map(|p| (Action::Page(p), page_label(c.text, p)));
    let selected = Page::ALL.iter().position(|&p| p == page);
    let y = HEADER_Y + (HEADER_H - BUTTON_H) / 2.0;
    c.segmented(rect(switch_x, y, SWITCH_W, BUTTON_H), &parts, selected, true, 21.0);
    update_bar(c, view.update, confirming, (switch_x + SWITCH_W + 20.0, pill_left - 20.0));
}
