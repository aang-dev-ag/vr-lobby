//! The buttons on the wrist panel.

use comm_dashboard::Action;
use comm_panel::config::Attachment;
use comm_render::{Menu, MenuButton, Press};

use crate::app::App;
use crate::screen::Pointer;

/// The bottom row, left to right.
#[derive(Clone, Copy)]
enum Call {
    Mute,
    Voice,
    Settings,
}

const PRESSES: [Call; 3] = [Call::Mute, Call::Voice, Call::Settings];

impl App {
    /// Puts the buttons on a wrist panel, as things stand now. A change is drawn at once.
    pub fn refresh_menu(&mut self, now: f64) {
        let wrist = matches!(self.config.attachment, Attachment::LeftWrist | Attachment::RightWrist);
        let menu = if wrist { self.menu(now) } else { Menu::default() };
        if self.renderer.set_menu(menu) {
            self.next_panel = self.next_panel.min(now);
        }
    }

    fn menu(&self, now: f64) -> Menu {
        let lobby = &self.config.lobby;
        let chat = &self.link.chat;
        let agents = chat.agents.iter().enumerate().map(|(k, agent)| {
            let talking = chat.talking_to.as_deref() == Some(agent.id.as_str());
            let label = if talking { format!("Send to {}", agent.name) } else { format!("Ask {}", agent.name) };
            MenuButton { label, on: talking, hover: self.menu_hover == Some(Press::Agent(k)) }
        });
        let buttons = PRESSES.iter().enumerate().map(|(k, press)| {
            let (label, on) = match press {
                Call::Mute if lobby.muted => ("Unmute", true),
                Call::Mute => ("Mute", false),
                Call::Voice if lobby.enabled => ("Leave", false),
                Call::Voice => ("Join lobby", true),
                Call::Settings => ("Settings", false),
            };
            MenuButton { label: label.into(), on, hover: self.menu_hover == Some(Press::Button(k)) }
        });
        let mut lines = self.dictation_lines(now);
        if lines.is_empty() {
            lines = chat.lines(now);
        }
        let dictation = self.dictation_buttons();
        Menu { lines, agents: agents.collect(), dictation, buttons: buttons.collect() }
    }

    /// The laser on the panel. True if a setting changed.
    pub fn menu_pointer(&mut self, events: &[Pointer], now: f64) -> bool {
        let mut changed = false;
        for &event in events {
            match event {
                Pointer::Move { x, y } => self.menu_hover = self.renderer.menu_at(x, y),
                Pointer::Leave => self.menu_hover = None,
                Pointer::Down { x, y } => {
                    let press = match self.renderer.menu_at(x, y) {
                        Some(Press::Agent(k)) => {
                            if let Some(id) = self.link.chat.agents.get(k).map(|a| a.id.clone()) {
                                if self.dictation.name() == "listening" {
                                    continue;
                                }
                                self.link.press_agent(&id, now);
                            }
                            continue;
                        }
                        Some(Press::Dictate(k)) => {
                            self.press_dictate(k, now);
                            continue;
                        }
                        Some(Press::Button(k)) => PRESSES[k],
                        None => continue,
                    };
                    let action = match press {
                        Call::Mute => Action::Mute(!self.config.lobby.muted),
                        Call::Voice => Action::VoiceEnabled(!self.config.lobby.enabled),
                        Call::Settings => {
                            if let Some(screen) = &self.screen {
                                screen.open_settings();
                            }
                            continue;
                        }
                    };
                    changed |= self.act(action, now);
                }
                Pointer::Up { .. } | Pointer::Scroll { .. } => {}
            }
        }
        changed
    }
}
