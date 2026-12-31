//! Reading SteamVR's events into what the main loop acts on.

use comm_openvr::Event;
use comm_panel::detached::GrabInput;

use super::Screen;

/// The laser on the dashboard tab, in the picture's pixels (origin at the top left).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Pointer {
    Move { x: f64, y: f64 },
    Down { x: f64, y: f64 },
    Up { x: f64, y: f64 },
    Leave,
    Scroll { dy: f64 },
}

#[derive(Debug, Default)]
pub struct Polled {
    /// SteamVR is quitting.
    pub quit: bool,
    /// The dashboard's "close" was pressed.
    pub close: bool,
    pub scene_changed: bool,
    pub dashboard_closed: bool,
    pub pointer: Vec<Pointer>,
    /// The text typed, when the keyboard closed with "Done".
    pub keyboard: Option<String>,
    pub keyboard_closed: bool,
    /// The laser pressing and releasing on the panel.
    pub grab: Vec<GrabInput>,
    /// The laser on the panel: moves, presses and leaving it.
    pub panel: Vec<Pointer>,
}

impl Screen {
    /// `system` also reads SteamVR's own events; `tab_height` turns the pointer the right way up.
    pub fn poll(&mut self, system: bool, tab_height: f64) -> Polled {
        let mut polled = Polled::default();
        if system {
            while let Some(event) = self.vr.next_event() {
                match event {
                    Event::Quit => polled.quit = true,
                    Event::SceneApplicationChanged => polled.scene_changed = true,
                    Event::DashboardClosed => polled.dashboard_closed = true,
                    _ => {}
                }
            }
        }
        if system || self.input {
            // SteamVR's origin is at the bottom left.
            let height = f64::from(self.panel_texture.height);
            let at = |x: f32, y: f32| (f64::from(x), height - f64::from(y));
            while let Some(event) = self.vr.next_overlay_event(self.panel) {
                match event {
                    Event::Down { x, y, device } => {
                        polled.grab.push(GrabInput { down: true, device });
                        let (x, y) = at(x, y);
                        polled.panel.push(Pointer::Down { x, y });
                    }
                    Event::Move { x, y } => {
                        let (x, y) = at(x, y);
                        polled.panel.push(Pointer::Move { x, y });
                    }
                    Event::Leave => polled.panel.push(Pointer::Leave),
                    Event::Up { device, .. } => polled.grab.push(GrabInput { down: false, device }),
                    Event::ImageFailed => log::warn!("vr: the panel's image failed"),
                    _ => {}
                }
            }
        }
        if let Some(main) = self.dashboard.as_ref().map(|d| d.main) {
            while let Some(event) = self.vr.next_overlay_event(main) {
                // SteamVR's origin is at the bottom left.
                let at = |x: f32, y: f32| (f64::from(x), tab_height - f64::from(y));
                match event {
                    Event::Move { x, y } => {
                        let (x, y) = at(x, y);
                        polled.pointer.push(Pointer::Move { x, y });
                    }
                    Event::Down { x, y, .. } => {
                        let (x, y) = at(x, y);
                        polled.pointer.push(Pointer::Down { x, y });
                    }
                    Event::Up { x, y, .. } => {
                        let (x, y) = at(x, y);
                        polled.pointer.push(Pointer::Up { x, y });
                    }
                    Event::Leave => polled.pointer.push(Pointer::Leave),
                    Event::Scroll { dy } => polled.pointer.push(Pointer::Scroll { dy: f64::from(dy) }),
                    Event::KeyboardDone => polled.keyboard = Some(self.vr.keyboard_text()),
                    Event::KeyboardClosed => polled.keyboard_closed = true,
                    Event::CloseRequested => polled.close = true,
                    _ => {}
                }
            }
        }
        if polled.quit {
            self.vr.acknowledge_quit();
        }
        polled
    }
}
