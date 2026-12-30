//! The Profiles page's buttons and the built-in looks, and what they say afterwards. Ported from
//! `headset/main.cpp` of frame-perf-overlay.

use comm_core::layout::{Layout, PRESETS};
use comm_dashboard::model::{ProfileItem, ProfilesView};
use comm_dashboard::strings::{preset_name, ENGLISH};
use comm_dashboard::Action;
use comm_panel::profiles::MAX_NAME_BYTES;

use crate::app::{App, Keyboard};

/// What happened, for the line under the list.
enum Said<'a> {
    SavedAs(&'a str),
    NotCreated(&'a str),
    Using(&'a str),
    NotUsed(&'a str),
    SavedTo(&'a str),
    NotSaved(&'a str),
    NoKeyboard(&'a str),
    Deleted(&'a str),
    NotDeleted(&'a str),
    Renamed(&'a str),
    NotRenamed(&'a str),
    Gone,
}

fn say(said: Said) -> String {
    match said {
        Said::SavedAs(n) => format!("Saved as {n}"),
        Said::NotCreated(e) => format!("Couldn't save a new profile: {e}"),
        Said::Using(n) => format!("Using {n}"),
        Said::NotUsed(e) => format!("Couldn't switch: {e}"),
        Said::SavedTo(n) => format!("Saved to {n}"),
        Said::NotSaved(e) => format!("Couldn't save: {e}"),
        Said::NoKeyboard(e) => format!("The keyboard didn't open: {e}"),
        Said::Deleted(n) => format!("Deleted {n}"),
        Said::NotDeleted(e) => format!("Couldn't delete: {e}"),
        Said::Renamed(n) => format!("Renamed to {n}"),
        Said::NotRenamed(e) => format!("Couldn't rename: {e}"),
        Said::Gone => "That profile isn't there any more".into(),
    }
}

impl App {
    pub fn profiles_view(&self) -> ProfilesView {
        let active = self.profiles.find(&self.config.active_profile);
        ProfilesView {
            items: self
                .profiles
                .profiles()
                .iter()
                .map(|p| ProfileItem { id: p.id.clone(), name: p.name.clone() })
                .collect(),
            active_id: active.map(|p| p.id.clone()).unwrap_or_default(),
            unsaved: self.profiles.unsaved(&self.config.layout, &self.config.active_profile),
            built_in: self.profiles.built_in(&self.config.layout, &self.config.active_profile).unwrap_or("").into(),
            status: self.profile_status.clone(),
        }
    }

    fn profile_name(&self, id: &str) -> String {
        self.profiles.find(id).map(|p| p.name.clone()).unwrap_or_default()
    }

    /// Puts `layout` on the panel as profile `active`, or none.
    fn use_layout(&mut self, layout: &Layout, active: &str) -> Result<(), String> {
        let before = std::mem::replace(&mut self.config.active_profile, active.to_owned());
        let base = self.config.layout.version;
        let result = self.set_layout(base, layout);
        if result.is_err() {
            self.config.active_profile = before;
        }
        result
    }

    pub fn profile_action(&mut self, action: Action) {
        let selected = self.dashboard.selected_profile().to_owned();
        let name = self.profile_name(&selected);
        let chosen = self.profiles.find(&selected).map(|p| p.layout.clone());
        let status = match action {
            Action::ProfileNew => match self.profiles.create(&self.config.layout) {
                Ok(id) => {
                    self.config.active_profile.clone_from(&id);
                    self.save_config();
                    self.dashboard.select_profile(&id);
                    say(Said::SavedAs(&self.profile_name(&id)))
                }
                Err(error) => say(Said::NotCreated(&error)),
            },
            Action::ProfileSave => {
                let id = self.config.active_profile.clone();
                let active = self.profile_name(&id);
                match self.profiles.save(&id, &self.config.layout) {
                    Ok(()) => say(Said::SavedTo(&active)),
                    Err(error) => say(Said::NotSaved(&error)),
                }
            }
            Action::Look(index) => {
                let Some(preset) = PRESETS.get(usize::from(index)) else { return };
                match self.use_layout(&(preset.build)(), "") {
                    Ok(()) => say(Said::Using(preset_name(&ENGLISH, preset.key))),
                    Err(error) => say(Said::NotUsed(&error)),
                }
            }
            _ => match chosen {
                None => say(Said::Gone),
                Some(layout) => match action {
                    Action::ProfileUse => match self.use_layout(&layout, &selected) {
                        Ok(()) => say(Said::Using(&name)),
                        Err(error) => say(Said::NotUsed(&error)),
                    },
                    Action::ProfileRename => {
                        let prompt = &ENGLISH.profile_keyboard;
                        match self.ask(Keyboard::Rename(selected), prompt, &name, MAX_NAME_BYTES as u32) {
                            Ok(()) => String::new(),
                            Err(error) => say(Said::NoKeyboard(&error)),
                        }
                    }
                    Action::ProfileDelete => match self.profiles.remove(&selected) {
                        Ok(()) => {
                            if self.config.active_profile == selected {
                                self.config.active_profile.clear();
                                self.save_config();
                            }
                            say(Said::Deleted(&name))
                        }
                        Err(error) => say(Said::NotDeleted(&error)),
                    },
                    _ => return,
                },
            },
        };
        self.profile_status = status;
    }

    pub fn rename_profile(&mut self, id: &str, name: &str) {
        self.profile_status = match self.profiles.rename(id, name) {
            Ok(()) => say(Said::Renamed(&self.profile_name(id))),
            Err(error) => say(Said::NotRenamed(&error)),
        };
    }
}
