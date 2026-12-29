//! Handing a conversation to the Claude desktop app, and taking it back.

use super::*;

impl Hosted {
    pub(super) fn with_desktop(state: &State, slot: &Slot) -> String {
        format!(
            "{} is open in the Claude desktop app. Archive it there to go on with it here.",
            Self::title_of(state, slot)
        )
    }

    /// Takes a conversation back from the desktop app: its agent is started again and tells what
    /// was said there.
    pub(super) fn come_back(&self, state: &mut State, key: &str) {
        let Some(slot) = state.slot_mut(key) else {
            return;
        };
        slot.desktop = None;
        slot.held = false;
        slot.returning = true;
        slot.past_told = false;
        tracing::info!("a conversation is back from the Claude desktop app");
        self.launch(state, key);
        self.send_sessions(state);
    }

    /// Ends the process of a conversation and leaves it stopped, for another program to have it.
    pub(super) async fn park_for_desktop(&self, key: &str) {
        let launching = self.lock().slot(key).and_then(|s| s.launching.clone());
        if let Some(mut launching) = launching {
            let _ = launching.wait_for(Option::is_some).await;
        }
        if let Some(slot) = self.lock().slot_mut(key) {
            slot.past_told = true;
        }
        self.tear_down(key).await;
        let mut state = self.lock();
        if let Some(slot) = state.slot_mut(key) {
            slot.host = None;
            slot.between = false;
            slot.generation += 1;
        }
    }

    /// Hands a conversation to the Claude desktop app: its process here ends, and the app goes on
    /// with the same one. It comes back when the app has no process for it any more, or, while
    /// the app has none yet, when the player asks something in it here.
    pub(super) fn to_desktop(&self, state: &mut State, key: &str) {
        if state.closed {
            return;
        }
        let Some(desktop) = self.setup.desktop.clone() else {
            return self.note(
                state,
                "This lobby bridge does not hand conversations to the Claude desktop app.".into(),
            );
        };
        let handable = self.handable(state, key);
        let Some(slot) = state.slot(key) else { return };
        if slot.desktop.is_some() {
            return self.note(state, Self::with_desktop(state, slot));
        }
        let Some(id) = slot.id().filter(|_| handable) else {
            return self.note(
                state,
                "Only a conversation of Claude Code in which something was said can be opened in the desktop app."
                    .into(),
            );
        };
        if !slot.waiting.is_empty() || busy(self.status_of(state, slot)) {
            let title = Self::title_of(state, slot);
            return self.note(
                state,
                format!(
                    "{title} is still at work. Stop it, or wait for it, before you open it in the desktop app."
                ),
            );
        }
        let dir = slot.dir.clone();
        if let Some(slot) = state.slot_mut(key) {
            slot.desktop = Some(AtDesktop::Opening);
        }
        self.send_sessions(state);
        let Some(me) = self.me.upgrade() else { return };
        let key = key.to_owned();
        tokio::spawn(async move {
            // Nothing else may have it open, or the app does not take it.
            me.park_for_desktop(&key).await;
            {
                let mut state = me.lock();
                let Some(slot) = state.slot(&key) else { return };
                let now = me.view(&state, slot);
                me.tell_status(&mut state, &key, now);
            }
            let opened = desktop.open(&id, &dir).await;
            let mut state = me.lock();
            if state.closed || state.slot(&key).is_none() {
                return;
            }
            if let Err(why) = opened {
                if let Some(slot) = state.slot_mut(&key) {
                    slot.desktop = None;
                }
                me.note(&state, why);
                me.launch(&mut state, &key);
                return me.send_sessions(&mut state);
            }
            let held = desktop.holds(&id);
            let Some(slot) = state.slot_mut(&key) else {
                return;
            };
            slot.desktop = Some(AtDesktop::Open);
            slot.held = held;
            let title = state.slot(&key).map(|s| Self::title_of(&state, s));
            me.note(
                &state,
                format!(
                    "{} is open in the Claude desktop app. It comes back here when you archive it there.",
                    title.unwrap_or_default()
                ),
            );
            me.send_sessions(&mut state);
        });
    }

    /// A conversation the desktop app let go comes back, and one it took by itself is left to it.
    pub(super) fn watch_desktop(&self) {
        let Some(desktop) = self.setup.desktop.clone() else {
            return;
        };
        let mut state = self.lock();
        if state.closed {
            return;
        }
        let keys: Vec<String> = state.slots.iter().map(|s| s.key.clone()).collect();
        for key in keys {
            let Some(slot) = state.slot(&key) else {
                continue;
            };
            let Some(id) = slot.id() else { continue };
            if slot.desktop == Some(AtDesktop::Open) {
                if desktop.holds(&id) {
                    if let Some(slot) = state.slot_mut(&key) {
                        slot.held = true;
                    }
                } else if slot.held {
                    let title = Self::title_of(&state, slot);
                    self.note(&state, format!("{title} is back from the desktop app."));
                    self.come_back(&mut state, &key);
                }
            } else if slot.desktop.is_none()
                && !slot.paused
                && slot.host.is_some()
                && slot.waiting.is_empty()
                && self.status_of(&state, slot) == AgentStatus::Idle
                && desktop.holds(&id)
            {
                // Opened there by other means: two processes in one conversation do not see
                // each other's turns.
                if let Some(slot) = state.slot_mut(&key) {
                    slot.desktop = Some(AtDesktop::Open);
                    slot.held = true;
                }
                if let Some(slot) = state.slot(&key) {
                    self.note(&state, Self::with_desktop(&state, slot));
                }
                let Some(me) = self.me.upgrade() else { return };
                tokio::spawn(async move {
                    me.park_for_desktop(&key).await;
                    let mut state = me.lock();
                    if let Some(slot) = state.slot(&key) {
                        let now = me.view(&state, slot);
                        me.tell_status(&mut state, &key, now);
                        me.send_sessions(&mut state);
                    }
                });
            }
        }
    }
}
