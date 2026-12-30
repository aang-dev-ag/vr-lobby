//! The bottom row: language, autostart and quit, with one line of explanation under them.

use comm_core::text::Lang;
use comm_render::draw::center_baseline;
use comm_render::theme;

use crate::action::{Action, Page};
use crate::model::{Autostart, View};
use crate::panel::{FOOTER_Y, HEIGHT, PAD, WIDTH};
use crate::ui::{rect, Canvas, BUTTON_H};

const SEGMENT_W: f64 = 240.0;
const QUIT_W: f64 = 230.0;

fn row_label(c: &Canvas, x: f64, label: &str) -> f64 {
    x + c.pen.text(x, center_baseline(FOOTER_Y, BUTTON_H, 20.0), label, 20.0, theme::TEXT_MUTED) + 14.0
}

fn quit(c: &mut Canvas, armed: bool) {
    let r = rect(f64::from(WIDTH) - PAD - QUIT_W, FOOTER_Y, QUIT_W, BUTTON_H);
    let fill = if armed {
        theme::DANGER
    } else if c.is_hot(Action::Quit) {
        theme::CONTROL_HOVER
    } else {
        theme::QUIT_FILL
    };
    c.pen.fill_rounded(r.x, r.y, r.w, r.h, r.h / 2.0, fill);
    c.pen.stroke_rounded(r.x, r.y, r.w, r.h, r.h / 2.0, theme::DANGER, 2.0);
    let label = if armed { c.text.quit_confirm } else { c.text.quit };
    let ink = if armed { theme::ON_ACCENT } else { theme::TEXT };
    c.centred(r.centre_x(), (r.y, r.h), label, (24.0, r.w - 28.0), ink, true);
    c.hit(Action::Quit, r);
}

pub fn draw(c: &mut Canvas, view: &View, page: Page, armed: Option<Action>) {
    let t = c.text;
    let x = row_label(c, PAD, t.row_language);
    let languages = [(Action::Language(Lang::Ja), "日本語"), (Action::Language(Lang::En), "English")];
    let selected = usize::from(view.config.language == Lang::En);
    c.segmented(rect(x, FOOTER_Y, SEGMENT_W, BUTTON_H), &languages, Some(selected), true, 24.0);

    let x = row_label(c, x + SEGMENT_W + 40.0, t.row_autostart);
    let status = view.autostart;
    let installed = status.state != Autostart::NotInstalled;
    let selected = match status.state {
        Autostart::Enabled => Some(0),
        Autostart::Disabled => Some(1),
        Autostart::NotInstalled => None,
    };
    let parts = [(Action::Autostart(true), t.on), (Action::Autostart(false), t.off)];
    c.segmented(rect(x, FOOTER_Y, SEGMENT_W, BUTTON_H), &parts, selected, installed && !status.busy, 24.0);

    quit(c, armed == Some(Action::Quit));

    let (note, ink, bold) = if status.failed {
        (t.autostart_failed.to_string(), theme::DANGER, true)
    } else if status.busy {
        (t.autostart_busy.to_string(), theme::TEXT, false)
    } else if !installed {
        (t.autostart_not_installed.to_string(), theme::TEXT_MUTED, false)
    } else {
        let first = if page == Page::Layout { t.layout_footer } else { t.footer };
        (format!("{first}{}{}", t.sentence_break, t.autostart_next_launch), theme::TEXT_MUTED, false)
    };
    let max = f64::from(WIDTH) - 2.0 * PAD;
    let size = c.pen.fit_size(&note, 17.0, 12.0, max, bold);
    c.pen.text_in(PAD, f64::from(HEIGHT) - 24.0, &note, size, ink, bold);
}
