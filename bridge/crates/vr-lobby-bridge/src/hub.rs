//! What all connections share: the conversation, the agents, the two queues and the page.
//!
//! One lock guards it all and is never held across an `await`; what waits, waits on a channel.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, RwLock, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use indexmap::IndexMap;
use serde_json::{Value, json};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use vr_lobby_agent_ui::{utf16_len, utf16_prefix};
use vr_lobby_bridge_proto::v2_page::{
    AgentInfo, AgentRef, AgentTask, BridgeMessage, ChatFrom, ChatMessage, MAX_MORE_PICTURES,
    PageMessage, PageRequest, PageWake, Picture, RequestSource,
};
use vr_lobby_bridge_proto::{HOSTED_AGENT_ID, MAX_CHAT_MESSAGES, MAX_REQUEST_CHARS, MAX_SAY_CHARS};

use crate::behaviors::Behaviors;
use crate::page_link::{OP_TIMEOUT, PageError, PageLink};
use crate::persona::Personas;
use crate::queues::{Drained, EventRing, MAX_EVENTS, MAX_QUEUED_REQUESTS, Pushed, RequestQueue};
use crate::settings;
use crate::ui::Panels;
use crate::voice::{self, Voices};

mod tasks;
pub use tasks::{AGENT_LEFT, HAND_OVER_AFTER, REPLY_FOR, TaskChange};

/// An agent that was killed never says goodbye: it stops counting after this long without a sign
/// of life.
pub const AGENT_QUIET: Duration = Duration::from_secs(5 * 60);
/// Shorter than that, an agent with no call open is marked as silent: it may be thinking, or gone.
pub const AGENT_SILENT: Duration = Duration::from_secs(60);

/// Whoever uses `/v2/world`: one agent, as its callers cannot be told apart.
pub const API_AGENT_ID: &str = "api";
const API_AGENT_NAME: &str = "Script";

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// The agent the bridge hosts, as the rest of the bridge reaches it. None of these waits for it.
pub trait HostedControl: Send + Sync {
    /// What the player typed or said to it, a command for the lobby itself, or what a rule set
    /// woke it with.
    fn ask(&self, request: PageRequest, wake: Option<Wake>);
    /// The other player's words to the persona `persona_id`, as `name` said them.
    fn ask_friend(&self, request: PageRequest, name: String, persona_id: &str);
    /// What the open conversation `convo` is heard as.
    fn name_in(&self, convo: &str) -> Option<String>;
    /// A frame of the page that is about the hosted agent.
    fn frame(&self, message: PageMessage);
    /// A page has connected.
    fn greet(&self);
    /// What the player said to the puppet of `from`, an agent that did not take it, while this
    /// one leads. `line`: where the conversation has it already.
    fn hand_over(&self, request: PageRequest, from: AgentRef, line: Option<Line>);
    /// A page has gone, perhaps for another one.
    fn page_gone(&self);
    /// It used `lobby_say` in the conversation `convo`: its answer needs no notice of its own.
    fn spoke(&self, convo: &str);
}

/// Why a request is not the player's: a rule set woke the agent with it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Wake {
    pub rules: String,
    /// The `key` of the hosted agent's open conversation it is for; else the one in front.
    pub convo: Option<String>,
}

/// The chat line of a request that no agent has taken yet.
#[derive(Debug, Clone, PartialEq)]
pub struct Line {
    bucket: String,
    id: u64,
}

struct Queued {
    request: PageRequest,
    /// The rule set that woke the agent with it.
    rules: Option<String>,
    to: Option<String>,
    line: Option<Line>,
    /// When the player said it.
    at: Instant,
    /// The agent whose puppet it was said to, when it went to the agents that lead instead.
    for_task: Option<AgentRef>,
}

/// How an agent reaches the bridge, which decides how long it is listed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reach {
    /// An MCP session over HTTP.
    Http,
    /// MCP over the bridge's own stdio: there until it closes.
    Stdio,
}

struct Agent {
    name: String,
    client: Option<String>,
    reach: Reach,
    /// The `Mcp-Session-Id`, once a request has carried it.
    session: Option<String>,
    admitted: Instant,
    /// It has named itself or used a tool. Until then it is a connection, and nobody to the
    /// player: a program that has the lobby among its servers connects without meaning to.
    shown: bool,
    /// What `lobby_task` said of it.
    task: Option<AgentTask>,
    /// Its player spoke to it: until then it may answer, also where another agent leads.
    may_speak: Option<Instant>,
    /// It has asked what the player says (`lobby_next_request`).
    asked: bool,
}

/// What one MCP session has open, and when it was last heard from.
#[derive(Debug, Clone, Copy)]
pub struct Activity {
    pub open: u32,
    pub seen: Instant,
    /// Of `open`, the streams it listens on for what the bridge has to say (`GET`).
    pub streams: u32,
    /// It has had such a stream: once that is closed, the program behind it has ended.
    pub had_stream: bool,
}

struct State {
    chats: BTreeMap<String, Vec<ChatMessage>>,
    /// The hosted agent's provider, or `""`: each has a conversation of its own.
    bucket: String,
    /// The hosted agent's conversation in front, by its `key`. A line that is of no conversation
    /// is kept with it, so that it does not follow the player into the next one.
    front: Option<String>,
    chat_serial: u64,
    agents: IndexMap<String, Agent>,
    agent_serial: u64,
    requests: RequestQueue<Queued>,
    events: EventRing<Value>,
    activity: HashMap<String, Activity>,
    announced: String,
    api_seen: Option<Instant>,
    /// The agent the bridge hosts, when it does.
    hosted: Option<AgentInfo>,
    /// The sessions that said they are the ones the player talks to (`lobby_lead`). While
    /// there is one, the other sessions are their tasks: they speak only when spoken to.
    leads: Vec<String>,
}

pub struct Hub {
    pub page: PageLink,
    pub behaviors: Behaviors,
    /// The tools and the rest of what the owner's files say, as last read.
    pub ext: crate::ext::Extensions,
    /// The questions to the owner about scripts the gate holds back.
    pub script_asks: crate::ext::ask::Asks,
    /// Fetches the shared pack.
    pub pack: crate::ext::pack::fetch::Fetcher,
    pub panels: Panels,
    pub voices: Voices,
    pub personas: Personas,
    pub pictures: crate::pictures::PictureStore,
    pub settings: settings::Keeper,
    link_roots: RwLock<Vec<PathBuf>>,
    state: Mutex<State>,
    /// Never called while `state` is locked.
    control: Mutex<Option<Weak<dyn HostedControl>>>,
}

/// A line to add to the conversation.
#[derive(Default)]
pub(crate) struct NewLine {
    pub text: String,
    pub agent: Option<AgentRef>,
    pub spoken: bool,
    pub panel: bool,
    pub host: Option<String>,
    pub taken_by: Option<AgentRef>,
    pub past: bool,
    pub picture: bool,
    pub undelivered: bool,
    pub convo: Option<String>,
    pub rules: Option<String>,
}

impl Default for Hub {
    fn default() -> Self {
        Self {
            control: Mutex::new(None),
            page: PageLink::default(),
            behaviors: Behaviors::default(),
            ext: crate::ext::Extensions::default(),
            script_asks: crate::ext::ask::Asks::default(),
            pack: crate::ext::pack::fetch::Fetcher::default(),
            panels: Panels::default(),
            voices: Voices::default(),
            personas: Personas::default(),
            pictures: crate::pictures::PictureStore::default(),
            settings: settings::Keeper::default(),
            link_roots: RwLock::new(Vec::new()),
            state: Mutex::new(State {
                chats: BTreeMap::new(),
                bucket: String::new(),
                front: None,
                chat_serial: 0,
                agents: IndexMap::new(),
                agent_serial: 0,
                requests: RequestQueue::new(MAX_QUEUED_REQUESTS),
                events: EventRing::new(MAX_EVENTS),
                activity: HashMap::new(),
                announced: "[]".into(),
                api_seen: None,
                hosted: None,
                leads: Vec::new(),
            }),
        }
    }
}

/// `request` as the bridge passes it on: the text cut to size, and only the parts that are sound.
/// `None` when there is no text.
fn sanitize_request(mut request: PageRequest) -> Option<PageRequest> {
    let text = utf16_prefix(request.text.trim(), MAX_REQUEST_CHARS).to_owned();
    if text.is_empty() {
        return None;
    }
    request.text = text;
    if request.at_ms == 0 {
        request.at_ms = now_ms();
    }
    request.pointing_at = request.pointing_at.map(|p| utf16_prefix(&p, 64).to_owned());
    request.to = request
        .to
        .filter(|t| !t.is_empty())
        .map(|t| utf16_prefix(&t, 64).to_owned());
    let mut pictures = request.picture.take().into_iter();
    let more = std::mem::take(&mut request.more_pictures);
    let mut pictures = pictures
        .by_ref()
        .chain(more)
        .filter(is_picture)
        .take(1 + MAX_MORE_PICTURES);
    request.picture = pictures.next();
    request.more_pictures = pictures.collect();
    Some(request)
}

/// A JPEG in base64, of a size the page's captures never come near.
fn is_picture(picture: &Picture) -> bool {
    const MAX_CHARS: usize = 2 * 1024 * 1024;
    let data = picture.data_b64.as_bytes();
    picture.mime == "image/jpeg"
        && !data.is_empty()
        && data.len() <= MAX_CHARS
        && data
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
}

/// A rule set's name, as the page's rules have them.
fn is_rules_name(name: &str) -> bool {
    name.len() <= 48
        && name.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// What `lobby_next_request` hands the agent.
fn for_agent(queued: &Queued) -> Value {
    let request = &queued.request;
    let mut out =
        json!({ "text": request.text, "peer_id": request.peer_id, "at_ms": request.at_ms });
    if let Some(pointing_at) = &request.pointing_at {
        out["pointing_at"] = json!(pointing_at);
    }
    if let Some(head) = &request.head {
        out["head"] = json!(head);
    }
    if request.source == Some(RequestSource::Voice) {
        out["spoken"] = json!(true);
    }
    if let Some(rules) = &queued.rules {
        out["rules"] = json!(rules);
    }
    if let Some(task) = &queued.for_task {
        out["for_task"] = json!(task);
    }
    // `lobby_next_request` takes them out and hands them over as images.
    if let Some(picture) = &request.picture {
        out["picture"] = json!(picture);
    }
    if !request.more_pictures.is_empty() {
        out["more_pictures"] = json!(request.more_pictures);
    }
    out
}

impl Hub {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn agent_ref(state: &State, id: &str) -> Option<AgentRef> {
        let name = if id == API_AGENT_ID {
            API_AGENT_NAME.to_owned()
        } else if let Some(hosted) = state.hosted.as_ref().filter(|h| h.id == id) {
            hosted.name.clone()
        } else {
            state.agents.get(id)?.name.clone()
        };
        Some(AgentRef {
            id: id.to_owned(),
            name,
        })
    }

    pub fn reference(&self, id: &str) -> Option<AgentRef> {
        Self::agent_ref(&self.lock(), id)
    }

    // --- The conversation ---

    fn record(&self, state: &mut State, from: ChatFrom, line: NewLine) -> Line {
        state.chat_serial += 1;
        let message = ChatMessage {
            id: state.chat_serial,
            at_ms: now_ms(),
            from,
            text: line.text,
            agent: line.agent,
            spoken: line.spoken,
            panel: line.panel,
            host: line.host,
            taken_by: line.taken_by,
            past: line.past,
            picture: line.picture,
            convo: line.convo.or_else(|| state.front.clone()),
            undelivered: line.undelivered,
            rules: line.rules,
        };
        let bucket = state.bucket.clone();
        let chat = state.chats.entry(bucket.clone()).or_default();
        chat.push(message.clone());
        if chat.len() > MAX_CHAT_MESSAGES {
            chat.remove(0);
        }
        self.page.notify(&BridgeMessage::ConvoMessage { message });
        Line {
            bucket,
            id: state.chat_serial,
        }
    }

    fn amend(&self, state: &mut State, line: &Line, change: impl FnOnce(&mut ChatMessage)) {
        let Some(message) = state
            .chats
            .get_mut(&line.bucket)
            .and_then(|chat| chat.iter_mut().find(|m| m.id == line.id))
        else {
            return;
        };
        change(message);
        if line.bucket == state.bucket {
            let message = message.clone();
            self.page.notify(&BridgeMessage::ConvoMessage { message });
        }
    }

    pub(crate) fn add_line(&self, from: ChatFrom, line: NewLine) -> Line {
        self.record(&mut self.lock(), from, line)
    }

    pub(crate) fn amend_line(&self, line: &Line, change: impl FnOnce(&mut ChatMessage)) {
        self.amend(&mut self.lock(), line, change);
    }

    /// Goes over to the conversation kept under `bucket`, one for each provider, and shows it.
    pub(crate) fn switch_bucket(&self, bucket: &str) {
        let mut state = self.lock();
        bucket.clone_into(&mut state.bucket);
        let messages = state.chats.get(bucket).cloned().unwrap_or_default();
        self.page.notify(&BridgeMessage::ChatHistory { messages });
    }

    /// Which of the hosted agent's conversations is in front; `""` when there is none.
    pub(crate) fn set_front(&self, key: &str) {
        self.lock().front = Some(key.to_owned()).filter(|k| !k.is_empty());
    }

    pub fn chat_history(&self) -> Vec<ChatMessage> {
        let state = self.lock();
        state.chats.get(&state.bucket).cloned().unwrap_or_default()
    }

    // --- The hosted agent ---

    pub fn set_control(&self, control: Option<Weak<dyn HostedControl>>) {
        *self.control.lock().unwrap_or_else(|e| e.into_inner()) = control;
    }

    pub(crate) fn control(&self) -> Option<Arc<dyn HostedControl>> {
        let control = self.control.lock().unwrap_or_else(|e| e.into_inner());
        control.as_ref().and_then(Weak::upgrade)
    }

    /// A word of the lobby itself to the player: a caption and a line of the conversation. As an
    /// answer to what was said in the conversation `convo` the line stays there, also when
    /// another one has come to the front since. `None`: the one in front when it is shown.
    pub(crate) fn note_in(self: &Arc<Self>, text: String, convo: Option<String>) {
        let hub = self.clone();
        let text = utf16_prefix(&text, MAX_SAY_CHARS).to_owned();
        let agent = AgentRef {
            id: "lobby".into(),
            name: "Lobby".into(),
        };
        tokio::spawn(async move {
            let args = json!({ "text": text, "agent": agent });
            match hub.page.request("room_caption", args, OP_TIMEOUT).await {
                Ok(_) => {
                    let line = NewLine {
                        text,
                        agent: Some(agent),
                        convo,
                        ..NewLine::default()
                    };
                    hub.add_line(ChatFrom::Agent, line);
                }
                Err(error) => tracing::info!(%error, "the lobby's answer could not be shown"),
            }
        });
    }

    // --- Player requests ---

    /// A rule set asks an agent to take a turn: like a request, and marked as not the player's.
    pub fn wake(&self, wake: PageWake) {
        if !is_rules_name(&wake.rules) {
            return;
        }
        // Only the key of an open conversation is taken for one.
        let convo = wake.convo.filter(|c| {
            c.strip_prefix('c').is_some_and(|n| {
                !n.is_empty() && n.len() <= 9 && n.bytes().all(|b| b.is_ascii_digit())
            })
        });
        let request = PageRequest {
            text: wake.text,
            peer_id: wake.peer_id,
            at_ms: wake.at_ms,
            pointing_at: None,
            head: None,
            to: wake.to,
            source: None,
            picture: None,
            more_pictures: Vec::new(),
        };
        let rules = wake.rules;
        self.deliver(request, Some(Wake { rules, convo }));
    }

    /// What the player typed or said: into the conversation, and on to the agent it is for.
    pub fn player_request(&self, request: PageRequest) {
        self.deliver(request, None);
    }

    fn deliver(&self, request: PageRequest, wake: Option<Wake>) {
        let Some(request) = sanitize_request(request) else {
            return;
        };
        let control = self.control();
        if let Some(control) = &control {
            // A command spoken to the lobby is for the lobby, whichever agent was chosen.
            let command = request.source == Some(RequestSource::Voice)
                && self.ext.current().commands.read(&request.text).is_some();
            if command || request.to.as_deref().is_none_or(|to| to == HOSTED_AGENT_ID) {
                return control.ask(request, wake);
            }
        }
        let rules = wake.map(|w| w.rules);
        let mut state = self.lock();
        let to = request.to.clone();
        let target = to.as_deref().map(|to| Self::agent_ref(&state, to));
        // Better lost in plain sight than done by an agent the player did not choose.
        let undelivered = matches!(target, Some(None));
        let line = self.record(
            &mut state,
            ChatFrom::Player,
            NewLine {
                text: request.text.clone(),
                agent: target.map(|t| {
                    t.unwrap_or_else(|| AgentRef {
                        id: to.clone().unwrap_or_default(),
                        name: "an agent that has left".into(),
                    })
                }),
                spoken: request.source == Some(RequestSource::Voice),
                undelivered,
                picture: request.picture.is_some(),
                rules: rules.clone(),
                ..NewLine::default()
            },
        );
        if undelivered {
            return;
        }
        let queued = Queued {
            request,
            rules,
            to: to.clone(),
            line: Some(line.clone()),
            at: Instant::now(),
            for_task: None,
        };
        // Said to a task's puppet: that task may answer, or the agents that lead get it.
        let mut for_hosted = tasks::ForHosted::new();
        let hosted = control.is_some();
        if let Some(queued) = self.addressed(&mut state, queued, hosted, &mut for_hosted) {
            let to = queued.to.clone();
            // Who gets it is recorded by the caller that takes it, in `next_request`.
            if let Pushed::Dropped(lost) = state.requests.push(queued, to) {
                tracing::info!("no agent is taking requests: dropped the oldest one");
                if let Some(line) = lost.line {
                    self.amend(&mut state, &line, |m| m.undelivered = true);
                }
            }
        }
        drop(state);
        self.pass_to_hosted(for_hosted);
    }

    fn taken(&self, agent: &str, queued: &Queued) {
        let mut state = self.lock();
        tasks::heard(&mut state, agent, queued);
        if let (Some(line), Some(by)) = (&queued.line, Self::agent_ref(&state, agent)) {
            self.amend(&mut state, line, |m| m.taken_by = Some(by));
        }
    }

    /// The next request for `agent`, or `None` after `timeout` or once `gone` is cancelled. A
    /// caller that has left must be reported through `gone`, or the request is handed to nobody.
    pub async fn next_request(
        &self,
        agent: &str,
        timeout: Duration,
        gone: CancellationToken,
    ) -> Option<Value> {
        if gone.is_cancelled() {
            return None;
        }
        let (waiter, mut receiver) = {
            let mut state = self.lock();
            if let Some(asking) = state.agents.get_mut(agent) {
                asking.asked = true;
            }
            let own_only = tasks::led(&state, agent);
            if let Some(queued) = state.requests.take_for(Some(agent), own_only) {
                drop(state);
                self.taken(agent, &queued);
                return Some(for_agent(&queued));
            }
            state.requests.wait_for(Some(agent.to_owned()), own_only)
        };
        // Also when this future is dropped: the request must not be lost with it.
        let mut guard = Waiting {
            hub: self,
            waiter,
            receiver: Some(&mut receiver),
        };
        self.announce(false);
        let delivered = tokio::select! {
            biased;
            () = gone.cancelled() => None,
            queued = guard.receiver.as_mut().expect("still waiting") => queued.ok(),
            () = tokio::time::sleep(timeout) => None,
        };
        if delivered.is_some() {
            guard.receiver = None;
        }
        let out = delivered.map(|queued| {
            self.taken(agent, &queued);
            for_agent(&queued)
        });
        drop(guard);
        out
    }

    pub fn has_requests(&self) -> bool {
        !self.lock().requests.is_empty()
    }

    // --- World notices ---

    pub fn world_notice(&self, change: Value) {
        self.lock().events.push(change);
    }

    pub fn has_events(&self) -> bool {
        !self.lock().events.is_empty()
    }

    pub fn drain_events(&self, max: usize) -> Drained<Value> {
        self.lock().events.drain(max)
    }

    // --- Speaking ---

    pub fn set_link_roots(&self, roots: Vec<PathBuf>) {
        *self.link_roots.write().unwrap_or_else(|e| e.into_inner()) = roots;
    }

    pub fn link_roots(&self) -> Vec<PathBuf> {
        self.link_roots
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// What an agent tells the player: shown by the page, then kept in the conversation, and
    /// said aloud where there is a voice.
    pub async fn say(
        self: &Arc<Self>,
        agent: &str,
        text: &str,
        convo: Option<String>,
    ) -> Result<Value, PageError> {
        let text = text.trim();
        if text.is_empty() || utf16_len(text) > MAX_SAY_CHARS {
            return Err(PageError::invalid(format!(
                "text must have 1 to {MAX_SAY_CHARS} characters"
            )));
        }
        if voice::contains_link(text) {
            return Err(PageError::invalid(
                "lobby_say must not include links or URLs; say it in plain words and put clickable links in your written reply or a window instead",
            ));
        }
        self.may_say(agent)?;
        let mut agent = self
            .reference(agent)
            .ok_or_else(|| PageError::new("not_found", "this agent session has ended"))?;
        // The hosted agent's conversations are not all heard under one name.
        if agent.id == HOSTED_AGENT_ID
            && let Some(name) = convo
                .as_deref()
                .and_then(|c| self.control().and_then(|control| control.name_in(c)))
        {
            agent.name = name;
        }
        let mut args = json!({ "text": text, "agent": agent });
        if let Some(convo) = &convo {
            args["convo"] = json!(convo);
        }
        let result = self.page.request("room_caption", args, OP_TIMEOUT).await?;
        self.add_line(
            ChatFrom::Agent,
            NewLine {
                text: text.to_owned(),
                agent: Some(agent.clone()),
                convo: convo.clone(),
                ..NewLine::default()
            },
        );
        voice::aloud(self, text, agent, convo);
        Ok(result)
    }

    // --- Agents ---

    /// Gives a new session an id and its default name. It is listed once it [`Hub::appear`]s.
    pub fn admit(&self, reach: Reach, client: Option<String>) -> String {
        let id = {
            let mut state = self.lock();
            state.agent_serial += 1;
            let n = state.agent_serial;
            let id = format!("a{n}");
            state.agents.insert(
                id.clone(),
                Agent {
                    name: format!("Agent {n}"),
                    client: client
                        .filter(|c| !c.is_empty())
                        .map(|c| utf16_prefix(&c, 40).to_owned()),
                    reach,
                    session: None,
                    admitted: Instant::now(),
                    shown: false,
                    task: None,
                    may_speak: None,
                    asked: false,
                },
            );
            id
        };
        self.announce(false);
        id
    }

    /// Ties an agent to the `Mcp-Session-Id` its requests carry.
    pub fn bind_session(&self, agent: &str, session: &str) {
        let mut state = self.lock();
        if let Some(agent) = state.agents.get_mut(agent) {
            agent.session = Some(session.to_owned());
        }
    }

    pub fn dismiss(&self, agent: &str) {
        let hosted = self.control().is_some();
        let mut for_hosted = tasks::ForHosted::new();
        {
            let mut state = self.lock();
            let Some(gone) = state.agents.shift_remove(agent) else {
                return;
            };
            if let Some(session) = gone.session {
                state.activity.remove(&session);
            }
            state.leads.retain(|lead| lead != agent);
            let name = AgentRef {
                id: agent.to_owned(),
                name: gone.name,
            };
            for queued in state.requests.forget(agent) {
                // What was said to an agent that has ended goes to the agents that lead.
                let from = name.clone();
                if let Some(queued) =
                    self.hand_over(&mut state, queued, from, hosted, &mut for_hosted)
                    && let Some(line) = queued.line
                {
                    self.amend(&mut state, &line, |m| m.undelivered = true);
                }
            }
        }
        self.pass_to_hosted(for_hosted);
        self.pictures
            .drop_owner(&crate::pictures::PictureOwner::Agent(agent.to_owned()));
        self.announce(false);
    }

    /// `lobby_set_name`.
    pub fn rename(&self, agent: &str, name: &str) {
        if let Some(agent) = self.lock().agents.get_mut(agent) {
            agent.name = name.to_owned();
        }
        self.announce(false);
    }

    /// An HTTP request of a session began (`+1`) or its response ended (`-1`).
    pub fn session_activity(&self, session: &str, opened: i8) {
        let mut state = self.lock();
        let activity = state
            .activity
            .entry(session.to_owned())
            .or_insert(Activity {
                open: 0,
                seen: Instant::now(),
                streams: 0,
                had_stream: false,
            });
        activity.open = activity.open.saturating_add_signed(opened.into());
        activity.seen = Instant::now();
    }

    pub fn session_seen(&self, session: &str) -> Option<Activity> {
        self.lock().activity.get(session).copied()
    }

    /// The MCP session is over: its agent leaves.
    pub fn session_closed(&self, session: &str) {
        let agent = {
            let mut state = self.lock();
            state.activity.remove(session);
            state
                .agents
                .iter()
                .find(|(_, a)| a.session.as_deref() == Some(session))
                .map(|(id, _)| id.clone())
        };
        if let Some(agent) = agent {
            self.dismiss(&agent);
        }
    }

    pub fn api_seen(&self) {
        self.lock().api_seen = Some(Instant::now());
        self.announce(false);
    }

    /// The agent the bridge hosts, as it is listed (first), or none.
    pub fn set_hosted(&self, hosted: Option<AgentInfo>) {
        self.lock().hosted = hosted;
        self.announce(false);
    }

    /// The agents the player can talk to now, in the order they came.
    pub fn list_agents(&self) -> Vec<AgentInfo> {
        Self::agents_of(&self.lock())
    }

    fn agents_of(state: &State) -> Vec<AgentInfo> {
        let now = Instant::now();
        let mut list: Vec<AgentInfo> = state.hosted.iter().cloned().collect();
        let mut push = |id: &str, name: &str, agent: Option<&Agent>, silent: bool| {
            let listening = state.requests.is_waiting(id);
            list.push(AgentInfo {
                id: id.to_owned(),
                name: name.to_owned(),
                client: agent.and_then(|a| a.client.clone()),
                listening,
                silent: silent && !listening,
                task: agent.and_then(|a| a.task.clone()),
            });
        };
        for (id, agent) in state.agents.iter().filter(|(_, a)| a.shown) {
            let activity = agent.session.as_ref().and_then(|s| state.activity.get(s));
            let (open, seen) = match activity {
                Some(activity) => (activity.open, activity.seen),
                None => (0, agent.admitted),
            };
            let idle = now.saturating_duration_since(seen);
            let left = activity.is_some_and(|a| a.had_stream && a.open == 0) && idle >= AGENT_LEFT;
            let here = agent.reach == Reach::Stdio || open > 0 || idle < AGENT_QUIET;
            if here && !left {
                let silent = agent.reach == Reach::Http && open == 0 && idle >= AGENT_SILENT;
                push(id, &agent.name, Some(agent), silent);
            }
        }
        if let Some(seen) = state.api_seen {
            let idle = now.saturating_duration_since(seen);
            if idle < AGENT_QUIET {
                push(API_AGENT_ID, API_AGENT_NAME, None, idle >= AGENT_SILENT);
            }
        }
        list
    }

    /// Tells the page who is there, if that changed or `always`.
    pub fn announce(&self, always: bool) {
        let mut state = self.lock();
        let agents = Self::agents_of(&state);
        let text = serde_json::to_string(&agents).unwrap_or_default();
        if text == state.announced && !always {
            return;
        }
        state.announced = text;
        self.page.notify(&BridgeMessage::Agents {
            count: agents.len(),
            agents,
        });
    }
}

/// Keeps a place in the request queue; on the way out, a request that was handed over but not
/// received goes back.
struct Waiting<'a> {
    hub: &'a Hub,
    waiter: u64,
    receiver: Option<&'a mut tokio::sync::oneshot::Receiver<Queued>>,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        let mut state = self.hub.lock();
        state.requests.cancel(self.waiter);
        if let Some(receiver) = self.receiver.take()
            && let Ok(queued) = receiver.try_recv()
        {
            let to = queued.to.clone();
            state.requests.put_back(queued, to);
        }
        drop(state);
        self.hub.announce(false);
    }
}

/// Keeps the list of agents honest about who has gone quiet.
pub async fn recount(hub: Arc<Hub>, stop: CancellationToken) {
    let mut every = tokio::time::interval(Duration::from_secs(30));
    loop {
        tokio::select! {
            () = stop.cancelled() => return,
            _ = every.tick() => hub.announce(false),
            () = tokio::time::sleep(tasks::HAND_OVER_CHECK) => hub.hand_over_late(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(text: &str, to: Option<&str>) -> PageRequest {
        PageRequest {
            text: text.into(),
            peer_id: 0,
            at_ms: 5,
            picture: None,
            more_pictures: Vec::new(),
            pointing_at: None,
            head: None,
            to: to.map(Into::into),
            source: None,
        }
    }

    #[tokio::test]
    async fn a_request_waits_for_its_agent_and_says_who_took_it() {
        let hub = Hub::default();
        let a1 = hub.admit(Reach::Http, Some("claude-code".into()));
        let a2 = hub.admit(Reach::Http, None);
        hub.appear(&a1);
        hub.appear(&a2);
        hub.player_request(request("  for two ", Some(&a2)));
        hub.player_request(request("for a ghost", Some("a9")));
        let none = hub
            .next_request(&a1, Duration::ZERO, CancellationToken::new())
            .await;
        assert_eq!(none, None);
        let got = hub
            .next_request(&a2, Duration::ZERO, CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(got, json!({ "text": "for two", "peer_id": 0, "at_ms": 5 }));
        let chat = hub.chat_history();
        assert_eq!(chat[0].taken_by.as_ref().unwrap().id, a2);
        assert!(chat[1].undelivered);
        assert_eq!(
            chat[1].agent.as_ref().unwrap().name,
            "an agent that has left"
        );

        hub.player_request(request("lost with its agent", Some(&a1)));
        hub.dismiss(&a1);
        assert!(hub.chat_history()[2].undelivered);
        assert_eq!(hub.list_agents().len(), 1);
    }

    #[test]
    fn a_line_of_no_conversation_stays_with_the_one_in_front() {
        let hub = Hub::default();
        let line = |text: &str, convo: Option<&str>| NewLine {
            text: text.into(),
            convo: convo.map(Into::into),
            ..NewLine::default()
        };
        hub.add_line(ChatFrom::Agent, line("before any", None));
        hub.set_front("c1");
        hub.add_line(ChatFrom::Agent, line("a check", None));
        hub.add_line(ChatFrom::Agent, line("of another", Some("c3")));
        hub.set_front("c2");
        hub.add_line(ChatFrom::Agent, line("in the new one", None));
        hub.set_front("");
        hub.add_line(ChatFrom::Agent, line("after", None));
        let convos: Vec<Option<String>> = hub.chat_history().into_iter().map(|m| m.convo).collect();
        assert_eq!(
            convos,
            [
                None,
                Some("c1".into()),
                Some("c3".into()),
                Some("c2".into()),
                None
            ]
        );
    }

    #[test]
    fn a_line_stays_with_the_conversation_it_was_said_in_when_another_comes_to_the_front() {
        let hub = Hub::default();
        let line = |text: &str, convo: Option<&str>| NewLine {
            text: text.into(),
            convo: convo.map(Into::into),
            ..NewLine::default()
        };
        hub.set_front("c1");
        // "New conversation.": the front moves first, then the command and the lobby's answer
        // to it are recorded, as lines of the one they were said in.
        hub.set_front("c2");
        hub.add_line(ChatFrom::Player, line("New conversation.", Some("c1")));
        hub.add_line(ChatFrom::Agent, line("It has started.", Some("c1")));
        let convos: Vec<Option<String>> = hub.chat_history().into_iter().map(|m| m.convo).collect();
        assert_eq!(convos, [Some("c1".into()), Some("c1".into())]);
    }

    #[tokio::test]
    async fn a_call_that_is_dropped_loses_nothing() {
        let hub = Arc::new(Hub::default());
        let agent = hub.admit(Reach::Http, None);
        hub.appear(&agent);
        let gone = CancellationToken::new();
        let waiting = tokio::spawn({
            let (hub, agent, gone) = (hub.clone(), agent.clone(), gone.clone());
            async move {
                hub.next_request(&agent, Duration::from_secs(60), gone)
                    .await
            }
        });
        while !hub.list_agents()[0].listening {
            tokio::task::yield_now().await;
        }
        gone.cancel();
        hub.player_request(request("after it left", None));
        assert_eq!(waiting.await.unwrap(), None);
        let got = hub
            .next_request(&agent, Duration::ZERO, CancellationToken::new())
            .await;
        assert_eq!(got.unwrap()["text"], "after it left");

        // Aborted outright, after a request was already handed to it.
        let waiting = tokio::spawn({
            let (hub, agent) = (hub.clone(), agent.clone());
            async move {
                hub.next_request(&agent, Duration::from_secs(60), CancellationToken::new())
                    .await
            }
        });
        while !hub.list_agents()[0].listening {
            tokio::task::yield_now().await;
        }
        hub.player_request(request("in the channel", None));
        waiting.abort();
        let _ = waiting.await;
        let got = hub
            .next_request(&agent, Duration::ZERO, CancellationToken::new())
            .await;
        assert_eq!(got.unwrap()["text"], "in the channel");
    }

    #[tokio::test(start_paused = true)]
    async fn quiet_agents_are_marked_then_dropped_from_the_list() {
        let hub = Hub::default();
        let agent = hub.admit(Reach::Http, None);
        hub.appear(&agent);
        hub.bind_session(&agent, "s1");
        hub.session_activity("s1", 1);
        tokio::time::advance(AGENT_QUIET).await;
        assert!(!hub.list_agents()[0].silent, "a call is open");
        hub.session_activity("s1", -1);
        tokio::time::advance(AGENT_SILENT).await;
        assert!(hub.list_agents()[0].silent);
        tokio::time::advance(AGENT_QUIET).await;
        assert!(hub.list_agents().is_empty());
    }

    #[tokio::test]
    async fn say_refuses_links_and_urls() {
        let hub = Arc::new(Hub::default());
        let agent = hub.admit(Reach::Http, None);
        for text in [
            "Check https://example.org/docs",
            "See http://example.org",
            "Open file:///tmp/file.rs",
            "Visit www.example.org/page",
            "Read [the guide](https://example.org)",
            "See [hub.rs](/abs/hub.rs)",
        ] {
            let err = hub.say(&agent, text, None).await.unwrap_err();
            assert_eq!(err.code, "invalid", "{text}");
            assert!(err.message.contains("links"), "{text}: {}", err.message);
        }
    }
}
