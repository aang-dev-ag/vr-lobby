//! Conversation actions that a script of an extension carries out ([`crate::ext::script`]).
//!
//! The script only says what it wants; this is where it happens, and where it is decided
//! whether it may. A script acts on the player's own conversations and on nothing else: not on
//! a persona's, not on what an agent may do unasked, not on how agents are started.

use serde_json::{Value, json};

use super::*;
use crate::ext::commands::Heard;
use crate::ext::script::Asked;
use crate::text::clean_text;

/// The titles the player gave, by the conversation's id.
pub const TITLES_FILE: &str = ".titles.json";
const MAX_TITLES: usize = 500;
const MAX_TITLE: usize = 60;

impl State {
    /// What a conversation is called: the name it was given here, or else the agent's.
    pub(super) fn title(&self, id: &str, theirs: &str) -> String {
        self.titles
            .get(id)
            .map_or_else(|| theirs.to_owned(), Clone::clone)
    }
}

impl Hosted {
    /// The player's own conversation that a script means by its key or its id.
    fn own_key(state: &State, which: &str) -> Option<String> {
        let own = |s: &&Slot| s.key == which || s.id().as_deref() == Some(which);
        state.own_slots().find(own).map(|s| s.key.clone())
    }

    /// The id of a conversation a script means: an open one of the player's own, or one of
    /// those the agent listed.
    fn own_id(state: &State, which: &str) -> Option<String> {
        if let Some(key) = Self::own_key(state, which) {
            return state.slot(&key).and_then(Slot::id);
        }
        let known = state.known.iter().flatten().any(|s| s.id == which);
        known.then(|| which.to_owned())
    }

    /// What a script is told: the conversations as they are known now, and what was said.
    /// Nothing of where they live, how agents are started or what the bridge keeps secret.
    fn script_input(&self, state: &State, heard: &Heard, said: &str) -> Value {
        let convo = |slot: Option<&Slot>, id: Option<&str>, title: &str| {
            json!({
                "id": id,
                "key": slot.map(|s| &s.key),
                "title": title,
                "state": slot.map(|s| self.state_of(state, s)),
                "open": slot.is_some(),
                "front": slot.is_some_and(|s| s.key == state.front),
                "persona": slot.is_some_and(|s| s.persona.is_some()),
            })
        };
        let rows = self.rows(state);
        let conversations: Vec<Value> = rows
            .iter()
            .map(|row| {
                let slot = state
                    .own_slots()
                    .find(|s| s.id().as_deref() == Some(&row.id));
                convo(slot, Some(&row.id), &row.title)
            })
            .collect();
        let front = state.front_slot().map(|slot| {
            let id = slot.id();
            let row = rows.iter().find(|r| Some(&r.id) == id.as_ref());
            // A new one has no row, and so no title, before its first answer.
            let title = row.map_or("", |r| r.title.as_str());
            convo(Some(slot), id.as_deref(), title)
        });
        let numbered: Vec<Value> = state
            .spoken
            .iter()
            .map(|row| json!({ "id": row.id, "title": row.title }))
            .collect();
        json!({
            "action": heard.action,
            "said": clip(said, 200),
            "number": heard.taken.number,
            "text": heard.taken.text,
            "front": front,
            "conversations": conversations,
            "numbered": numbered,
            "max_open": MAX_OPEN,
        })
    }

    /// Has a script do what the player told the lobby. It runs on the scripts' own thread and
    /// is waited for a bounded time; when it gives no answer, what is compiled in is done, if
    /// the action is one of the bridge's own.
    pub(super) fn scripted(&self, heard: Heard, said: String, said_in: Option<String>) {
        let me = self.me.clone();
        let loaded = self.hub.ext.current();
        tokio::spawn(async move {
            let Some(me) = me.upgrade() else { return };
            let script = loaded.scripts.script_for(&heard.action);
            if script.is_some_and(|s| s.fresh_list) {
                me.tell_sessions().await;
            }
            let input = {
                let state = me.lock();
                me.script_input(&state, &heard, &said)
            };
            let strings = loaded.strings.clone();
            let result = loaded
                .scripts
                .call(&heard.action, input, said_in.clone(), strings)
                .await;
            let mut state = me.lock();
            if state.closed {
                return;
            }
            let came_of_it = match result {
                Ok(returned) => {
                    me.carry_out(&mut state, returned.asked, said_in.as_ref());
                    let ack = returned.said.or(heard.ack);
                    ack.unwrap_or_else(|| me.text("ack.done", &[]))
                }
                Err(_) => match host_commands::builtin(&heard.action, &heard.taken) {
                    Some(command) => me.command(&mut state, command, said_in.clone()),
                    None => me.text("ack.script_failed", &[]),
                },
            };
            me.hub.add_line(
                ChatFrom::Player,
                NewLine {
                    text: said,
                    spoken: true,
                    host: Some(came_of_it),
                    convo: said_in.filter(|key| state.slot(key).is_some()),
                    ..NewLine::default()
                },
            );
        });
    }

    /// Does what a script asked for, in its order, as far as each thing is allowed.
    fn carry_out(&self, state: &mut State, asked: Vec<Asked>, said_in: Option<&String>) {
        // The conversation that was last asked to be opened, for `Then`.
        let mut opening: Option<Option<Launched>> = None;
        let refused = |what: &str, which: &str| {
            tracing::info!(
                "a script asked to {what} \"{}\", which it cannot",
                clip(which, 60)
            );
        };
        for asked in asked {
            if state.closed {
                return;
            }
            match asked {
                Asked::New => opening = Some(self.open_session(state, None)),
                Asked::Open(which) => {
                    opening = Some(match Self::own_key(state, &which) {
                        Some(key) => {
                            self.bring(state, &key);
                            Some(watch::channel(Some(true)).1)
                        }
                        None => self.open_session(state, Some(which)),
                    });
                }
                Asked::Then { ready, failed } => match opening.take() {
                    Some(opened) => self.note_once_open(opened, ready, failed, said_in.cloned()),
                    None => refused("say something once it is open", "nothing"),
                },
                Asked::Park(which) => {
                    let key = Self::own_key(state, &which).filter(|key| {
                        let slot = state.slot(key);
                        *key != state.front && slot.is_some_and(|s| self.can_park(state, s))
                    });
                    match key {
                        Some(key) => self.park(state, &key),
                        None => refused("park", &which),
                    }
                }
                Asked::Archive(which) => match Self::own_id(state, &which) {
                    Some(id) => self.archive(state, &id, true),
                    None => refused("archive", &which),
                },
                Asked::Unarchive(which) => self.archive(state, &which, false),
                Asked::Rename { which, title } => match Self::own_id(state, &which) {
                    Some(id) => self.rename(state, &id, &title),
                    None => refused("rename", &which),
                },
                Asked::Desktop(which) => match Self::own_key(state, &which) {
                    Some(key) => self.to_desktop(state, &key),
                    None => refused("hand over", &which),
                },
                Asked::Note { text, convo } => {
                    let convo = match convo {
                        Some(which) => Self::own_key(state, &which),
                        None => said_in.cloned(),
                    };
                    let text = clean_text(&text, crate::ext::script::MAX_TEXT);
                    if !text.is_empty() {
                        self.note_in(state, text, convo);
                    }
                }
                Asked::Numbered(ids) => {
                    let rows = self.rows(state);
                    let row = |id: &String| rows.iter().find(|r| &r.id == id).cloned();
                    state.spoken = ids.iter().filter_map(row).collect();
                }
                Asked::Log(line) => tracing::info!("a script says: {}", clean_text(&line, 400)),
            }
        }
    }

    /// Says `ready` once the conversation is up, or `failed` when it does not come up.
    fn note_once_open(
        &self,
        opened: Option<Launched>,
        ready: String,
        failed: String,
        said_in: Option<String>,
    ) {
        let me = self.me.clone();
        tokio::spawn(async move {
            let up = match opened {
                Some(mut opened) => opened
                    .wait_for(Option::is_some)
                    .await
                    .is_ok_and(|r| *r == Some(true)),
                None => false,
            };
            let Some(me) = me.upgrade() else { return };
            let state = me.lock();
            let text = clean_text(if up { &ready } else { &failed }, 400);
            if !text.is_empty() {
                me.note_in(&state, text, said_in);
            }
        });
    }

    /// Gives a conversation a name of the player's own; an empty one gives it back the agent's.
    fn rename(&self, state: &mut State, id: &str, title: &str) {
        let title = clean_text(title, MAX_TITLE).replace(['\r', '\n'], " ");
        let title = title.trim();
        if title.is_empty() {
            state.titles.shift_remove(id);
        } else {
            state.titles.insert(id.to_owned(), title.to_owned());
        }
        while state.titles.len() > MAX_TITLES {
            state.titles.shift_remove_index(0);
        }
        let written = std::fs::create_dir_all(&self.setup.workspace).and_then(|()| {
            let text = serde_json::to_vec(&state.titles)?;
            write_atomic(&self.setup.workspace.join(TITLES_FILE), &text)
        });
        if let Err(error) = written {
            tracing::warn!(%error, "the titles could not be written");
        }
        self.send_sessions(state);
    }
}
