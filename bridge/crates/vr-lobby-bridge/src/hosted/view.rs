//! What the page is told.

use super::*;

impl Hosted {
    pub(super) fn view(&self, state: &State, slot: &Slot) -> HostedAgent {
        let id = &slot.provider_of(&state.providers).id;
        let name = state.name_in(&slot.key);
        if slot.desktop.is_some() {
            return bare(&name, AgentStatus::Stopped, id, None);
        }
        let status = slot.host.as_ref().map(Host::status);
        let mut agent = if slot.between
            || (slot.launching.is_some()
                && !state.closed
                && status
                    .as_ref()
                    .is_some_and(|s| s.status == AgentStatus::Error))
        {
            bare(&name, AgentStatus::Starting, id, None)
        } else if slot.parked {
            bare(&name, AgentStatus::Idle, id, None)
        } else {
            match status {
                Some(status) => status,
                None => {
                    let status = if state.failure.is_some() {
                        AgentStatus::Error
                    } else {
                        AgentStatus::Stopped
                    };
                    bare(&name, status, id, state.failure.clone())
                }
            }
        };
        agent.paused = slot.paused;
        agent
    }

    pub(super) fn status_of(&self, state: &State, slot: &Slot) -> AgentStatus {
        self.view(state, slot).status
    }

    pub(super) fn notify_agent(&self, state: &State, slot: &Slot) {
        self.hub.page.notify(&BridgeMessage::Agent {
            agent: self.view(state, slot),
        });
    }

    pub(super) fn notify_front_agent(&self, state: &State) {
        if let Some(slot) = state.front_slot() {
            self.notify_agent(state, slot);
        }
    }

    pub(super) fn notify_providers(&self, state: &State) {
        let info = |p: &ProviderSection| ProviderInfo {
            id: p.id.clone(),
            name: p.display_name(),
            transport: transport_of(p),
        };
        let mut providers: Vec<ProviderInfo> = state.providers.iter().map(info).collect();
        // In a persona, the list says that too.
        let persona = state.front_slot().and_then(|s| s.persona.as_ref());
        providers.extend(persona.map(|own| info(&own.providers[0])));
        let active = persona.map_or(&state.providers[state.active], |own| &own.providers[0]);
        self.hub.page.notify(&BridgeMessage::Providers {
            active: Some(active.id.clone()),
            providers,
        });
    }

    /// Lists the hosted agent among the room's agents as it is now.
    pub(super) fn list_self(&self, state: &State) {
        let listening = state
            .front_slot()
            .is_some_and(|s| !s.paused && self.status_of(state, s) == AgentStatus::Idle);
        self.hub.set_hosted(Some(AgentInfo {
            id: HOSTED_AGENT_ID.into(),
            name: state.name_in(&state.front),
            client: None,
            listening,
            silent: false,
            task: None,
        }));
    }

    /// What the player knows a conversation by.
    pub(super) fn title_of(&self, state: &State, slot: &Slot) -> String {
        if let Some(running) = slot.running() {
            return running.persona.name.clone();
        }
        let id = slot.id();
        let title = id.and_then(|id| {
            state
                .known
                .as_ref()?
                .iter()
                .find(|s| s.id == id)
                .map(|s| state.title(&s.id, &s.title))
        });
        match title.filter(|t| !t.is_empty()) {
            Some(title) => format!("\"{}\"", clip(&title, 40)),
            None => self.text("title.new_one", &[]),
        }
    }

    /// What the lobby says under that name, with `vars` filled in ([`crate::ext::strings`]).
    pub(super) fn text(&self, name: &str, vars: &[(&str, &str)]) -> String {
        self.hub.ext.current().strings.get(name, vars)
    }

    pub(super) fn note(&self, state: &State, text: String) {
        self.note_in(state, text, None);
    }

    /// A word of the lobby in answer to what was said in the conversation `convo`. One that is
    /// not open any more has no window to show it: then it is a line of the one in front.
    pub(super) fn note_in(&self, state: &State, text: String, convo: Option<String>) {
        if !state.closed {
            let convo = convo.filter(|key| state.slot(key).is_some());
            self.hub.note_in(text, convo);
        }
    }

    pub(super) fn state_of(&self, state: &State, slot: &Slot) -> ConvoState {
        if slot.desktop.is_some() {
            return ConvoState::Desktop;
        }
        match self.status_of(state, slot) {
            AgentStatus::Working => ConvoState::Working,
            AgentStatus::WaitingPermission => ConvoState::Asking,
            AgentStatus::Starting => ConvoState::Starting,
            AgentStatus::Idle => ConvoState::Ready,
            AgentStatus::Error | AgentStatus::Stopped => ConvoState::Error,
        }
    }

    /// The rows as they are now: the agent's list, with what each open one is doing, and those it
    /// does not list yet.
    pub(super) fn rows(&self, state: &State) -> Vec<SessionRow> {
        let mut out: Vec<SessionRow> = state
            .known
            .iter()
            .flatten()
            .filter(|s| !state.archived.contains(&s.id))
            .map(|s| SessionRow {
                id: s.id.clone(),
                title: state.title(&s.id, &s.title),
                changed_ms: s.changed_ms,
                state: state
                    .slots
                    .iter()
                    .find(|x| x.id().as_deref() == Some(&s.id))
                    .map(|x| self.state_of(state, x)),
            })
            .collect();
        // A new one is not among the agent's sessions before its first answer. In front it is "a
        // new conversation"; behind, it needs a row to come back by.
        for slot in state.own_slots() {
            let Some(id) = slot.id() else { continue };
            if slot.key == state.front
                || state.archived.contains(&id)
                || out.iter().any(|s| s.id == id)
            {
                continue;
            }
            out.insert(
                0,
                SessionRow {
                    id,
                    title: self.text("title.new_row", &[]),
                    changed_ms: now_ms(),
                    state: Some(self.state_of(state, slot)),
                },
            );
        }
        out.truncate(MAX_SESSIONS_LISTED);
        out
    }

    /// Whether a conversation can be handed to the Claude desktop app: it is one of Claude Code,
    /// with something said in it.
    pub(super) fn handable(&self, state: &mut State, key: &str) -> bool {
        let Some(desktop) = &self.setup.desktop else {
            return false;
        };
        let own = state.slot(key).filter(|s| s.persona.is_none());
        let Some(id) = own.and_then(Slot::id) else {
            return false;
        };
        if !state.on_desktop.contains(&id) && desktop.has(&id) {
            state.on_desktop.insert(id.clone());
        }
        state.on_desktop.contains(&id)
    }

    /// Tells the page of the conversations as they are known now.
    pub(super) fn send_sessions(&self, state: &mut State) {
        let personas = state.slots.iter().any(|s| s.persona.is_some());
        if state.closed || !(state.offered || personas) {
            return;
        }
        self.remember_open(state);
        state.listed = self.rows(state);
        let keys: Vec<String> = state.slots.iter().map(|s| s.key.clone()).collect();
        let personas = state.slots.iter().any(|s| s.persona.is_some());
        let open = keys
            .into_iter()
            .filter_map(|key| {
                let can_desktop = self.handable(state, &key);
                let slot = state.slot(&key)?;
                let id = slot.id();
                let known = || {
                    let mut all = state.known.iter().flatten();
                    all.find(|k| Some(&k.id) == id.as_ref())
                        .map(|k| state.title(&k.id, &k.title))
                };
                let title = slot
                    .running()
                    .map(|r| r.persona.name.clone())
                    .or_else(known)
                    .filter(|title| !title.is_empty())
                    // A page names an untitled one after the agent in front, which may be a persona.
                    .or_else(|| personas.then(|| state.name_in(&key)))
                    .unwrap_or_default();
                Some(OpenConvo {
                    state: self.state_of(state, slot),
                    key,
                    id,
                    title,
                    can_desktop,
                    persona: slot.running().is_some(),
                    paused: slot.paused,
                })
            })
            .collect();
        let current = state
            .front_slot()
            .and_then(Slot::id)
            .filter(|id| state.listed.iter().any(|s| &s.id == id));
        let archived = state
            .known
            .iter()
            .flatten()
            .filter(|s| state.archived.contains(&s.id))
            .take(MAX_SESSIONS_LISTED)
            .map(|s| SessionRow {
                id: s.id.clone(),
                title: state.title(&s.id, &s.title),
                changed_ms: s.changed_ms,
                state: None,
            })
            .collect();
        self.hub.page.notify(&BridgeMessage::Sessions {
            sessions: state.listed.clone(),
            current,
            can: state.known.is_some() || personas,
            open,
            front: state.front.clone(),
            archived: Some(archived),
        });
    }
}
