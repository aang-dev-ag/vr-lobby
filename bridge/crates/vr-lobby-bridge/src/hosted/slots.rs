//! The open conversations: their processes and panels, and the requests that wait for them.

use super::*;

/// What a slot is made of.
struct NewSlot {
    opened: Option<String>,
    dir: PathBuf,
    made: bool,
    panel_dir: PathBuf,
    panel_name: String,
    store: SessionStore,
    persona: Option<Arc<HostedSetup>>,
}

/// Sent when the player presses Resume on a stopped or interrupted conversation with nothing queued.
const CONTINUE_TEXT: &str = "Continue where you left off.";
const CONTINUE_CONTEXT: &str =
    "(From the lobby: The player pressed Resume. Continue from where you left off.)";

impl Hosted {
    pub(super) fn store(&self, provider: &ProviderSection) -> SessionStore {
        Self::store_in(&self.setup.workspace, provider)
    }

    fn store_in(workspace: &Path, provider: &ProviderSection) -> SessionStore {
        SessionStore::new(workspace, &provider_key(provider), Some(&provider.id))
    }

    /// The conversation a start goes on with: the one the player was last in, unless it was put
    /// away since.
    pub(super) fn to_resume(&self, state: &State) -> Option<String> {
        self.store(&state.providers[state.active])
            .load()
            .filter(|id| !state.archived.contains(id))
    }

    pub(super) fn open_first(&self, state: &mut State) {
        let resume = self.to_resume(state);
        let key = self.make_slot(state, resume, self.setup.workspace.clone(), false);
        state.front.clone_from(&key);
        self.hub.set_front(&key);
        let remember = state.slot(&key);
        if let Some(slot) = remember {
            slot.memory.remember.store(true, Ordering::Relaxed);
            Panels::bring(&self.hub, Some(slot.panel.clone()));
        }
        self.reopen(state);
        self.list_self(state);
        self.launch(state, &key);
    }

    /// Opens the other conversations that were open before, each without a process until the
    /// player chooses it.
    fn reopen(&self, state: &mut State) {
        let conversations = self.setup.workspace.join(CONVERSATIONS_DIR);
        let projects = projects_of(&state.providers[state.active], &self.setup);
        for (id, dir) in self.store(&state.providers[state.active]).load_open() {
            let allowed = dir == self.setup.workspace
                || projects.contains(&dir)
                || (dir.parent() == Some(conversations.as_path())
                    && !dir.ends_with("..")
                    && dir.is_dir());
            if state.own_slots().count() >= MAX_OPEN
                || !allowed
                || state.archived.contains(&id)
                || state.slots.iter().any(|s| s.id().as_ref() == Some(&id))
            {
                continue;
            }
            let key = self.make_slot(state, Some(id), dir, false);
            if let Some(slot) = state.slot_mut(&key) {
                slot.parked = true;
            }
        }
    }

    /// Writes down what is open now, for the next start.
    pub(super) fn remember_open(&self, state: &State) {
        // None at all only while the provider is being changed: what was open stays.
        if state.own_slots().next().is_none() {
            return;
        }
        let open: Vec<(String, PathBuf)> = state
            .own_slots()
            .filter(|s| !s.untouched())
            .filter_map(|s| Some((s.id()?, s.dir.clone())))
            .collect();
        self.store(&state.providers[state.active]).save_open(&open);
    }

    pub(super) fn make_slot(
        &self,
        state: &mut State,
        opened: Option<String>,
        dir: PathBuf,
        made: bool,
    ) -> String {
        let panel_name = if dir != self.setup.workspace {
            dir.file_name().map_or_else(
                || format!("c-{}-{}", stamp(), suffix()),
                |n| n.to_string_lossy().into_owned(),
            )
        } else {
            match &opened {
                Some(id) => state.panel_names.get(id).cloned().unwrap_or_else(|| {
                    let digest = Sha256::digest(id.as_bytes());
                    let short: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
                    format!("s-{short}")
                }),
                None => format!("c-{}-{}", stamp(), suffix()),
            }
        };
        let panel_dir = self.setup.panels_dir.join(&panel_name);
        let store = self.store(&state.providers[state.active]);
        self.push_slot(
            state,
            NewSlot {
                opened,
                dir,
                made,
                panel_dir,
                panel_name,
                store,
                persona: None,
            },
        )
    }

    /// A persona has one conversation, which it goes on with, and one panel.
    pub(super) fn make_persona_slot(&self, state: &mut State, own: Arc<HostedSetup>) -> String {
        let store = Self::store_in(&own.workspace, &own.providers[0]);
        let key = self.push_slot(
            state,
            NewSlot {
                opened: store.load(),
                dir: own.workspace.clone(),
                made: false,
                panel_dir: own.panels_dir.join("panel"),
                panel_name: "panel".into(),
                store,
                persona: Some(own),
            },
        );
        if let Some(slot) = state.slot(&key) {
            slot.memory.remember.store(true, Ordering::Relaxed);
        }
        key
    }

    fn push_slot(&self, state: &mut State, new: NewSlot) -> String {
        let NewSlot {
            opened,
            dir,
            made,
            panel_dir,
            panel_name,
            store,
            persona,
        } = new;
        state.slot_serial += 1;
        let key = format!("c{}", state.slot_serial);
        let panel = Panel::open(&self.hub, &key, panel_dir);
        if let Some(running) = persona.as_ref().and_then(|own| own.persona.clone()) {
            panel.make_for(running);
        }
        let memory = Arc::new(Memory {
            wanted: Mutex::new(opened.clone()),
            remember: AtomicBool::new(false),
            store,
        });
        let now = Instant::now();
        state.slots.push(Slot {
            key: key.clone(),
            dir,
            made,
            opened,
            provider: state.active,
            persona,
            memory,
            host: None,
            generation: 0,
            nonce: None,
            panel,
            panel_name,
            prompted: false,
            past_told: false,
            returning: false,
            said: 0,
            speech: Sentences::default(),
            last_asked: None,
            past_count: 0,
            used_at: now,
            active_at: now,
            last_reply: None,
            waiting: VecDeque::new(),
            between: false,
            launching: None,
            only_when_told: false,
            restart_failed_at: None,
            seen: None,
            trace: TraceLog::default(),
            parked: false,
            desktop: None,
            held: false,
            paused: false,
            interrupted: false,
        });
        key
    }

    /// A host for the next process of a conversation. It is not started yet.
    pub(super) fn new_host(&self, state: &mut State, key: &str) -> Option<Host> {
        let nonce = match security::new_token() {
            Ok(token) => token.expose().to_owned(),
            Err(error) => {
                tracing::error!(%error, "no random numbers");
                return None;
            }
        };
        let slot = state.slot(key)?;
        let provider = slot.provider_of(&state.providers).clone();
        let setup = slot.persona.clone().unwrap_or_else(|| self.setup.clone());
        let chosen = state
            .overrides
            .get(&provider.id)
            .cloned()
            .unwrap_or_default();
        let resolved = provider
            .command
            .as_deref()
            .and_then(|c| resolve_agent(c).ok());
        let generation = slot.generation + 1;
        // Read again if the owner changed a file: this is where the next process learns what it
        // is told first and what it may do without asking.
        let files = self.hub.ext.fresh();
        let config = HostConfig {
            connect: connector(provider.clone(), slot.dir.clone(), setup.clone()),
            cwd: slot.dir.clone(),
            project_dirs: projects_of(&provider, &setup).to_vec(),
            provider_id: Some(provider.id.clone()),
            name: provider.name.is_some().then(|| provider.display_name()),
            known_as: provider.display_name(),
            default_model: chosen.0.or_else(|| provider.model.clone()),
            default_effort: chosen.1.or_else(|| provider.effort.clone()),
            model_filter: provider.models.clone().unwrap_or_default(),
            modes: mode_rules(&provider),
            allow_auto_mode: provider.allow_auto_mode,
            // The player's switch is for their own agent; a persona goes by what its owner allowed.
            auto_approve: match &setup.persona {
                None => Some(self.auto_approve.clone() as _),
                Some(running) => persona_auto_approve(running.persona.auto_approve),
            },
            own_tools: (!provider.ask_tools).then(|| OwnTools {
                server: "vr-lobby",
                allow: files.tools.unasked(),
            }),
            first_prompt: Some(match &setup.persona {
                Some(persona) => persona_prompt(persona, files.texts.prompt().as_deref()),
                None => first_prompt(
                    projects_of(&provider, &setup),
                    files.texts.prompt().as_deref(),
                ),
            }),
            install_hint: resolved.and_then(|r| r.install_hint),
            session: Some(slot.memory.clone()),
            mcp_servers: mcp_servers(
                setup.mcp_port,
                setup.shim.clone(),
                nonce.clone(),
                setup.persona.is_none(),
            ),
            panel: Some(slot.panel.clone()),
            timeouts: setup.timeouts,
            counters: self.counters.clone(),
        };
        let events = self.events.clone();
        let from = key.to_owned();
        let host = Host::new(
            config,
            Box::new(move |event| {
                let _ = events.send((from.clone(), generation, event));
            }),
        );
        host.page_connected(self.connected());
        let slot = state.slot_mut(key)?;
        if let Some(old) = slot.nonce.replace(nonce.clone()) {
            self.hub.panels.unregister(&old);
        }
        self.hub.panels.admit(&nonce, slot.panel.clone());
        slot.generation = generation;
        slot.host = Some(host.clone());
        slot.parked = false;
        Some(host)
    }

    /// Starts the agent of a conversation, for the first time or again. What goes wrong is its
    /// status. Resolves with whether it is ready.
    pub(super) fn launch(&self, state: &mut State, key: &str) -> Option<Launched> {
        let slot = state.slot_mut(key)?;
        if let Some(launching) = &slot.launching {
            return Some(launching.clone());
        }
        let (done, launched) = watch::channel(None);
        slot.launching = Some(launched.clone());
        // From the first moment it is starting, not stopped.
        slot.between = true;
        slot.parked = false;
        let me = self.me.upgrade()?;
        let key = key.to_owned();
        tokio::spawn(async move {
            let ready = me.run_launch(&key).await;
            let ready = me.launched(&key, ready);
            let _ = done.send(Some(ready));
            me.tell_sessions().await;
        });
        Some(launched)
    }

    /// Ends what is left of the last process: the program and all it started.
    pub(super) async fn tear_down(&self, key: &str) {
        let host = {
            let mut state = self.lock();
            let Some(slot) = state.slot_mut(key) else {
                return;
            };
            let Some(host) = slot.host.clone() else {
                return;
            };
            slot.between = true;
            if let Some(slot) = state.slot(key) {
                let now = self.view(&state, slot);
                self.tell_status(&mut state, key, now);
            }
            host
        };
        host.close().await;
        let mut state = self.lock();
        if let Some(nonce) = state.slot_mut(key).and_then(|s| s.nonce.take()) {
            self.hub.panels.unregister(&nonce);
        }
    }

    /// Makes the workspace and a host ready, under the lock. `None` when there is nothing to
    /// start.
    pub(super) fn next_host(&self, key: &str) -> Option<Host> {
        let mut state = self.lock();
        if state.closed {
            return None;
        }
        let dir = state.slot(key)?.dir.clone();
        match std::fs::create_dir_all(&dir) {
            Ok(()) => state.failure = None,
            Err(error) => {
                let message = format!("The workspace {} cannot be used: {error}", dir.display());
                tracing::warn!("{message}");
                state.failure = Some(HostError {
                    code: "workspace".into(),
                    message: clip(&message, 400),
                });
            }
        }
        state.slot_mut(key)?.between = false;
        if state.failure.is_some() {
            state.slot_mut(key)?.host = None;
            return None;
        }
        if key == state.front && state.slot(key).is_some_and(|s| s.persona.is_none()) {
            state.name = state.providers[state.active].display_name();
        }
        self.new_host(&mut state, key)
    }

    pub(super) async fn run_launch(&self, key: &str) -> bool {
        self.tear_down(key).await;
        let Some(host) = self.next_host(key) else {
            return false;
        };
        if host.start().await.is_ok() {
            return true;
        }
        if !host.died_loading() || self.lock().slot(key).is_none() {
            return false;
        }
        tracing::info!(
            "the agent did not survive opening its last session; starting it once more with a fresh one"
        );
        self.tear_down(key).await;
        match self.next_host(key) {
            Some(host) => host.start().await.is_ok(),
            None => false,
        }
    }

    pub(super) fn launched(&self, key: &str, ready: bool) -> bool {
        let mut state = self.lock();
        let closed = state.closed;
        let Some(slot) = state.slot_mut(key) else {
            return false;
        };
        slot.launching = None;
        slot.between = false;
        if closed {
            return false;
        }
        if !ready && let Some(slot) = state.slot(key) {
            let now = self.view(&state, slot);
            self.tell_status(&mut state, key, now);
        }
        if ready && state.slot(key).is_some_and(|s| !s.waiting.is_empty()) {
            self.drain(&mut state, key);
        }
        ready
    }

    /// Its process is gone, or never came up, and nothing is being done about it.
    pub(super) fn is_down(&self, state: &State, slot: &Slot) -> bool {
        !state.closed
            && slot.launching.is_none()
            && matches!(
                self.status_of(state, slot),
                AgentStatus::Error | AgentStatus::Stopped
            )
    }

    /// Only ever for something the player did.
    pub(super) fn restart(&self, state: &mut State, key: &str) -> Option<JoinHandle<bool>> {
        tracing::info!("starting the agent again");
        let mut launched = self.launch(state, key)?;
        let me = self.me.upgrade()?;
        let key = key.to_owned();
        Some(tokio::spawn(async move {
            let ready = launched
                .wait_for(Option::is_some)
                .await
                .is_ok_and(|r| *r == Some(true));
            let mut state = me.lock();
            if let Some(slot) = state.slot_mut(&key) {
                if ready {
                    slot.restart_failed_at = None;
                    slot.only_when_told = false;
                } else {
                    let now = Instant::now();
                    slot.only_when_told = slot
                        .restart_failed_at
                        .is_some_and(|at| now - at < RESTART_WINDOW);
                    slot.restart_failed_at = Some(now);
                    if slot.only_when_told {
                        tracing::warn!(
                            "the agent could not be started twice in a row; it stays off until Restart is pressed in the lobby"
                        );
                    }
                }
            }
            ready
        }))
    }

    /// None of those waiting will be delivered.
    pub(super) fn give_up(&self, state: &mut State, key: &str) {
        let agent = Self::reference(state, key);
        let Some(slot) = state.slot_mut(key) else {
            return;
        };
        for waiting in std::mem::take(&mut slot.waiting) {
            self.hub.amend_line(&waiting.line, |m| {
                m.undelivered = true;
                m.agent = Some(agent.clone());
            });
        }
    }

    /// Gives the agent the oldest waiting request if it is idle; starts it again for it if its
    /// process is gone.
    pub(super) fn drain(&self, state: &mut State, key: &str) {
        loop {
            let Some(slot) = state.slot(key) else { return };
            let Some(next) = slot.waiting.front() else {
                return;
            };
            if state.closed || slot.paused {
                return;
            }
            if slot.desktop.is_some() {
                return self.give_up(state, key);
            }
            if self.is_down(state, slot) {
                if slot.only_when_told {
                    return self.give_up(state, key);
                }
                let Some(restarted) = self.restart(state, key) else {
                    return;
                };
                let me = self.me.clone();
                let key = key.to_owned();
                tokio::spawn(async move {
                    let ready = restarted.await.unwrap_or(false);
                    let Some(me) = me.upgrade() else { return };
                    let mut state = me.lock();
                    if ready {
                        me.drain(&mut state, &key);
                    } else {
                        me.give_up(&mut state, &key);
                    }
                });
                return;
            }
            if self.status_of(state, slot) != AgentStatus::Idle {
                return;
            }
            let (text, context) = (next.text.clone(), next.context.clone());
            let picture = next.picture.clone();
            let sent = self.prompt_slot(state, key, &text, context.as_deref(), picture.as_ref());
            if matches!(sent, Err((PromptRefusal::Busy, _))) {
                return; // A button of the panel was first.
            }
            let agent = Self::reference(state, key);
            let Some(waiting) = state.slot_mut(key).and_then(|s| s.waiting.pop_front()) else {
                return;
            };
            let delivered = sent.is_ok();
            self.hub.amend_line(&waiting.line, |m| {
                if delivered {
                    m.taken_by = Some(agent);
                } else {
                    m.undelivered = true;
                    m.agent = Some(agent);
                }
            });
            if delivered {
                return;
            }
        }
    }

    /// Prompts a conversation to continue where it left off, and records the line in its chat.
    pub(super) fn continue_slot(&self, state: &mut State, key: &str) -> bool {
        if self
            .prompt_slot(state, key, CONTINUE_TEXT, Some(CONTINUE_CONTEXT), None)
            .is_err()
        {
            return false;
        }
        let agent = Self::reference(state, key);
        self.hub.add_line(
            ChatFrom::Player,
            NewLine {
                text: CONTINUE_TEXT.to_owned(),
                agent: Some(agent.clone()),
                taken_by: Some(agent),
                convo: Some(key.to_owned()),
                ..NewLine::default()
            },
        );
        true
    }

    /// Queues a continue prompt behind a turn that is still winding down.
    pub(super) fn queue_continue(&self, state: &mut State, key: &str) {
        if state
            .slot(key)
            .is_none_or(|s| s.waiting.len() >= MAX_WAITING)
        {
            return;
        }
        let agent = Self::reference(state, key);
        let line = self.hub.add_line(
            ChatFrom::Player,
            NewLine {
                text: CONTINUE_TEXT.to_owned(),
                agent: Some(agent),
                convo: Some(key.to_owned()),
                ..NewLine::default()
            },
        );
        if let Some(slot) = state.slot_mut(key) {
            slot.waiting.push_back(Waiting {
                text: CONTINUE_TEXT.to_owned(),
                context: Some(CONTINUE_CONTEXT.to_owned()),
                picture: None,
                line,
            });
        }
    }

    /// Starts a turn of a conversation.
    pub(super) fn prompt_slot(
        &self,
        state: &mut State,
        key: &str,
        text: &str,
        context: Option<&str>,
        picture: Option<&Picture>,
    ) -> Result<(), (PromptRefusal, String)> {
        let name = state.name_in(key);
        let failure = state.failure.clone();
        let Some(slot) = state.slot_mut(key) else {
            return Err((
                PromptRefusal::NotReady,
                "That conversation is closed.".into(),
            ));
        };
        let Some(host) = &slot.host else {
            let why = failure.map_or_else(|| format!("{name} is not running."), |f| f.message);
            return Err((PromptRefusal::NotReady, why));
        };
        let with_context = match context {
            Some(context) => format!("{text}\n\n{context}"),
            None => text.to_owned(),
        };
        host.prompt_with(&with_context, picture.cloned())?;
        slot.said = 0;
        slot.speech = Sentences::default();
        slot.prompted = true;
        slot.last_asked = Some(utf16_prefix(text.trim(), MAX_REQUEST_CHARS).to_owned());
        slot.active_at = Instant::now();
        Ok(())
    }

    /// Ends a conversation's process for good. The handle resolves once it is gone.
    pub(super) fn close_slot(&self, state: &mut State, key: &str) -> Option<JoinHandle<()>> {
        // A script that was called for it has nothing left to act on.
        self.hub.ext.current().scripts.conversation_ended(key);
        self.give_up(state, key);
        let at = state.slots.iter().position(|s| s.key == key)?;
        let slot = state.slots.remove(at);
        self.hub
            .pictures
            .drop_owner(&crate::pictures::PictureOwner::Convo(key.to_owned()));
        if let Some(nonce) = &slot.nonce {
            self.hub.panels.unregister(nonce);
        }
        let workspace = self.setup.workspace.clone();
        let panels = self.setup.panels_dir.clone();
        Some(tokio::spawn(async move {
            if let Some(host) = &slot.host {
                host.close().await;
            }
            if let Some(mut launching) = slot.launching.clone() {
                let _ = launching.wait_for(Option::is_some).await;
            }
            // What was made for a conversation in which nothing was ever said has nothing to
            // keep.
            if slot.persona.is_some() || !slot.is_new() || slot.prompted {
                return;
            }
            let panel = panels.join(&slot.panel_name);
            drop(slot.panel);
            let _ = std::fs::remove_dir_all(panel);
            if slot.made && slot.dir.starts_with(workspace.join(CONVERSATIONS_DIR)) {
                // Only when empty: what the agent or the player put there stays.
                let _ = std::fs::remove_dir(&slot.dir);
            }
        }))
    }

    /// Whether a conversation's process can be ended without losing anything of it. Not the
    /// one in front: whoever asks sees to that.
    pub(super) fn can_park(&self, state: &State, s: &Slot) -> bool {
        // A persona stands in the room to be spoken to.
        s.persona.is_none()
            && !s.parked
            && !s.paused
            && !s.interrupted
            && s.desktop.is_none()
            && s.launching.is_none()
            && s.waiting.is_empty()
            && self.status_of(state, s) == AgentStatus::Idle
            // Ending the process of an agent that cannot load its session would lose
            // the conversation.
            && s.host.as_ref().is_some_and(Host::can_resume)
            && s.memory.wanted().is_some()
    }

    /// Ends a conversation's process until it is chosen again.
    pub(super) fn park(&self, state: &mut State, key: &str) {
        let Some(slot) = state.slot_mut(key) else {
            return;
        };
        // Its lines here have all that was said in it.
        slot.past_told = true;
        slot.parked = true;
        slot.generation += 1;
        let host = slot.host.take();
        if let Some(nonce) = slot.nonce.take() {
            self.hub.panels.unregister(&nonce);
        }
        if let Some(host) = host {
            tokio::spawn(async move { host.close().await });
        }
    }

    pub(super) fn park_idle(&self, after: Duration) {
        let mut state = self.lock();
        let now = Instant::now();
        let idle: Vec<String> = state
            .slots
            .iter()
            .filter(|s| {
                s.key != state.front
                    && now.saturating_duration_since(s.active_at.max(s.used_at)) >= after
                    && self.can_park(&state, s)
            })
            .map(|s| s.key.clone())
            .collect();
        for key in idle {
            let title = state.slot(&key).map(|s| self.title_of(&state, s));
            tracing::info!(
                "{} sat idle; its agent's process is ended until it is chosen again",
                title.unwrap_or_default()
            );
            self.park(&mut state, &key);
        }
    }
}
