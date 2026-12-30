//! Which sessions the player is shown, and what one says of the task it is there for
//! (`lobby_task`).
//!
//! A program that has the lobby among its MCP servers connects whether it means to or not, so a
//! session counts as an agent of the room only once it has named itself or used a tool. Nothing
//! here speaks: a task's notes are lines of its conversation, read in its window.

use serde_json::{Value, json};
use vr_lobby_agent_ui::{utf16_len, utf16_prefix};
use vr_lobby_bridge_proto::v2_page::{AgentRef, AgentTask, ChatFrom, TaskStatus};

use super::{Duration, Hub, Instant, NewLine, Pushed, Queued, State};
use crate::page_link::PageError;

/// A session whose stream from the bridge has closed has ended, however it went. This long is
/// left for a client that only lost the connection to open it again.
pub const AGENT_LEFT: Duration = Duration::from_secs(20);
/// As long as a line of the conversation gets on the page.
pub const MAX_NOTE_CHARS: usize = 4000;
pub const MAX_THREAD_CHARS: usize = 80;

/// How long a task may answer after its player spoke to it.
pub const REPLY_FOR: Duration = Duration::from_secs(5 * 60);
/// What was said to a task that has not taken it by then goes to the agent that leads.
pub const HAND_OVER_AFTER: Duration = Duration::from_secs(60);
pub(super) const HAND_OVER_CHECK: Duration = Duration::from_secs(5);

/// Whether `agent` is a task of the agent that leads: there is such an agent, and it is another.
pub(super) fn led(state: &State, agent: &str) -> bool {
    let lead = state.lead.as_deref();
    lead.is_some_and(|lead| lead != agent && state.agents.contains_key(lead))
        && state.agents.contains_key(agent)
}

/// To the agent that leads, marked with the task it was said to.
fn redirected(state: &State, mut queued: Queued, task: AgentRef) -> Queued {
    queued.to.clone_from(&state.lead);
    queued.for_task = Some(task);
    queued
}

/// What the player said, on its way into the queue. Said to a task's puppet, it lets that task
/// answer; said to one that is finished, it goes to the agent that leads at once.
pub(super) fn addressed(state: &mut State, queued: Queued) -> Queued {
    let Some(to) = queued.to.clone().filter(|to| led(state, to)) else {
        return queued;
    };
    let Some(agent) = state.agents.get_mut(&to).filter(|_| queued.rules.is_none()) else {
        return queued;
    };
    if agent
        .task
        .as_ref()
        .is_some_and(|t| t.status == TaskStatus::Finished)
    {
        agent.may_speak = None;
        let task = AgentRef {
            id: to,
            name: agent.name.clone(),
        };
        return redirected(state, queued, task);
    }
    agent.may_speak = Some(Instant::now() + REPLY_FOR);
    queued
}

/// `agent` took what its player said to it: the time it may answer in starts anew.
pub(super) fn heard(state: &mut State, agent: &str, queued: &Queued) {
    if queued.to.as_deref() == Some(agent)
        && queued.rules.is_none()
        && queued.for_task.is_none()
        && led(state, agent)
        && let Some(agent) = state.agents.get_mut(agent)
    {
        agent.may_speak = Some(Instant::now() + REPLY_FOR);
    }
}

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
    /// `lobby_lead`: `agent` is the one the player talks to, or no longer is.
    pub fn lead(&self, agent: &str, on: bool) -> Result<Value, PageError> {
        let out = {
            let mut state = self.lock();
            let ended = || PageError::new("not_found", "this agent session has ended");
            let session = state.agents.get_mut(agent).ok_or_else(ended)?;
            session.shown = true;
            let name = session.name.clone();
            if on {
                state.lead = Some(agent.to_owned());
            } else if state.lead.as_deref() == Some(agent) {
                state.lead = None;
            }
            let lead = state.lead.as_deref() == Some(agent);
            json!({ "id": agent, "name": name, "lead": lead })
        };
        self.announce(false);
        Ok(out)
    }

    /// Whether `agent` may use `lobby_say` now. Where another agent leads, only as an answer.
    pub(super) fn may_say(&self, agent: &str) -> Result<(), PageError> {
        let state = self.lock();
        if !led(&state, agent) {
            return Ok(());
        }
        let until = state.agents.get(agent).and_then(|a| a.may_speak);
        if until.is_some_and(|until| Instant::now() < until) {
            return Ok(());
        }
        Err(PageError::new(
            "not_allowed",
            "Nothing was shown or said. Another agent talks to the player here, and you speak only when spoken to: after the player faces your puppet and speaks to it, take what they said with lobby_next_request and answer with lobby_say within 5 minutes. What you have to tell otherwise goes into a note of lobby_task, or to the agent that started you.",
        ))
    }

    /// Whether the player said something to the task `agent` that it has not taken yet.
    pub fn spoken_to(&self, agent: &str) -> bool {
        let state = self.lock();
        led(&state, agent) && state.requests.has_for(agent)
    }

    /// Passes what was said to the task `task` on to the agent that leads. Gives it back where
    /// none does, or it was not the player's.
    pub(super) fn hand_over(
        &self,
        state: &mut State,
        queued: Queued,
        task: AgentRef,
    ) -> Option<Queued> {
        let leads = state
            .lead
            .as_ref()
            .is_some_and(|lead| *lead != task.id && state.agents.contains_key(lead));
        if !leads || queued.rules.is_some() || queued.for_task.is_some() {
            return Some(queued);
        }
        let queued = redirected(state, queued, task);
        let to = queued.to.clone();
        if let Pushed::Dropped(lost) = state.requests.push(queued, to)
            && let Some(line) = lost.line
        {
            self.amend(state, &line, |m| m.undelivered = true);
        }
        None
    }

    /// What was said to a task that has not taken it in [`HAND_OVER_AFTER`] goes to the agent
    /// that leads, so that it is not lost with a task that does not listen.
    pub fn hand_over_late(&self) {
        let mut state = self.lock();
        if state.lead.is_none() {
            return;
        }
        let now = Instant::now();
        let tasks: Vec<String> = state
            .agents
            .keys()
            .filter(|id| led(&state, id))
            .cloned()
            .collect();
        let late = state.requests.take_where(|queued: &Queued, to| {
            queued.rules.is_none()
                && queued.for_task.is_none()
                && tasks.iter().any(|t| t == to)
                && now.saturating_duration_since(queued.at) >= HAND_OVER_AFTER
        });
        for queued in late {
            let id = queued.to.clone().unwrap_or_default();
            let Some(agent) = state.agents.get_mut(&id) else {
                continue;
            };
            agent.may_speak = None;
            let name = agent.name.clone();
            let task = AgentRef { id, name };
            if let Some(back) = self.hand_over(&mut state, queued, task) {
                let to = back.to.clone();
                state.requests.put_back(back, to);
            }
        }
    }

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

    use vr_lobby_bridge_proto::v2_page::{PageRequest, PageWake, RequestSource};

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

    fn said(text: &str, to: Option<&str>) -> PageRequest {
        PageRequest {
            text: text.into(),
            peer_id: 0,
            at_ms: 5,
            picture: None,
            more_pictures: Vec::new(),
            pointing_at: None,
            head: None,
            to: to.map(Into::into),
            source: Some(RequestSource::Voice),
        }
    }

    /// A hub with an agent that leads and a task it started.
    fn led_hub() -> (Hub, String, String) {
        let hub = Hub::default();
        let lead = hub.admit(Reach::Http, None);
        hub.rename(&lead, "Guppi");
        assert_eq!(hub.lead(&lead, true).unwrap()["lead"], true);
        let task = hub.admit(Reach::Http, None);
        hub.rename(&task, "Voice picker");
        hub.appear(&task);
        (hub, lead, task)
    }

    async fn next(hub: &Hub, agent: &str) -> Option<Value> {
        hub.next_request(agent, Duration::ZERO, CancellationToken::new())
            .await
    }

    #[tokio::test(start_paused = true)]
    async fn a_task_speaks_only_when_spoken_to() {
        let (hub, lead, task) = led_hub();
        assert!(hub.may_say(&lead).is_ok(), "the one that leads always may");
        assert_eq!(hub.may_say(&task).unwrap_err().code, "not_allowed");
        // Refused before anything is shown: there is no page here to show it on.
        let refused = Arc::new(hub).say(&task, "Done.", None).await.unwrap_err();
        assert_eq!(refused.code, "not_allowed");

        let (hub, _lead, task) = led_hub();
        hub.player_request(said("how is it going", Some(&task)));
        assert!(hub.spoken_to(&task));
        assert!(hub.may_say(&task).is_ok(), "spoken to: it may answer");
        tokio::time::advance(REPLY_FOR).await;
        assert!(hub.may_say(&task).is_err(), "and not for ever");

        // Taking what was said starts the time anew.
        assert_eq!(next(&hub, &task).await.unwrap()["text"], "how is it going");
        tokio::time::advance(REPLY_FOR).await;
        hub.player_request(said("and now", Some(&task)));
        tokio::time::advance(Duration::from_secs(50)).await;
        let got = next(&hub, &task).await.unwrap();
        assert_eq!(got["text"], "and now");
        assert!(got.get("for_task").is_none());
        assert!(!hub.spoken_to(&task));
        tokio::time::advance(REPLY_FOR - Duration::from_secs(1)).await;
        assert!(hub.may_say(&task).is_ok());
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(hub.may_say(&task).is_err());
    }

    #[tokio::test]
    async fn without_an_agent_that_leads_all_is_as_it_was() {
        let hub = Hub::default();
        let one = hub.admit(Reach::Http, None);
        let two = hub.admit(Reach::Http, None);
        hub.appear(&one);
        hub.appear(&two);
        assert!(hub.may_say(&one).is_ok() && hub.may_say(&two).is_ok());
        hub.player_request(said("for anyone", None));
        hub.player_request(said("for two", Some(&two)));
        assert!(!hub.spoken_to(&two), "no notice: it listens as agents do");
        assert_eq!(next(&hub, &two).await.unwrap()["text"], "for anyone");
        assert_eq!(next(&hub, &two).await.unwrap()["text"], "for two");
        // Nothing is ever handed over, however late.
        hub.player_request(said("kept for one", Some(&one)));
        hub.hand_over_late();
        assert_eq!(next(&hub, &two).await, None);
        assert_eq!(next(&hub, &one).await.unwrap()["text"], "kept for one");

        // An agent that led and gave it up, or ended, leaves the others free again.
        let (hub, lead, task) = led_hub();
        assert_eq!(hub.lead(&lead, false).unwrap()["lead"], false);
        assert!(hub.may_say(&task).is_ok());
        hub.lead(&lead, true).unwrap();
        assert!(hub.may_say(&task).is_err());
        hub.dismiss(&lead);
        assert!(hub.may_say(&task).is_ok());
    }

    #[tokio::test]
    async fn what_is_said_to_nobody_goes_to_the_one_that_leads_alone() {
        let (hub, lead, task) = led_hub();
        hub.player_request(said("a new task please", None));
        assert_eq!(
            next(&hub, &task).await,
            None,
            "not to a task, though it asks first"
        );
        assert_eq!(
            next(&hub, &lead).await.unwrap()["text"],
            "a new task please"
        );

        // Nor to a task that was waiting before it was said.
        let hub = Arc::new(hub);
        let waiting = tokio::spawn({
            let (hub, task) = (hub.clone(), task.clone());
            async move {
                hub.next_request(&task, Duration::from_millis(200), CancellationToken::new())
                    .await
            }
        });
        while !hub
            .list_agents()
            .iter()
            .any(|a| a.id == task && a.listening)
        {
            tokio::task::yield_now().await;
        }
        hub.player_request(said("another", None));
        assert_eq!(waiting.await.unwrap(), None);
        assert_eq!(next(&hub, &lead).await.unwrap()["text"], "another");
    }

    #[tokio::test(start_paused = true)]
    async fn what_a_task_does_not_take_goes_to_the_one_that_leads() {
        let (hub, lead, task) = led_hub();
        hub.player_request(said("are you stuck", Some(&task)));
        tokio::time::advance(HAND_OVER_AFTER - Duration::from_secs(1)).await;
        hub.hand_over_late();
        assert!(hub.spoken_to(&task), "it still has the time to take it");
        assert_eq!(next(&hub, &lead).await, None);

        tokio::time::advance(Duration::from_secs(1)).await;
        hub.hand_over_late();
        hub.hand_over_late();
        assert!(!hub.spoken_to(&task));
        assert!(hub.may_say(&task).is_err(), "the answer is the other's now");
        assert_eq!(next(&hub, &task).await, None);
        let got = next(&hub, &lead).await.unwrap();
        assert_eq!(got["text"], "are you stuck");
        assert_eq!(got["spoken"], true);
        assert_eq!(
            got["for_task"],
            json!({ "id": task, "name": "Voice picker" })
        );
        assert_eq!(next(&hub, &lead).await, None, "once");
        let line = &hub.chat_history()[0];
        assert!(!line.undelivered);
        assert_eq!(line.agent.as_ref().unwrap().id, task, "said to the task");
        assert_eq!(
            line.taken_by.as_ref().unwrap().id,
            lead,
            "taken by the other"
        );

        // What a rule set woke the task with is not the player's, and stays the task's.
        let wake = PageWake {
            rules: "chess".into(),
            text: "your move".into(),
            peer_id: 0,
            at_ms: 5,
            to: Some(task.clone()),
            convo: None,
        };
        hub.wake(wake);
        assert!(hub.may_say(&task).is_err());
        tokio::time::advance(HAND_OVER_AFTER).await;
        hub.hand_over_late();
        assert_eq!(next(&hub, &lead).await, None);
        assert_eq!(next(&hub, &task).await.unwrap()["rules"], "chess");
    }

    #[tokio::test]
    async fn a_task_that_is_finished_or_has_ended_hands_over_at_once() {
        let (hub, lead, task) = led_hub();
        let done = change(Some(TaskStatus::Finished), None, None);
        hub.task(&task, None, done).unwrap();
        hub.player_request(said("what came of it", Some(&task)));
        assert!(!hub.spoken_to(&task));
        assert!(hub.may_say(&task).is_err());
        let got = next(&hub, &lead).await.unwrap();
        assert_eq!(got["for_task"]["name"], "Voice picker");

        // Still working, and then its session ends with what was said to it untaken.
        let (hub, lead, task) = led_hub();
        hub.player_request(said("hello", Some(&task)));
        hub.dismiss(&task);
        let got = next(&hub, &lead).await.unwrap();
        assert_eq!(got["text"], "hello");
        assert_eq!(
            got["for_task"],
            json!({ "id": task, "name": "Voice picker" })
        );
        assert!(!hub.chat_history()[0].undelivered);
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
