//! Which sessions the player is shown, and what one says of the task it is there for
//! (`lobby_task`).
//!
//! A program that has the lobby among its MCP servers connects whether it means to or not, so a
//! session counts as an agent of the room only once it has named itself or used a tool. Nothing
//! here speaks: a task's notes are lines of its conversation, read in its window.

use serde_json::{Value, json};
use vr_lobby_agent_ui::{utf16_len, utf16_prefix};
use vr_lobby_bridge_proto::v2_page::{AgentRef, AgentTask, ChatFrom, TaskStatus};

use super::{Duration, Hub, NewLine, State};
use crate::page_link::PageError;

/// A session whose stream from the bridge has closed has ended, however it went. This long is
/// left for a client that only lost the connection to open it again.
pub const AGENT_LEFT: Duration = Duration::from_secs(20);
/// As long as a line of the conversation gets on the page.
pub const MAX_NOTE_CHARS: usize = 4000;
pub const MAX_THREAD_CHARS: usize = 80;

/// What a call of `lobby_task` changes.
#[derive(Debug, Default)]
pub struct TaskChange {
    pub status: Option<TaskStatus>,
    pub thread: Option<String>,
    pub note: Option<String>,
}

/// The session `of` means: its id, or the name only one of them has.
fn find(state: &State, of: &str) -> Result<String, PageError> {
    if state.agents.contains_key(of) {
        return Ok(of.to_owned());
    }
    let mut named = state.agents.iter().filter(|(_, a)| a.name == of);
    match (named.next(), named.next()) {
        (Some((id, _)), None) => Ok(id.clone()),
        (None, _) => Err(PageError::new(
            "not_found",
            format!(
                "no agent session has the id or the name \"{of}\": it names itself with lobby_set_name, and is gone when its session has ended"
            ),
        )),
        _ => Err(PageError::invalid(format!(
            "more than one agent session is called \"{of}\": give the id that lobby_set_name returned to it"
        ))),
    }
}

impl Hub {
    /// The session has named itself or used a tool: from now on it is an agent of the room.
    pub fn appear(&self, agent: &str) {
        let new = {
            let mut state = self.lock();
            state
                .agents
                .get_mut(agent)
                .is_some_and(|a| !std::mem::replace(&mut a.shown, true))
        };
        if new {
            self.announce(false);
        }
    }

    /// The stream a session listens on was opened (`+1`) or has closed (`-1`).
    pub fn session_stream(&self, session: &str, opened: i8) {
        let mut state = self.lock();
        if let Some(activity) = state.activity.get_mut(session) {
            activity.streams = activity.streams.saturating_add_signed(opened.into());
            activity.had_stream = true;
        }
    }

    /// `lobby_task`: `by` says how the task of `of` is, or of itself. A note becomes a line of
    /// that agent's conversation, and is neither shown over its head nor said aloud.
    pub fn task(&self, by: &str, of: Option<&str>, change: TaskChange) -> Result<Value, PageError> {
        let thread = change.thread.as_deref().map(str::trim);
        if thread.is_some_and(|t| {
            t.is_empty() || utf16_len(t) > MAX_THREAD_CHARS || t.chars().any(char::is_control)
        }) {
            return Err(PageError::invalid(format!(
                "thread has 1 to {MAX_THREAD_CHARS} characters and no control characters"
            )));
        }
        let note = change.note.as_deref().map(str::trim);
        if note.is_some_and(|n| n.is_empty() || utf16_len(n) > MAX_NOTE_CHARS) {
            return Err(PageError::invalid(format!(
                "note has 1 to {MAX_NOTE_CHARS} characters"
            )));
        }
        if change.status.is_none() && thread.is_none() && note.is_none() {
            return Err(PageError::invalid("give status, note or thread"));
        }
        let out = {
            let mut state = self.lock();
            let ended = || PageError::new("not_found", "this agent session has ended");
            let writer = state.agents.get(by).ok_or_else(ended)?.name.clone();
            let id = match of {
                Some(of) => find(&state, of)?,
                None => by.to_owned(),
            };
            let agent = state.agents.get_mut(&id).ok_or_else(ended)?;
            agent.shown = true;
            let before = agent.task.take();
            // Said once in its conversation, where a page from before `task` shows it too.
            let moved =
                thread.filter(|t| before.as_ref().and_then(|b| b.thread.as_deref()) != Some(*t));
            let task = AgentTask {
                status: change
                    .status
                    .or(before.as_ref().map(|t| t.status))
                    .unwrap_or(TaskStatus::Working),
                thread: thread.map(str::to_owned).or(before.and_then(|t| t.thread)),
            };
            agent.task = Some(task.clone());
            let name = agent.name.clone();
            let own = |text: String| NewLine {
                text: utf16_prefix(&text, MAX_NOTE_CHARS).to_owned(),
                agent: Some(AgentRef {
                    id: id.clone(),
                    name: name.clone(),
                }),
                ..NewLine::default()
            };
            if let Some(thread) = moved {
                self.record(
                    &mut state,
                    ChatFrom::Agent,
                    own(format!("Thread: {thread}")),
                );
            }
            if let Some(note) = note {
                // Written by another: said so, as the line stands under this agent's name.
                let text = if id == by {
                    note.to_owned()
                } else {
                    format!("{writer}: {note}")
                };
                self.record(&mut state, ChatFrom::Agent, own(text));
            }
            let mut out = json!({ "id": id, "name": name, "status": task.status });
            if let Some(thread) = task.thread {
                out["thread"] = json!(thread);
            }
            out
        };
        self.announce(false);
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use tokio_util::sync::CancellationToken;

    use super::super::{AGENT_QUIET, AGENT_SILENT, Reach};
    use super::*;

    fn change(status: Option<TaskStatus>, thread: Option<&str>, note: Option<&str>) -> TaskChange {
        TaskChange {
            status,
            thread: thread.map(Into::into),
            note: note.map(Into::into),
        }
    }

    #[tokio::test]
    async fn a_session_that_only_connected_is_nobody_to_the_player() {
        let hub = Hub::default();
        let idle = hub.admit(Reach::Http, Some("claude-code".into()));
        hub.bind_session(&idle, "s1");
        hub.session_activity("s1", 1);
        assert!(hub.list_agents().is_empty(), "connected, and no more");

        hub.rename(&idle, "Still nobody");
        assert!(hub.list_agents().is_empty(), "a name alone is not a call");
        hub.appear(&idle);
        let list = hub.list_agents();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "Still nobody");
        assert_eq!(list[0].task, None);

        // It can still be told what the player says, once it asks.
        let other = hub.admit(Reach::Stdio, None);
        assert_eq!(hub.list_agents().len(), 1, "stdio is held to the same");
        let none = hub
            .next_request(&other, Duration::ZERO, CancellationToken::new())
            .await;
        assert_eq!(none, None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_session_whose_stream_closed_leaves_soon() {
        let hub = Hub::default();
        let with_stream = hub.admit(Reach::Http, None);
        hub.appear(&with_stream);
        hub.bind_session(&with_stream, "s1");
        let without = hub.admit(Reach::Http, None);
        hub.appear(&without);
        hub.bind_session(&without, "s2");
        hub.session_activity("s2", 0);

        // The stream: a request that stays open.
        hub.session_activity("s1", 1);
        hub.session_stream("s1", 1);
        tokio::time::advance(AGENT_QUIET * 3).await;
        hub.session_activity("s2", 0);
        let list = hub.list_agents();
        assert_eq!(list.len(), 2);
        assert!(!list[0].silent, "its stream is open");

        // The program ended: the stream closes.
        hub.session_stream("s1", -1);
        hub.session_activity("s1", -1);
        tokio::time::advance(AGENT_LEFT - Duration::from_secs(1)).await;
        assert_eq!(hub.list_agents().len(), 2, "it may only have lost the line");
        tokio::time::advance(Duration::from_secs(1)).await;
        let list = hub.list_agents();
        assert_eq!(list.len(), 1, "gone, long before a quiet one would be");
        assert_eq!(list[0].id, without);

        // One that never had a stream is given the long time, as before.
        tokio::time::advance(AGENT_SILENT).await;
        assert!(hub.list_agents()[0].silent);

        // Back after all: a call of the first one, and it is there again.
        hub.session_activity("s1", 1);
        assert_eq!(hub.list_agents().len(), 2);
    }

    #[test]
    fn a_task_says_how_it_is_and_keeps_notes_without_speaking() {
        let hub = Arc::new(Hub::default());
        let orchestrator = hub.admit(Reach::Http, None);
        hub.rename(&orchestrator, "Guppi");
        hub.appear(&orchestrator);
        let child = hub.admit(Reach::Http, None);
        hub.rename(&child, "Voice picker");
        hub.appear(&child);

        // By itself: it is working, and where its thread is.
        let said = hub
            .task(&child, None, change(None, Some(" thread 12 "), None))
            .unwrap();
        assert_eq!(
            said,
            json!({ "id": child, "name": "Voice picker", "status": "working", "thread": "thread 12" })
        );
        hub.task(&child, None, change(None, None, Some("Reading the code.")))
            .unwrap();

        // By the one that started it, by name: the report, and that it is done.
        let done = change(Some(TaskStatus::Finished), None, Some("It is merged."));
        let said = hub.task(&orchestrator, Some("Voice picker"), done).unwrap();
        assert_eq!(said["status"], "finished");
        assert_eq!(said["thread"], "thread 12", "what was said before stays");

        let listed = hub.list_agents();
        assert_eq!(listed[0].task, None);
        let task = listed[1].task.as_ref().unwrap();
        assert_eq!(task.status, TaskStatus::Finished);
        assert_eq!(task.thread.as_deref(), Some("thread 12"));

        let chat = hub.chat_history();
        let lines: Vec<(&str, &str)> = chat
            .iter()
            .map(|m| (m.agent.as_ref().unwrap().id.as_str(), m.text.as_str()))
            .collect();
        assert_eq!(
            lines,
            [
                (child.as_str(), "Thread: thread 12"),
                (child.as_str(), "Reading the code."),
                (child.as_str(), "Guppi: It is merged.")
            ]
        );
        assert!(chat.iter().all(|m| m.from == ChatFrom::Agent && !m.spoken));
    }

    #[test]
    fn a_task_of_a_session_that_has_not_shown_itself_makes_it_appear() {
        let hub = Hub::default();
        let child = hub.admit(Reach::Http, None);
        hub.task(&child, None, change(Some(TaskStatus::Working), None, None))
            .unwrap();
        assert_eq!(hub.list_agents().len(), 1);
    }

    #[test]
    fn what_a_task_may_not_say() {
        let hub = Hub::default();
        let a = hub.admit(Reach::Http, None);
        let b = hub.admit(Reach::Http, None);
        hub.rename(&a, "Twin");
        hub.rename(&b, "Twin");
        let code = |of: Option<&str>, c: TaskChange| hub.task(&a, of, c).unwrap_err().code;
        assert_eq!(code(None, change(None, None, None)), "invalid");
        assert_eq!(code(None, change(None, Some(" "), None)), "invalid");
        assert_eq!(code(None, change(None, Some("a\nb"), None)), "invalid");
        let long = "x".repeat(MAX_THREAD_CHARS + 1);
        assert_eq!(code(None, change(None, Some(&long), None)), "invalid");
        let long = "x".repeat(MAX_NOTE_CHARS + 1);
        assert_eq!(code(None, change(None, None, Some(&long))), "invalid");
        let working = || change(Some(TaskStatus::Working), None, None);
        assert_eq!(code(Some("Nobody"), working()), "not_found");
        assert_eq!(code(Some("Twin"), working()), "invalid");
        // By id, the twins are told apart.
        assert_eq!(hub.task(&a, Some(&b), working()).unwrap()["id"], b);
        assert!(hub.list_agents().iter().all(|agent| agent.id == b));
        assert!(hub.chat_history().is_empty());
    }
}
