//! Choosing between conversations and providers.

use super::*;

impl Hosted {
    /// Makes this the conversation the player talks to and sees on the panel.
    pub(super) fn bring(&self, state: &mut State, key: &str) {
        if key == state.front {
            return;
        }
        let before = std::mem::replace(&mut state.front, key.to_owned());
        self.hub.set_front(key);
        state.spoken.clear();
        if let Some(slot) = state.slot(&before).filter(|s| s.persona.is_none()) {
            slot.memory.remember.store(false, Ordering::Relaxed);
        }
        // A new one in which nothing was asked is not kept: there is nothing in it to come back
        // to. Going over to a persona is not leaving it.
        let aside = state.slot(key).is_some_and(|s| s.persona.is_some());
        if !aside && state.slot(&before).is_some_and(Slot::untouched) {
            self.close_slot(state, &before);
        }
        let Some(slot) = state.slot_mut(key) else {
            return;
        };
        slot.used_at = Instant::now();
        let parked = slot.parked;
        // At its next start the bridge goes on with the last conversation of the workspace
        // itself.
        if slot.dir == self.setup.workspace {
            slot.memory.remember.store(true, Ordering::Relaxed);
            let id = if slot.is_new() && !slot.prompted {
                None
            } else {
                slot.id()
            };
            slot.memory.store.save(id.as_deref());
        }
        if parked {
            self.launch(state, key);
        }
        let Some(slot) = state.slot(key) else { return };
        self.notify_providers(state);
        self.notify_agent(state, slot);
        let (turn, text) = slot
            .last_reply
            .as_ref()
            .map_or((0, String::new()), |r| (r.turn, r.text.clone()));
        self.hub.page.notify(&BridgeMessage::Reply {
            turn,
            text,
            done: true,
            thought: false,
            stop: None,
        });
        Panels::bring(&self.hub, Some(slot.panel.clone()));
        self.list_self(state);
        self.send_sessions(state);
    }

    /// Goes on in another conversation of the agent, or (`None`) in a new one. Each has a process
    /// of its own, so the one that was in front goes on with what it is doing. `None` as the
    /// answer: it was not opened. Otherwise: resolves with whether the agent is ready in it.
    pub(super) fn open_session(&self, state: &mut State, id: Option<String>) -> Option<Launched> {
        if state.closed {
            return None;
        }
        let ready = || Some(watch::channel(Some(true)).1);
        let open = match &id {
            None => state.own_slots().find(|s| s.is_new() && !s.prompted),
            Some(id) => state.slots.iter().find(|s| s.id().as_ref() == Some(id)),
        };
        if let Some(key) = open.map(|s| s.key.clone()) {
            self.bring(state, &key);
            return ready();
        }
        if let Some(id) = &id
            && !state.listed.iter().any(|s| &s.id == id)
        {
            return None;
        }
        if state.own_slots().count() >= MAX_OPEN {
            // The one that was left alone longest and has nothing to do makes room.
            let idle = state
                .own_slots()
                .filter(|s| {
                    !s.paused
                        && s.key != state.front
                        && s.waiting.is_empty()
                        && !busy(self.status_of(state, s))
                })
                .min_by_key(|s| s.used_at)
                .map(|s| s.key.clone());
            let Some(idle) = idle else {
                self.note(
                    state,
                    format!(
                        "{MAX_OPEN} conversations are open and busy. Wait for one to finish, or stop one, before you open another."
                    ),
                );
                return None;
            };
            self.close_slot(state, &idle);
        }
        // A new one gets a folder of its own; an earlier one goes on where it lives.
        let (dir, made) = match &id {
            None => (
                self.setup.workspace.join(CONVERSATIONS_DIR).join(format!(
                    "{}-{}",
                    stamp(),
                    suffix()
                )),
                true,
            ),
            Some(id) => (
                state
                    .where_of
                    .get(id)
                    .cloned()
                    .unwrap_or_else(|| self.setup.workspace.clone()),
                false,
            ),
        };
        let key = self.make_slot(state, id, dir, made);
        let launched = self.launch(state, &key);
        self.bring(state, &key);
        launched
    }

    /// The folders of conversations, newest first: their names begin with when they were made.
    pub(super) fn folders(&self) -> Vec<PathBuf> {
        let conversations = self.setup.workspace.join(CONVERSATIONS_DIR);
        let mut names: Vec<String> = std::fs::read_dir(&conversations)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| {
                (1..=40).contains(&n.len())
                    && n.chars()
                        .all(|c| c.is_ascii_digit() || c.is_ascii_lowercase() || c == '-')
            })
            .collect();
        names.sort_unstable_by(|a, b| b.cmp(a));
        names.truncate(MAX_FOLDERS);
        names.into_iter().map(|n| conversations.join(n)).collect()
    }

    /// Asks the agent which conversations it has here, and tells the page.
    pub(super) async fn tell_sessions(&self) -> Vec<SessionRow> {
        let _one = self.listing.lock().await;
        let (asked, open_dirs, mut in_folder) = {
            let state = self.lock();
            // While the one in front is started there is nothing to say: the list follows as
            // soon as it is up.
            if state.front_slot().is_some_and(|s| s.launching.is_some()) {
                return state.listed.clone();
            }
            let asked = state
                .front_slot()
                .filter(|s| s.host.is_some() && s.persona.is_none())
                .or_else(|| state.own_slots().find(|s| s.host.is_some()))
                .and_then(|s| Some((s.key.clone(), s.host.clone()?)));
            let open: HashSet<PathBuf> = state.slots.iter().map(|s| s.dir.clone()).collect();
            (asked, open, state.in_folder.clone())
        };
        let mut sessions = None;
        let mut where_of = HashMap::new();
        if let Some((_, host)) = &asked {
            let workspace = &self.setup.workspace;
            sessions = host.sessions(Some(workspace), MAX_SESSIONS_ASKED).await;
        }
        if let Some(((_, host), sessions)) = asked.as_ref().zip(sessions.as_mut()) {
            for s in sessions.iter() {
                where_of.insert(s.id.clone(), self.setup.workspace.clone());
            }
            // Those that were started as new ones each have a folder. One that is open may have
            // changed; the others are as they were.
            let folders = if host.runs_elsewhere() {
                Vec::new()
            } else {
                self.folders()
            };
            for folder in folders {
                let kept = (!open_dirs.contains(&folder))
                    .then(|| in_folder.get(&folder).cloned())
                    .flatten();
                let theirs = match kept {
                    Some(theirs) => theirs,
                    None => {
                        let theirs = host
                            .sessions(Some(&folder), MAX_SESSIONS_ASKED)
                            .await
                            .unwrap_or_default();
                        in_folder.insert(folder.clone(), theirs.clone());
                        theirs
                    }
                };
                for s in &theirs {
                    where_of.insert(s.id.clone(), folder.clone());
                }
                sessions.extend(theirs);
            }
            let mut seen = HashSet::new();
            sessions.retain(|s| seen.insert(s.id.clone()));
            sessions.sort_by_key(|s| std::cmp::Reverse(s.changed_ms));
            sessions.truncate(MAX_SESSIONS_ASKED);
        }
        let mut state = self.lock();
        if state.closed {
            return state.listed.clone();
        }
        // One that is being started again cannot say; what the others had said still holds.
        let asked_key = asked.as_ref().map(|(key, _)| key.as_str());
        if sessions.is_none()
            && state
                .own_slots()
                .any(|s| s.host.is_some() && Some(s.key.as_str()) != asked_key)
        {
            return state.listed.clone();
        }
        state.where_of.extend(where_of);
        state.in_folder = in_folder;
        let none = sessions.is_none();
        state.known = sessions;
        // An agent that is not running has none to offer, which the page knows from its status:
        // said once, not at every turn of events.
        if none && !state.offered {
            state.listed.clear();
            return Vec::new();
        }
        state.offered = true;
        self.send_sessions(&mut state);
        state.offered = !none;
        state.listed.clone()
    }

    /// Puts a conversation away, or back. One that is open is closed for it; the one the player
    /// is in makes way for a new one.
    pub(super) fn archive(&self, state: &mut State, id: &str, away: bool) {
        let listed = state.known.iter().flatten().any(|s| s.id == id);
        if state.closed || !listed || state.archived.contains(id) == away {
            return self.send_sessions(state);
        }
        let open = away
            .then(|| state.slots.iter().find(|s| s.id().as_deref() == Some(id)))
            .flatten();
        if let Some(slot) = open
            && (!slot.waiting.is_empty() || busy(self.status_of(state, slot)))
        {
            let title = Self::title_of(state, slot);
            self.note(
                state,
                format!(
                    "{title} is still at work. Stop it, or wait for it, before you archive it."
                ),
            );
            return self.send_sessions(state);
        }
        let open = open.map(|s| s.key.clone());
        if away {
            state.archived.insert(id.to_owned());
            // The next start of the bridge does not go on with one that was put away.
            let store = self.store(&state.providers[state.active]);
            if store.load().as_deref() == Some(id) {
                store.save(None);
            }
        } else {
            state.archived.shift_remove(id);
        }
        while state.archived.len() > MAX_ARCHIVED {
            state.archived.shift_remove_index(0);
        }
        let written = std::fs::create_dir_all(&self.setup.workspace).and_then(|()| {
            let text = serde_json::to_vec(&state.archived)?;
            write_atomic(&self.setup.workspace.join(ARCHIVE_FILE), &text)
        });
        if let Err(error) = written {
            tracing::warn!(%error, "the archive could not be written");
        }
        if let Some(open) = open {
            if open == state.front {
                self.open_session(state, None);
            }
            self.close_slot(state, &open);
        }
        self.send_sessions(state);
    }

    /// Goes over to another of the configured providers. Every conversation that is open belongs
    /// to the one that is left, and is closed; the conversation the new one was last in opens.
    pub(super) fn select_provider(&self, state: &mut State, id: &str) {
        let Some(next) = state.providers.iter().position(|p| p.id == id) else {
            return self.notify_providers(state);
        };
        if state.closed {
            return;
        }
        // From a persona, the one in use is a way back.
        let back = (next == state.active
            && state.front_slot().is_some_and(|s| s.persona.is_some()))
        .then(|| state.own_slots().max_by_key(|s| s.used_at))
        .flatten()
        .map(|s| s.key.clone());
        if let Some(back) = back {
            return self.bring(state, &back);
        }
        let down = state.front_slot().is_none_or(|s| self.is_down(state, s));
        if next == state.active && !down {
            self.notify_providers(state);
            return self.notify_front_agent(state);
        }
        state.switches += 1;
        let switch = state.switches;
        let left = state.providers[state.active].id.clone();
        let id = id.to_owned();
        self.hub.page.notify(&BridgeMessage::Agent {
            agent: bare(&state.name, AgentStatus::Starting, &left, None),
        });
        // What waits is marked undelivered in the lines of the provider that is left, before
        // those of the next are shown.
        // The personas stay: they have providers of their own.
        let keys: Vec<String> = state.own_slots().map(|s| s.key.clone()).collect();
        let closing: Vec<JoinHandle<()>> = keys
            .iter()
            .filter_map(|key| self.close_slot(state, key))
            .collect();
        let Some(me) = self.me.upgrade() else { return };
        tokio::spawn(async move {
            join_all(closing).await;
            let mut state = me.lock();
            if switch != state.switches || state.closed {
                return;
            }
            // By its id again: a reload may have changed the list meanwhile.
            let next = state.providers.iter().position(|p| p.id == id);
            state.active = next.unwrap_or(state.active);
            state.name = state.providers[state.active].display_name();
            state.failure = None;
            state.known = None;
            state.listed.clear();
            state.spoken.clear();
            state.where_of.clear();
            state.in_folder.clear();
            if state.offered {
                state.offered = false;
                me.hub.page.notify(&BridgeMessage::Sessions {
                    sessions: Vec::new(),
                    current: None,
                    can: false,
                    open: Vec::new(),
                    front: String::new(),
                    archived: None,
                });
            }
            me.hub.switch_bucket(&state.providers[state.active].id);
            me.notify_providers(&state);
            me.open_first(&mut state);
            // The personas are still there.
            if state.slots.iter().any(|s| s.persona.is_some()) {
                me.send_sessions(&mut state);
            }
        });
    }

    pub(super) fn browse(&self) {
        let me = self.me.clone();
        tokio::spawn(async move {
            if let Some(me) = me.upgrade() {
                me.tell_sessions().await;
            }
        });
    }
}
