//! What a host says: its status, its answers, and what was said before.

use super::*;

impl Hosted {
    pub(super) fn on_event(&self, key: &str, generation: u64, event: HostEvent) {
        let mut state = self.lock();
        let Some(slot) = state.slot_mut(key) else {
            return;
        };
        match event {
            HostEvent::Status(agent) => {
                let failing = slot.launching.is_some() && agent.status == AgentStatus::Error;
                if slot.generation != generation
                    || slot.between
                    || slot.desktop.is_some()
                    || failing
                {
                    return;
                }
                self.tell_status(&mut state, key, agent);
            }
            HostEvent::Reply(reply) => self.on_reply(&mut state, key, reply),
            HostEvent::Trace(traced) => self.on_trace(&mut state, key, traced),
            HostEvent::Paused => self.say_written(&mut state, key, None),
            HostEvent::Past(past) => self.on_past(&mut state, key, past),
        }
    }

    pub(super) fn tell_status(&self, state: &mut State, key: &str, mut agent: HostedAgent) {
        // It may have introduced itself.
        let name = clip(&agent.name, MAX_AGENT_NAME_CHARS);
        let own = state.slot(key).is_some_and(|s| s.persona.is_none());
        if own && !name.is_empty() {
            state.name = name;
        }
        if let Some(slot) = state.slot(key) {
            agent.paused = slot.paused;
        }
        let front = key == state.front;
        let status = agent.status;
        let error = agent.error.as_ref().map(|e| e.message.clone());
        if front {
            self.hub.page.notify(&BridgeMessage::Agent { agent });
        }
        self.list_self(state);
        let Some(slot) = state.slot_mut(key) else {
            return;
        };
        let was = slot.seen.replace(status);
        if was != Some(status) {
            if matches!(
                was,
                Some(AgentStatus::Working | AgentStatus::WaitingPermission)
            ) && status == AgentStatus::Error
            {
                slot.interrupted = true;
            }
            // Why it stopped, and the last it wrote of its own accord, for whoever looks into it.
            if status == AgentStatus::Error {
                let said = slot.host.as_ref().map(Host::stderr).unwrap_or_default();
                for text in [error.unwrap_or_default(), said] {
                    let traced = Traced {
                        kind: TraceKind::Error,
                        text,
                        turn: 0,
                        tool: None,
                    };
                    self.on_trace(state, key, traced);
                }
            }
            // One that the player is not looking at does not come to the front by itself: a
            // word, and its mark in the list.
            if !front && let Some(slot) = state.slot(key) {
                if status == AgentStatus::WaitingPermission {
                    let title = Self::title_of(state, slot);
                    self.note(
                        state,
                        format!("{title} asks for permission. Switch to it to answer."),
                    );
                } else if status == AgentStatus::Error && was.is_some() {
                    let title = Self::title_of(state, slot);
                    self.note(state, format!("{title} has stopped with an error."));
                }
            }
            self.send_sessions(state);
        }
        if state.slot(key).is_some_and(|s| !s.waiting.is_empty()) {
            self.drain(state, key);
        }
    }

    /// Kept, and told to the page, whether the conversation is in front or not.
    pub(super) fn on_trace(&self, state: &mut State, key: &str, traced: Traced) {
        let Some(slot) = state.slot_mut(key) else {
            return;
        };
        if let Some(entry) = slot.trace.push(traced, now_ms()) {
            self.hub.page.notify(&BridgeMessage::Trace {
                convo: key.to_owned(),
                entries: vec![entry],
                reset: false,
            });
        }
    }

    pub(super) fn on_reply(&self, state: &mut State, key: &str, reply: Reply) {
        let front = key == state.front;
        if front {
            self.hub.page.notify(&BridgeMessage::Reply {
                turn: reply.turn,
                text: reply.text.clone(),
                done: reply.done,
                thought: reply.thought,
                stop: reply.stop.clone(),
            });
        }
        let Some(slot) = state.slot_mut(key) else {
            return;
        };
        slot.active_at = Instant::now();
        if !reply.done {
            if !reply.thought {
                self.say_written(state, key, Some(&reply.text));
            }
            return;
        }
        slot.last_reply = Some(reply.clone());
        match reply.stop.as_deref() {
            Some("cancelled") => {}
            Some("error") => slot.interrupted = true,
            _ => slot.interrupted = false,
        }
        let spoke = slot.spoke();
        let mut speech = std::mem::take(&mut slot.speech);
        self.record_panel(state, key);
        // A new conversation is among the agent's sessions, and has its title, once it has an
        // answer in it.
        let me = self.me.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if let Some(hosted) = me.upgrade() {
                hosted.tell_sessions().await;
            }
        });
        let text = utf16_prefix(reply.text.trim(), MAX_REQUEST_CHARS);
        if text.is_empty() {
            return;
        }
        let agent = Self::reference(state, key);
        self.hub.add_line(
            ChatFrom::Agent,
            NewLine {
                text: text.to_owned(),
                agent: Some(agent.clone()),
                convo: Some(key.to_owned()),
                ..NewLine::default()
            },
        );
        // Nobody wants to hear the rest of what they stopped, and an error is on the panel.
        let stopped = matches!(reply.stop.as_deref(), Some("cancelled" | "error"));
        if spoke || state.closed || !self.connected() || stopped {
            voice::hush(&self.hub, speech.id());
            return;
        }
        let text = clip(text, MAX_SAY_CHARS);
        self.hub.page.notify(&BridgeMessage::ConvoReply {
            convo: key.to_owned(),
            agent: agent.clone(),
            text: text.clone(),
        });
        if let Some(words) = speech.flush() {
            voice::aloud_part(&self.hub, speech.id(), words, agent, Some(key.to_owned()));
        }
    }

    /// Says what has become sayable of an answer that is still being written: with `piece`, the
    /// sentences it completes; without, all there is, as the agent stops writing to do something.
    fn say_written(&self, state: &mut State, key: &str, piece: Option<&str>) {
        if state.closed || !self.connected() {
            return;
        }
        let agent = Self::reference(state, key);
        let Some(slot) = state.slot_mut(key) else {
            return;
        };
        if slot.spoke() {
            return;
        }
        let words = match piece {
            Some(piece) => slot.speech.push(piece),
            None => slot.speech.flush(),
        };
        if let Some(words) = words {
            let answer = slot.speech.id();
            voice::aloud_part(&self.hub, answer, words, agent, Some(key.to_owned()));
        }
    }

    pub(super) fn on_past(&self, state: &mut State, key: &str, past: Vec<PastLine>) {
        let agent = Self::reference(state, key);
        let Some(slot) = state.slot_mut(key) else {
            return;
        };
        // Once: a process that is started again opens the same session, and tells the same.
        if slot.past_told {
            return;
        }
        slot.past_told = true;
        let words = |line: &PastLine| {
            let text = match line.from {
                ChatFrom::Player => own_words(&line.text),
                ChatFrom::Agent => &line.text,
            };
            utf16_prefix(text.trim(), MAX_REQUEST_CHARS).to_owned()
        };
        let mut from = 0;
        if slot.returning {
            // Back from the desktop app: the conversation's lines have all that was said before
            // it went. What is new follows the player's last request here and its answer; where
            // nothing was asked here, the lines told before.
            slot.returning = false;
            let asked = slot.last_asked.as_ref().and_then(|last| {
                past.iter()
                    .rposition(|l| l.from == ChatFrom::Player && &words(l) == last)
            });
            from = match asked {
                Some(asked) => {
                    let mut from = asked + 1;
                    while past.get(from).is_some_and(|l| l.from == ChatFrom::Agent) {
                        from += 1;
                    }
                    from
                }
                None => slot.past_count.min(past.len()),
            };
        }
        slot.past_count = past.len();
        slot.last_asked = None;
        for line in past.iter().skip(from) {
            let text = words(line);
            if text.is_empty() {
                continue;
            }
            let (taken_by, by) = match line.from {
                ChatFrom::Player => (Some(agent.clone()), None),
                ChatFrom::Agent => (None, Some(agent.clone())),
            };
            self.hub.add_line(
                line.from,
                NewLine {
                    text,
                    agent: by,
                    taken_by,
                    past: true,
                    convo: Some(key.to_owned()),
                    ..NewLine::default()
                },
            );
        }
    }

    /// Writes down which panel belongs to the conversation, so that it has it again.
    pub(super) fn record_panel(&self, state: &mut State, key: &str) {
        let Some(slot) = state.slot(key) else { return };
        // A conversation with a folder of its own is found by the folder.
        if slot.dir != self.setup.workspace {
            return;
        }
        let Some(id) = slot.id() else { return };
        let name = slot.panel_name.clone();
        if state.panel_names.get(&id) == Some(&name) {
            return;
        }
        state.panel_names.insert(id, name);
        while state.panel_names.len() > MAX_PANEL_NAMES {
            state.panel_names.shift_remove_index(0);
        }
        let written = create_private_dir(&self.setup.panels_dir).and_then(|()| {
            let text = serde_json::to_vec(&state.panel_names)?;
            write_atomic(&self.setup.panels_dir.join(PANEL_INDEX), &text)
        });
        if let Err(error) = written {
            tracing::warn!(%error, "the list of panels could not be written");
        }
    }
}
