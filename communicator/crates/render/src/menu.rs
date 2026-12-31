//! What can be pressed on the panel itself, under the cards: the last words with an agent, a button per agent, and the
//! row of the call's own buttons.

use crate::draw::{center_baseline, Pen};
use crate::theme;

/// A row of buttons' height in unscaled panel pixels.
const ROW_HEIGHT: i32 = 92;
const LINE_HEIGHT: i32 = 30;
const LINES_PAD: i32 = 12;
const INSET: f64 = 8.0;
const GAP: f64 = 12.0;
const BUTTON_H: f64 = 76.0;
const TEXT_SIZE: f64 = 28.0;
const LINE_SIZE: f64 = 24.0;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MenuButton {
    pub label: String,
    /// Filled with the accent: the thing it names is on.
    pub on: bool,
    /// The laser is on it.
    pub hover: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Menu {
    pub lines: Vec<String>,
    pub agents: Vec<MenuButton>,
    /// The row for dictating into the app in front.
    pub dictation: Vec<MenuButton>,
    pub buttons: Vec<MenuButton>,
}

/// A button, by its row and place.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Press {
    Agent(usize),
    Dictate(usize),
    Button(usize),
}

impl Menu {
    fn text_height(&self) -> i32 {
        match self.lines.len() as i32 {
            0 => 0,
            n => n * LINE_HEIGHT + LINES_PAD,
        }
    }

    pub fn height(&self) -> i32 {
        let rows: i32 = [&self.agents, &self.dictation, &self.buttons].map(|r| i32::from(!r.is_empty())).iter().sum();
        self.text_height() + rows * ROW_HEIGHT
    }
}

/// Left edge and width of button `k` of `count` on a panel `width` wide.
fn span(k: usize, count: usize, width: f64) -> (f64, f64) {
    let w = (width - 2.0 * INSET - GAP * (count - 1) as f64) / count as f64;
    (INSET + (w + GAP) * k as f64, w)
}

/// A row's buttons and what a press on one is.
type Row<'a> = (&'a [MenuButton], fn(usize) -> Press);

/// The button at `(x, y)`, `y` counted from the menu's top.
pub(crate) fn hit(menu: &Menu, width: f64, x: f64, y: f64) -> Option<Press> {
    let mut top = f64::from(menu.text_height());
    let rows: [Row; 3] =
        [(&menu.agents, Press::Agent), (&menu.dictation, Press::Dictate), (&menu.buttons, Press::Button)];
    for (row, press) in rows {
        if row.is_empty() {
            continue;
        }
        if (top..=top + BUTTON_H).contains(&y) {
            let found = (0..row.len()).find(|&k| {
                let (left, w) = span(k, row.len(), width);
                (left..=left + w).contains(&x)
            });
            return found.map(press);
        }
        top += f64::from(ROW_HEIGHT);
    }
    None
}

fn draw_row(pen: &Pen, top: f64, width: f64, buttons: &[MenuButton]) {
    for (k, button) in buttons.iter().enumerate() {
        let (x, w) = span(k, buttons.len(), width);
        let (fill, text) = match (button.on, button.hover) {
            (true, false) => (theme::ACCENT, theme::ON_ACCENT),
            (true, true) => (theme::ACCENT_PRESSED, theme::ON_ACCENT),
            (false, false) => (theme::CONTROL, theme::TEXT),
            (false, true) => (theme::CONTROL_HOVER, theme::TEXT),
        };
        let border = if button.hover { theme::ACCENT } else { theme::BORDER };
        pen.card(x, top, w, BUTTON_H, 14.0, fill, border, if button.hover { 3.0 } else { 1.5 });
        let size = pen.fit_size(&button.label, TEXT_SIZE, 18.0, w - 16.0, true);
        let label = pen.ellipsize(&button.label, size, w - 16.0, true);
        pen.centered(x + w / 2.0, center_baseline(top, BUTTON_H, size), &label, size, text, true);
    }
}

pub(crate) fn draw(pen: &Pen, top: f64, width: f64, menu: &Menu) {
    let text = f64::from(menu.text_height());
    if text > 0.0 {
        pen.fill_rounded(INSET, top, width - 2.0 * INSET, text - 6.0, 12.0, theme::CARD);
        let mut y = top + 26.0;
        for line in &menu.lines {
            let size = pen.fit_size(line, LINE_SIZE, 16.0, width - 4.0 * INSET, false);
            pen.text(2.0 * INSET + 4.0, y, line, size, theme::TEXT);
            y += f64::from(LINE_HEIGHT);
        }
    }
    let mut row = top + text;
    for buttons in [&menu.agents, &menu.dictation, &menu.buttons] {
        if !buttons.is_empty() {
            draw_row(pen, row, width, buttons);
            row += f64::from(ROW_HEIGHT);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presses_find_their_button() {
        let button = || MenuButton { label: "x".into(), on: false, hover: false };
        let mut menu = Menu { buttons: vec![button(), button(), button()], ..Menu::default() };
        assert_eq!(hit(&menu, 512.0, 20.0, 30.0), Some(Press::Button(0)));
        assert_eq!(hit(&menu, 512.0, 500.0, 30.0), Some(Press::Button(2)));
        assert_eq!(hit(&menu, 512.0, 256.0, 90.0), None);
        menu.agents = vec![button()];
        menu.lines = vec!["hello".into()];
        assert_eq!(hit(&menu, 512.0, 256.0, 20.0), None);
        assert_eq!(hit(&menu, 512.0, 256.0, 72.0), Some(Press::Agent(0)));
        assert_eq!(hit(&menu, 512.0, 256.0, 164.0), Some(Press::Button(1)));
        assert_eq!(hit(&Menu::default(), 512.0, 20.0, 30.0), None);
    }
}
