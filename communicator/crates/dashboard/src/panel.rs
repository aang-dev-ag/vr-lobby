//! The dashboard tab: which page is open, what is pointed at, the taps that wait for a second one, and drawing.

use cairo::{Context, Format, ImageSurface, Operator};
use comm_core::layout::Layout;
use comm_render::draw::{set_font_options, to_rgba};
use comm_render::{theme, Fonts, Pen};

use crate::action::{Action, Page, UpdateButton};
use crate::editor::{CommitOutcome, LayoutEditor};
use crate::model::View;
use crate::strings::ENGLISH;
use crate::ui::{Canvas, Hit, BUTTON_H};
use crate::{footer, header, pages};

pub const WIDTH: i32 = 1600;
pub const HEIGHT: i32 = 738;
pub(crate) const PAD: f64 = 28.0;
pub(crate) const HEADER_Y: f64 = 20.0;
pub(crate) const HEADER_H: f64 = 84.0;
pub(crate) const GAP: f64 = 24.0;
/// The top of the pages' cards, and their height.
pub(crate) const CARD_Y: f64 = HEADER_Y + HEADER_H + 20.0;
pub(crate) const CARD_H: f64 = 468.0;
pub(crate) const FOOTER_Y: f64 = CARD_Y + CARD_H + GAP;
const _: () = assert!(HEIGHT as f64 == FOOTER_Y + BUTTON_H + 54.0);
/// How long a press waits for its second.
const CONFIRM_S: f64 = 3.0;

pub struct Dashboard {
    page: Page,
    hover: Option<Action>,
    pressed: Option<Action>,
    /// A press that needs a second one, and until when it counts.
    armed: Option<(Action, f64)>,
    update_confirm: bool,
    /// From the last drawing: switching layouts would lose something.
    unsaved: bool,
    angle_step: u8,
    selected_profile: String,
    profile_ids: Vec<String>,
    hits: Vec<Hit>,
    editor: LayoutEditor,
    surface: ImageSurface,
    rgba: Vec<u8>,
}

impl Dashboard {
    pub fn new() -> Result<Self, cairo::Error> {
        Ok(Self {
            page: Page::default(),
            hover: None,
            pressed: None,
            armed: None,
            update_confirm: false,
            unsaved: false,
            angle_step: 5,
            selected_profile: String::new(),
            profile_ids: Vec::new(),
            hits: Vec::new(),
            editor: pages::layout::editor(),
            surface: ImageSurface::create(Format::ARgb32, WIDTH, HEIGHT)?,
            rgba: Vec::new(),
        })
    }

    pub fn page(&self) -> Page {
        self.page
    }

    pub fn show_page(&mut self, page: Page) {
        self.page = page;
        self.armed = None;
        self.update_confirm = false;
        self.editor.pointer_leave();
    }

    /// Degrees per press of the facing buttons.
    pub fn angle_step(&self) -> f64 {
        f64::from(self.angle_step)
    }

    pub fn selected_profile(&self) -> &str {
        &self.selected_profile
    }

    pub fn select_profile(&mut self, id: &str) {
        self.selected_profile = id.to_string();
    }

    /// A layout edit made on the tab, and the version it was made on.
    pub fn take_layout_commit(&mut self) -> Option<(u32, Layout)> {
        self.editor.take_commit()
    }

    pub fn layout_commit_result(&mut self, outcome: CommitOutcome) {
        self.editor.commit_result(outcome);
    }

    /// Something is held in the layout editor.
    pub fn editor_busy(&self) -> bool {
        self.editor.busy()
    }

    /// Where an action's control was last drawn.
    pub fn centre_of(&self, action: Action) -> Option<(f64, f64)> {
        let hit = self.hits.iter().find(|h| h.action == action)?;
        Some((hit.rect.centre_x(), hit.rect.y + hit.rect.h / 2.0))
    }

    fn hit_test(&self, x: f64, y: f64) -> Option<Action> {
        // The last drawn is on top.
        self.hits.iter().rev().find(|h| h.rect.contains(x, y)).map(|h| h.action)
    }

    pub fn pointer_move(&mut self, x: f64, y: f64) -> bool {
        // The editor gets every move on its page: a drag may run over the header and the footer.
        let changed = self.page == Page::Layout && self.editor.pointer_move(x, y);
        let now = if self.editor.busy() { None } else { self.hit_test(x, y) };
        if now == self.hover {
            return changed;
        }
        self.hover = now;
        true
    }

    fn needs_two_taps(&self, action: Action) -> bool {
        match action {
            Action::Quit | Action::ProfileDelete | Action::ForgetInvite => true,
            Action::ProfileUse | Action::Look(_) => self.unsaved,
            _ => false,
        }
    }

    /// Returns what the app (and `apply`) should act on.
    pub fn pointer_down(&mut self, x: f64, y: f64, now: f64) -> Option<Action> {
        self.hover = self.hit_test(x, y);
        if self.armed.is_some_and(|(a, _)| Some(a) != self.hover) {
            self.armed = None;
        }
        let Some(action) = self.hover else {
            if self.page == Page::Layout {
                self.update_confirm = false;
                self.editor.pointer_down(x, y);
            }
            return None;
        };
        self.pressed = Some(action);
        match action {
            Action::Page(page) => {
                self.show_page(page);
                return None;
            }
            Action::Update(UpdateButton::Install) => {
                self.update_confirm = true;
                return None;
            }
            _ => self.update_confirm = false,
        }
        if self.needs_two_taps(action) && !self.armed.is_some_and(|(a, until)| a == action && now <= until) {
            self.armed = Some((action, now + CONFIRM_S));
            return None;
        }
        self.armed = None;
        match action {
            Action::ProfileRow(row) => {
                if let Some(id) = self.profile_ids.get(usize::from(row)) {
                    self.selected_profile.clone_from(id);
                }
                None
            }
            Action::AngleStep(degrees) => {
                self.angle_step = degrees;
                None
            }
            Action::Update(UpdateButton::ConfirmNo) => None,
            _ => Some(action),
        }
    }

    pub fn pointer_up(&mut self, x: f64, y: f64) -> bool {
        let editor = self.editor.pointer_up(x, y);
        self.pressed.take().is_some() || editor
    }

    /// The laser left the tab: a drag is dropped, nothing is committed.
    pub fn pointer_leave(&mut self) -> bool {
        let editor = self.editor.pointer_leave();
        let changed = self.hover.take().is_some();
        self.pressed.take().is_some() || changed || editor
    }

    pub fn scroll(&mut self, dy: f64) -> bool {
        self.page == Page::Layout && self.editor.scroll(dy)
    }

    /// Lets a waiting press lapse. True when the tab needs drawing.
    pub fn tick(&mut self, now: f64) -> bool {
        if self.armed.is_some_and(|(_, until)| now > until) {
            self.armed = None;
            return true;
        }
        false
    }

    /// For screenshots: as if `action` had been pressed once.
    pub fn arm_for_preview(&mut self, action: Action) {
        match action {
            Action::Update(UpdateButton::Install) => self.update_confirm = true,
            _ => self.armed = Some((action, f64::MAX)),
        }
    }

    pub fn render(&mut self, fonts: &Fonts, view: &View) -> Result<(), cairo::Error> {
        let cr = Context::new(&self.surface)?;
        set_font_options(&cr);
        cr.save()?;
        cr.set_operator(Operator::Clear);
        cr.paint()?;
        cr.restore()?;
        self.hits.clear();
        self.unsaved = view.profiles.unsaved;
        self.editor.sync(&view.config.layout);
        let armed = self.armed.map(|(a, _)| a);
        let mut canvas = Canvas {
            pen: Pen { cr: &cr, fonts },
            text: &ENGLISH,
            hover: self.hover,
            pressed: self.pressed,
            hits: &mut self.hits,
        };
        // Opaque: the contrast ratios are computed on this ground.
        canvas.pen.fill_rounded(0.0, 0.0, f64::from(WIDTH), f64::from(HEIGHT), 24.0, theme::BG);
        header::draw(&mut canvas, view, self.page, self.update_confirm);
        match self.page {
            Page::Lobby => pages::lobby::draw(&mut canvas, view, armed),
            Page::Placement => pages::placement::draw(&mut canvas, view.config, self.angle_step),
            Page::Profiles => {
                self.profile_ids = view.profiles.items.iter().map(|p| p.id.clone()).collect();
                if !self.profile_ids.contains(&self.selected_profile) {
                    let active = self.profile_ids.iter().find(|id| **id == view.profiles.active_id);
                    self.selected_profile = active.or(self.profile_ids.first()).cloned().unwrap_or_default();
                }
                pages::profiles::draw(&mut canvas, view.profiles, &self.selected_profile, armed);
            }
            Page::Visibility => pages::visibility::draw(&mut canvas, view.config),
            Page::Logs => pages::logs::draw(&mut canvas, view.config, view.logs),
            Page::Layout => {}
        }
        footer::draw(&mut canvas, view, self.page, armed);
        if self.page == Page::Layout {
            pages::layout::draw_look(&mut canvas, &view.config.layout, armed);
            // Last: a dragged row and the preview go over everything.
            self.editor.draw(&canvas.pen, canvas.text, view.preview);
        }
        cr.status()
    }

    /// The last drawing as straight-alpha RGBA.
    pub fn rgba(&mut self) -> &[u8] {
        to_rgba(&mut self.surface, &mut self.rgba);
        &self.rgba
    }

    pub fn write_png(&self, path: &std::path::Path) -> std::io::Result<()> {
        let mut file = std::fs::File::create(path)?;
        self.surface.write_to_png(&mut file).map_err(std::io::Error::other)
    }
}
