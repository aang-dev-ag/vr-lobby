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
/// What was said to a task that has not taken it by then goes to the agents that lead.
pub const HAND_OVER_AFTER: Duration = Duration::from_secs(60);
pub(super) const HAND_OVER_CHECK: Duration = Duration::from_secs(5);

/// Whether `agent` is one of the sessions that lead.
pub(super) fn leads(state: &State, agent: &str) -> bool {
    state.leads.iter().any(|lead| lead == agent)
}

/// Whether `agent` is a task of the agents that lead: there are such agents, and it is none of
/// them. The agent the bridge hosts is never one: while any session leads, it leads too.
pub(super) fn led(state: &State, agent: &str) -> bool {
    !state.leads.is_empty() && !leads(state, agent) && state.agents.contains_key(agent)
}

/// What goes to the hosted agent once the lock is released, each with whose puppet it was said
/// to.
pub(super) type ForHosted = Vec<(Queued, AgentRef)>;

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
    /// `lobby_lead`: `agent` is one of those the player talks to, or no longer is.
    pub fn lead(&self, agent: &str, on: bool) -> Result<Value, PageError> {
        let out = {
            let mut state = self.lock();
            let ended = || PageError::new("not_found", "this agent session has ended");
            let session = state.agents.get_mut(agent).ok_or_else(ended)?;
            session.shown = true;
            let name = session.name.clone();
            state.leads.retain(|lead| lead != agent);
            if on {
                state.leads.push(agent.to_owned());
            }
            // With whom it leads: the others that said so, and the agent the bridge hosts.
            let hosted = state.hosted.as_ref().filter(|_| !state.leads.is_empty());
            let all: Vec<AgentRef> = hosted
                .map(|h| &h.id)
                .into_iter()
                .chain(&state.leads)
                .filter_map(|id| Self::agent_ref(&state, id))
                .collect();
            json!({ "id": agent, "name": name, "lead": on, "leads": all })
        };
        self.announce(false);
        Ok(out)
    }

    /// Whether `agent` may use `lobby_say` now. Where other agents lead, only as an answer.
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

    /// What the player said, on its way into the queue. Said to a task's puppet, it lets that
    /// task answer; said to one that is finished, it goes to the agents that lead at once, and
    /// nothing comes back.
    pub(super) fn addressed(
        &self,
        state: &mut State,
        queued: Queued,
        hosted: bool,
        out: &mut ForHosted,
    ) -> Option<Queued> {
        let Some(to) = queued.to.clone().filter(|to| led(state, to)) else {
            return Some(queued);
        };
        let Some(agent) = state.agents.get_mut(&to).filter(|_| queued.rules.is_none()) else {
            return Some(queued);
        };
        let finished = |t: &AgentTask| t.status == TaskStatus::Finished;
        if agent.task.as_ref().is_some_and(finished) {
            agent.may_speak = None;
            let name = agent.name.clone();
            let task = AgentRef { id: to, name };
            return self.hand_over(state, queued, task, hosted, out);
        }
        agent.may_speak = Some(Instant::now() + REPLY_FOR);
        Some(queued)
    }

    /// Passes what was said to the puppet of `from` on to the agents that lead: to the hosted
    /// one (`hosted`: there is one; into `out`), else to whichever of them asks first, as what
    /// is said to nobody goes. Gives it back where nobody else leads, or it was not the
    /// player's.
    pub(super) fn hand_over(
        &self,
        state: &mut State,
        mut queued: Queued,
        from: AgentRef,
        hosted: bool,
        out: &mut ForHosted,
    ) -> Option<Queued> {
        let another = hosted || state.leads.iter().any(|lead| *lead != from.id);
        if state.leads.is_empty() || !another || queued.rules.is_some() || queued.for_task.is_some()
        {
            return Some(queued);
        }
        if hosted {
            out.push((queued, from));
            return None;
        }
        queued.to = None;
        queued.for_task = Some(from);
        if let Pushed::Dropped(lost) = state.requests.push(queued, None)
            && let Some(line) = lost.line
        {
            self.amend(state, &line, |m| m.undelivered = true);
        }
        None
    }

    /// Gives the hosted agent what was handed over to it. Never with the lock held.
    pub(super) fn pass_to_hosted(&self, handed: ForHosted) {
        let control = self.control();
        for (queued, from) in handed {
            match &control {
                Some(control) => control.hand_over(queued.request, from, queued.line),
                None => {
                    if let Some(line) = queued.line {
                        self.amend_line(&line, |m| m.undelivered = true);
                    }
                }
            }
        }
    }

    /// What was said to a task that has not taken it in [`HAND_OVER_AFTER`] goes to the agents
    /// that lead, so that it is not lost with a task that does not listen. So does what was
    /// said to one of them that never asks what the player says, where another one takes it.
    pub fn hand_over_late(&self) {
        let hosted = self.control().is_some();
        let mut out = ForHosted::new();
        {
            let mut state = self.lock();
            if state.leads.is_empty() {
                return;
            }
            let now = Instant::now();
            let asks = |id: &String| state.agents.get(id).is_some_and(|a| a.asked);
            let taken = hosted || state.leads.iter().any(asks);
            let due: Vec<String> = state
                .agents
                .keys()
                .filter(|id| led(&state, id) || (taken && leads(&state, id) && !asks(id)))
                .cloned()
                .collect();
            let late = state.requests.take_where(|queued: &Queued, to| {
                queued.rules.is_none()
                    && queued.for_task.is_none()
                    && due.iter().any(|t| t == to)
                    && now.saturating_duration_since(queued.at) >= HAND_OVER_AFTER
            });
            for queued in late {
                let id = queued.to.clone().unwrap_or_default();
                let Some(agent) = state.agents.get_mut(&id) else {
                    continue;
                };
                agent.may_speak = None;
                let name = agent.name.clone();
                let from = AgentRef { id, name };
                if let Some(back) = self.hand_over(&mut state, queued, from, hosted, &mut out) {
                    let to = back.to.clone();
                    state.requests.put_back(back, to);
                }
            }
        }
        self.pass_to_hosted(out);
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
    use vr_lobby_bridge_proto::HOSTED_AGENT_ID as HOSTED;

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

    /// A hub with two agents that lead, of which only the first asks what the player says, and
    /// a task.
    fn two_leads() -> (Hub, String, String, String) {
        let (hub, asking, task) = led_hub();
        let silent = hub.admit(Reach::Http, None);
        hub.rename(&silent, "Orchestrator");
        let said = hub.lead(&silent, true).unwrap();
        assert_eq!(said["lead"], true);
        assert_eq!(
            said["leads"],
            json!([{ "id": asking, "name": "Guppi" }, { "id": silent, "name": "Orchestrator" }])
        );
        (hub, asking, silent, task)
    }

    #[tokio::test]
    async fn several_agents_lead_and_one_leaving_keeps_the_others() {
        let (hub, asking, silent, task) = two_leads();
        assert!(hub.may_say(&asking).is_ok() && hub.may_say(&silent).is_ok());
        assert_eq!(hub.may_say(&task).unwrap_err().code, "not_allowed");
        // Said twice, it leads once.
        assert_eq!(hub.lead(&silent, true).unwrap()["leads"][1]["id"], silent);

        // One gives it up: it is a task of the other now.
        let said = hub.lead(&asking, false).unwrap();
        assert_eq!(said["lead"], false);
        assert_eq!(
            said["leads"],
            json!([{ "id": silent, "name": "Orchestrator" }])
        );
        assert!(hub.may_say(&asking).is_err() && hub.may_say(&task).is_err());
        assert!(hub.may_say(&silent).is_ok());
        hub.lead(&asking, true).unwrap();

        // One ends: the other still leads.
        hub.dismiss(&silent);
        assert!(hub.may_say(&asking).is_ok());
        assert!(hub.may_say(&task).is_err());
        hub.dismiss(&asking);
        assert!(
            hub.may_say(&task).is_ok(),
            "nobody leads: nothing is held back"
        );
    }

    #[tokio::test]
    async fn what_is_said_to_nobody_goes_to_the_lead_that_asks() {
        let (hub, asking, silent, task) = two_leads();
        hub.player_request(said("a new task please", None));
        assert_eq!(next(&hub, &task).await, None, "never to a task");
        let got = next(&hub, &asking).await.unwrap();
        assert_eq!(got["text"], "a new task please");
        assert!(got.get("for_task").is_none());
        assert_eq!(hub.chat_history()[0].taken_by.as_ref().unwrap().id, asking);

        // The one that never asks is not waited for: the one that waits has it at once.
        let hub = Arc::new(hub);
        let waiting = tokio::spawn({
            let (hub, asking) = (hub.clone(), asking.clone());
            async move {
                hub.next_request(&asking, Duration::from_secs(60), CancellationToken::new())
                    .await
            }
        });
        while !hub.list_agents().iter().any(|a| a.listening) {
            tokio::task::yield_now().await;
        }
        hub.player_request(said("another", None));
        assert_eq!(waiting.await.unwrap().unwrap()["text"], "another");
        assert!(!hub.has_requests());

        // And should it ask after all, it is given what is there, as one that leads.
        hub.player_request(said("a third", None));
        assert_eq!(next(&hub, &silent).await.unwrap()["text"], "a third");
    }

    #[tokio::test(start_paused = true)]
    async fn what_is_said_to_a_lead_that_never_asks_goes_to_one_that_does() {
        let (hub, asking, silent, task) = two_leads();
        assert_eq!(next(&hub, &asking).await, None, "it asks");
        hub.player_request(said("how far are you", Some(&silent)));
        hub.player_request(said("and you", Some(&asking)));
        tokio::time::advance(HAND_OVER_AFTER - Duration::from_secs(1)).await;
        hub.hand_over_late();
        assert_eq!(next(&hub, &task).await, None);
        // Its own, which stays its own however late: it asks.
        let own = next(&hub, &asking).await.unwrap();
        assert_eq!(own["text"], "and you");
        assert!(own.get("for_task").is_none());
        assert_eq!(next(&hub, &asking).await, None, "not before the minute");
        hub.player_request(said("still yours", Some(&asking)));

        tokio::time::advance(HAND_OVER_AFTER).await;
        hub.hand_over_late();
        hub.hand_over_late();
        assert_eq!(next(&hub, &task).await, None);
        // Its own first: what is handed over waits behind what was there.
        let own = next(&hub, &asking).await.unwrap();
        assert_eq!(own["text"], "still yours");
        assert!(own.get("for_task").is_none());
        let got = next(&hub, &asking).await.unwrap();
        assert_eq!(got["text"], "how far are you");
        assert_eq!(got["spoken"], true);
        assert_eq!(
            got["for_task"],
            json!({ "id": silent, "name": "Orchestrator" })
        );
        let line = &hub.chat_history()[0];
        assert!(!line.undelivered);
        assert_eq!(line.agent.as_ref().unwrap().id, silent);
        assert_eq!(line.taken_by.as_ref().unwrap().id, asking);
        assert!(hub.may_say(&silent).is_ok(), "it leads, and may answer");

        // What a task does not take goes the same way.
        hub.player_request(said("are you stuck", Some(&task)));
        tokio::time::advance(HAND_OVER_AFTER).await;
        hub.hand_over_late();
        let got = next(&hub, &asking).await.unwrap();
        assert_eq!(got["for_task"]["name"], "Voice picker");

        // What was said to a lead that ends untaken goes to the one that is left.
        hub.player_request(said("before you go", Some(&silent)));
        hub.dismiss(&silent);
        let got = next(&hub, &asking).await.unwrap();
        assert_eq!(got["text"], "before you go");
        assert_eq!(got["for_task"]["id"], silent);
    }

    #[tokio::test(start_paused = true)]
    async fn what_is_said_to_a_lead_stays_its_own_where_no_other_takes_it() {
        // Alone, as it was: it is kept for the one that leads, however long that takes.
        let (hub, lead, _task) = led_hub();
        hub.player_request(said("for you", Some(&lead)));
        tokio::time::advance(HAND_OVER_AFTER * 2).await;
        hub.hand_over_late();
        let got = next(&hub, &lead).await.unwrap();
        assert!(got.get("for_task").is_none());

        // Two that lead and neither has asked yet: nobody to hand it to.
        let (hub, first, second, _task) = two_leads();
        hub.player_request(said("for the second", Some(&second)));
        tokio::time::advance(HAND_OVER_AFTER * 2).await;
        hub.hand_over_late();
        assert_eq!(next(&hub, &first).await, None);
        let got = next(&hub, &second).await.unwrap();
        assert_eq!(got["text"], "for the second");
        assert!(got.get("for_task").is_none());
    }

    /// The agent the bridge hosts, as far as the hub sees it: what it is handed.
    #[derive(Default)]
    struct FakeHosted {
        asked: std::sync::Mutex<Vec<String>>,
    }

    impl super::super::HostedControl for FakeHosted {
        fn ask(&self, request: PageRequest, _wake: Option<super::super::Wake>) {
            self.asked.lock().unwrap().push(request.text);
        }
        fn ask_friend(&self, _request: PageRequest, _name: String, _persona_id: &str) {}
        fn name_in(&self, _convo: &str) -> Option<String> {
            None
        }
        fn frame(&self, _message: vr_lobby_bridge_proto::v2_page::PageMessage) {}
        fn hand_over(
            &self,
            request: PageRequest,
            from: AgentRef,
            line: Option<super::super::Line>,
        ) {
            let known = if line.is_some() { "a line" } else { "no line" };
            let text = format!("{} (to {}, {known})", request.text, from.name);
            self.asked.lock().unwrap().push(text);
        }
        fn greet(&self) {}
        fn page_gone(&self) {}
        fn spoke(&self, _convo: &str) {}
    }

    #[tokio::test(start_paused = true)]
    async fn the_hosted_agent_leads_with_the_sessions_that_do() {
        let hosted = Arc::new(FakeHosted::default());
        let asked = || std::mem::take(&mut *hosted.asked.lock().unwrap());
        let control: Arc<dyn super::super::HostedControl> = hosted.clone();
        let with_hosted = |hub: &Hub| hub.set_control(Some(Arc::downgrade(&control)));

        // Nobody leads: what is said to a session stays that session's, however late.
        let hub = Hub::default();
        with_hosted(&hub);
        let free = hub.admit(Reach::Http, None);
        hub.appear(&free);
        hub.player_request(said("for nobody", None));
        hub.player_request(said("kept", Some(&free)));
        tokio::time::advance(HAND_OVER_AFTER).await;
        hub.hand_over_late();
        assert_eq!(asked(), ["for nobody"]);
        assert_eq!(next(&hub, &free).await.unwrap()["text"], "kept");

        // A session leads and never asks: the hosted agent takes what it and its tasks do not.
        let (hub, silent, task) = led_hub();
        with_hosted(&hub);
        assert!(hub.may_say(HOSTED).is_ok() && hub.may_say(&silent).is_ok());
        assert!(hub.may_say(&task).is_err());
        hub.player_request(said("for nobody", None));
        hub.player_request(said("to the lead", Some(&silent)));
        hub.player_request(said("to the task", Some(&task)));
        tokio::time::advance(HAND_OVER_AFTER - Duration::from_secs(1)).await;
        hub.hand_over_late();
        assert_eq!(asked(), ["for nobody"]);
        tokio::time::advance(Duration::from_secs(1)).await;
        hub.hand_over_late();
        hub.hand_over_late();
        assert_eq!(
            asked(),
            [
                "to the lead (to Guppi, a line)",
                "to the task (to Voice picker, a line)"
            ]
        );
        assert!(!hub.has_requests());
        assert!(hub.chat_history().iter().all(|m| !m.undelivered));

        // A finished task, and one that ends: at once.
        let done = change(Some(TaskStatus::Finished), None, None);
        hub.task(&task, None, done).unwrap();
        hub.player_request(said("what came of it", Some(&task)));
        assert_eq!(asked(), ["what came of it (to Voice picker, a line)"]);
        hub.player_request(said("bye", Some(&silent)));
        hub.dismiss(&silent);
        assert!(asked().is_empty(), "the last one that led: the rule is off");
        assert!(hub.chat_history().last().unwrap().undelivered);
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
