//! What a press on the dashboard tab does, beyond drawing.

use comm_dashboard::strings::ENGLISH;
use comm_dashboard::{apply, Action, UpdateButton};
use comm_lobby::parse_invite;
use comm_openvr::DEVICE_HMD;
use comm_panel::config::Attachment;
use comm_panel::detached::{face_towards, place_in_front};

use crate::app::{App, Keyboard};
use crate::clock;

const INVITE_CHARS: u32 = 512;
const NAME_CHARS: u32 = 32;

impl App {
    /// Returns true if a setting changed (which ends a drag of the panel).
    pub fn act(&mut self, action: Action, now: f64) -> bool {
        self.tab_dirty = true;
        match action {
            Action::Quit => self.quit = true,
            Action::RecordPose => self.record_pose(now),
            Action::Autostart(on) => self.autostart.request(on),
            Action::Update(button) => match button {
                UpdateButton::CheckNow => self.updates.check(now),
                UpdateButton::ConfirmYes | UpdateButton::Retry => self.updates.install(),
                UpdateButton::Dismiss => self.updates.dismiss(),
                UpdateButton::Install | UpdateButton::ConfirmNo => {}
            },
            Action::ProfileNew
            | Action::ProfileUse
            | Action::ProfileSave
            | Action::ProfileRename
            | Action::ProfileDelete
            | Action::Look(_) => self.profile_action(action),
            Action::Record(on) => {
                // The game in front names the file.
                if on {
                    self.refresh_scene_app(now);
                }
                let session = self.sources.session().clone();
                self.logs.set_record(on, &session, clock::unix());
            }
            Action::SaveNow => {
                self.refresh_scene_app(now);
                let session = self.sources.session().clone();
                self.logs.save(&session, clock::unix());
            }
            Action::TypeInvite => {
                let text = &ENGLISH;
                let now_set = self.config.lobby.invite.clone();
                self.keyboard_for(Keyboard::Invite, text.invite_keyboard, &now_set, INVITE_CHARS);
            }
            Action::ChangeName => {
                let text = &ENGLISH;
                let name = self.config.lobby.name.clone();
                self.keyboard_for(Keyboard::Name, text.name_keyboard, &name, NAME_CHARS);
            }
            _ => return self.change(action, now),
        }
        false
    }

    fn change(&mut self, action: Action, now: f64) -> bool {
        let mut changed = apply(&mut self.config, action, self.dashboard.angle_step());
        changed |= self.apply_detached(Some(action));
        if changed {
            self.save_config();
            self.apply_config(now);
        }
        changed
    }

    /// The actions that need the headset's pose: "bring it in front of me", "face me", and the first time the panel
    /// goes into the room. True if the pose changed.
    pub fn apply_detached(&mut self, action: Option<Action>) -> bool {
        if self.config.attachment != Attachment::Detached {
            return false;
        }
        let place = action == Some(Action::BringInFront) || !self.config.detached_pose.valid;
        if !place && action != Some(Action::FaceMe) {
            return false;
        }
        let Some(head) = self.screen.as_ref().and_then(|s| s.vr().device_pose(DEVICE_HMD)) else { return false };
        let before = self.config.detached_pose;
        self.config.detached_pose = if place {
            place_in_front(&head)
        } else {
            face_towards(&before, [head[0][3], head[1][3], head[2][3]].map(f64::from))
        };
        self.config.detached_pose != before
    }

    pub fn ask(&mut self, purpose: Keyboard, prompt: &str, existing: &str, max: u32) -> Result<(), String> {
        let screen = self.screen.as_ref().ok_or("not connected to SteamVR")?;
        screen.show_keyboard(prompt, existing, max).map_err(|e| format!("{e:#}"))?;
        self.keyboard = Some(purpose);
        Ok(())
    }

    fn keyboard_for(&mut self, purpose: Keyboard, prompt: &str, existing: &str, max: u32) {
        if let Err(error) = self.ask(purpose, prompt, existing, max) {
            log::warn!("keyboard: {error}");
        }
    }

    /// The keyboard closed with "Done".
    pub fn typed(&mut self, text: &str, now: f64) {
        match self.keyboard.take() {
            Some(Keyboard::Rename(id)) => self.rename_profile(&id, text),
            Some(Keyboard::Invite) => {
                let text = text.trim();
                if text.is_empty() || parse_invite(text).is_some() {
                    self.config.lobby.invite = text.to_owned();
                    self.save_config();
                    self.apply_config(now);
                } else {
                    log::warn!("lobby: what was typed is not a lobby link");
                }
            }
            Some(Keyboard::Name) if !text.trim().is_empty() => {
                self.config.lobby.name = text.trim().to_owned();
                self.save_config();
                self.apply_config(now);
            }
            Some(Keyboard::Name) | None => {}
        }
        self.tab_dirty = true;
    }
}
