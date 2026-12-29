//! The player's auto-approve switch: while it is on the bridge answers in their place,
//! `allow_once` and never more. Only the page's frames, a spoken command and the configuration
//! get here.

use super::*;

/// Where the player's auto-approve switch is kept from one start to the next.
pub trait AutoApproveMemory: Send + Sync {
    fn load(&self) -> bool;
    fn save(&self, on: bool);
}

pub(super) fn saved_on(config: &HostConfig) -> bool {
    config.auto_approve.as_ref().is_some_and(|m| m.load())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoApproveAsked {
    /// The player is to confirm.
    Asked,
    AlreadyOn,
    NotRunning,
}

impl Host {
    /// The player wants auto-approve on: puts the confirmation before them. It is not on until
    /// [`Host::confirm_auto_approve`].
    pub fn ask_auto_approve(&self) -> AutoApproveAsked {
        let inner = &self.inner;
        let mut state = inner.lock();
        if !matches!(
            state.status,
            AgentStatus::Idle | AgentStatus::Working | AgentStatus::WaitingPermission
        ) {
            return AutoApproveAsked::NotRunning;
        }
        if state.auto_approve {
            return AutoApproveAsked::AlreadyOn;
        }
        if state.confirm.is_none() {
            state.confirm = Some(format!("c{}", next(&inner.config.counters.confirm)));
            let weak = Arc::downgrade(inner);
            state
                .confirm_timer
                .arm(inner.config.timeouts.confirm, move |generation| {
                    let Some(inner) = weak.upgrade() else { return };
                    let mut state = inner.lock();
                    if state.confirm_timer.due(generation) {
                        state.confirm = None;
                        inner.publish(&mut state);
                    }
                });
            inner.publish(&mut state);
        }
        AutoApproveAsked::Asked
    }

    /// The player's yes to the confirmation that is shown. `permission_id` is the question they
    /// saw waiting and want allowed with it; any other stays to be answered by hand.
    pub fn confirm_auto_approve(&self, id: &str, permission_id: Option<&str>) -> bool {
        let inner = &self.inner;
        let mut state = inner.lock();
        if state.confirm.as_deref() != Some(id) || state.closing || state.failure.is_some() {
            return false;
        }
        inner.drop_confirm(&mut state);
        if let Some(memory) = &inner.config.auto_approve {
            memory.save(true);
        }
        state.auto_approve = true;
        state.approved = 0;
        tracing::info!(
            "auto-approve is on: what the agent asks is allowed without asking you, until you switch it off"
        );
        let head = state
            .questions
            .front()
            .filter(|q| Some(q.permission.id.as_str()) == permission_id)
            .and_then(|q| {
                Some((
                    q.permission.id.clone(),
                    q.ask.allow_once()?.to_owned(),
                    q.ask.title.clone(),
                    q.ask.detail.first().cloned(),
                ))
            });
        inner.publish(&mut state);
        if let Some((id, once, title, detail)) = head {
            inner.note_approved(&mut state, &title, detail.as_deref());
            inner.settle(&mut state, &id, Some(once));
        }
        true
    }

    /// Off at once, the confirmation as well.
    pub fn auto_approve_off(&self) {
        if let Some(memory) = &self.inner.config.auto_approve {
            memory.save(false);
        }
        let mut state = self.inner.lock();
        self.inner.approve_off(&mut state, None);
        self.inner.publish(&mut state);
    }

    /// Takes up what is saved, after it was changed elsewhere.
    pub fn follow_auto_approve(&self) {
        let inner = &self.inner;
        let mut state = inner.lock();
        let saved = saved_on(&inner.config);
        if saved == state.auto_approve {
            return;
        }
        if saved {
            state.auto_approve = true;
            state.approved = 0;
        } else {
            inner.approve_off(&mut state, None);
        }
        inner.publish(&mut state);
    }
}

impl Inner {
    pub(super) fn approve_off(&self, state: &mut State, why: Option<&str>) {
        state.approve_off.clear();
        self.drop_confirm(state);
        if !state.auto_approve {
            return;
        }
        state.auto_approve = false;
        tracing::info!(
            "auto-approve is off{}. Approved without asking: {}.",
            why.map(|w| format!(": {w}")).unwrap_or_default(),
            state.approved
        );
    }
}
