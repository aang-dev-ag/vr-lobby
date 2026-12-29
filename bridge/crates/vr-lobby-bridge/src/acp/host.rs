//! Hosts one coding agent over ACP: starts it, speaks with it, keeps it in a mode in which it
//! asks the player, and turns what it does into the `acp.agent` and `acp.reply` frames of the page.
//!
//! The bridge is the ACP client. It never draws anything the agent says it should; it reports.
//!
//! One lock guards the state and is never held across an `await`.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use tokio::sync::{oneshot, watch};
use tokio::time::Instant;
use tokio_util::task::AbortOnDropHandle;
use vr_lobby_agent_ui::utf16_len;
use vr_lobby_bridge_proto::MAX_AGENT_NAME_CHARS;
use vr_lobby_bridge_proto::v2_page::{
    AgentStatus, ChatFrom, ConfigKind, Confirm, ConfirmKind, HostError, HostedAgent, Permission,
    Picture,
};

use super::failure::{describe, error};
use super::modes::ModeClass;
use super::modes::{
    MAX_MODE_CHARS, ModeRules, Selector, SessionModes, asking_mode, classify_mode, current_mode,
    mode_ids, mode_label, mode_problem,
};
use super::naming::name_of_agent;
use super::options::SessionOptions;
use super::permissions::{Ask, Decision, OwnTools, Policy, decide};
use super::rpc::{Connection, Incoming, Reply as RpcReply, RpcFailure};
use super::session_store::SessionMemory;
use super::traced::Traced;
use super::transport::{Control, Peer, Transport, TransportError};
use crate::text::{clean_line, clean_text, clip};
use crate::ui::Panel;

const PROTOCOL_VERSION: u64 = 1;
const MAX_ERROR_CHARS: usize = 400;
const MAX_REPLY_CHARS: usize = 8000;
const MAX_THOUGHT_CHARS: usize = 2000;
const MAX_ACTIVITY_CHARS: usize = 120;
pub const MAX_PROMPT_CHARS: usize = 128_000;
/// So many lines of an earlier session are kept when it is opened again.
pub const MAX_PAST_LINES: usize = 200;
/// JSON-RPC: ACP's "authentication required".
const REQUEST_CANCELLED: i32 = -32800;
/// An agent that leaves its mode more often than this within a minute is not kept.
const MAX_MODE_REVERTS: usize = 5;
const MODE_ATTEMPTS: usize = 6;

/// How long the bridge waits, for what.
#[derive(Debug, Clone, Copy)]
pub struct Timeouts {
    /// For starting, `initialize` and opening the session together: `npx` may download.
    pub start: Duration,
    /// A turn without a sign of life for this long is cancelled.
    pub idle: Duration,
    /// A question nobody answers is answered `cancelled`.
    pub permission: Duration,
    /// The same, while no page is connected.
    pub no_page: Duration,
    /// An agent that has not ended its turn this long after a cancel is shut down.
    pub cancel_grace: Duration,
    /// For `session/load`, before a fresh session is opened instead.
    pub load: Duration,
    /// For the agent to change its mode or an option.
    pub mode: Duration,
    pub list: Duration,
    /// Auto-approve goes off when no page was connected for this long.
    pub auto_approve_no_page: Duration,
    /// An unanswered confirmation goes away.
    pub confirm: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        let secs = Duration::from_secs;
        Self {
            start: secs(120),
            idle: secs(300),
            permission: secs(300),
            no_page: secs(30),
            cancel_grace: secs(10),
            load: secs(30),
            mode: secs(10),
            list: secs(10),
            auto_approve_no_page: secs(30),
            confirm: secs(60),
        }
    }
}

/// Numbers that hosts share, as a page must not meet the number of a turn or a question twice.
#[derive(Debug, Default)]
pub struct Counters {
    turn: AtomicU64,
    question: AtomicU64,
    confirm: AtomicU64,
}

fn next(counter: &AtomicU64) -> u64 {
    counter.fetch_add(1, Ordering::Relaxed) + 1
}

/// A piece of an answer; with `done`, the whole of it.
#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
    pub turn: u64,
    pub text: String,
    pub done: bool,
    pub thought: bool,
    /// With `done`: ACP's stop reason, or `error`.
    pub stop: Option<String>,
}

/// Something said in a session before it was opened again.
#[derive(Debug, Clone, PartialEq)]
pub struct PastLine {
    pub from: ChatFrom,
    pub text: String,
}

/// One of the agent's sessions; `changed_ms` is 0 when it did not say.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionInfo {
    pub id: String,
    pub title: String,
    pub changed_ms: i64,
}

#[derive(Debug, Clone, PartialEq)]
// One is moved through a channel now and then: its size costs nothing worth a box.
#[allow(clippy::large_enum_variant)]
pub enum HostEvent {
    /// At every change of what `status()` gives.
    Status(HostedAgent),
    Reply(Reply),
    Trace(Traced),
    /// The agent stops writing to use a tool: what it has written is a remark by itself.
    Paused,
    /// An earlier session is open again: what was said in it, oldest first.
    Past(Vec<PastLine>),
}

/// Opens the connection to the agent: starts it, or reaches it.
pub type Connect =
    Arc<dyn Fn() -> BoxFuture<'static, Result<Transport, TransportError>> + Send + Sync>;
/// The MCP servers of `session/new`, for an agent of these capabilities.
pub type McpServers = Box<dyn Fn(&Value, Option<&Peer>) -> Vec<Value> + Send + Sync>;
/// Takes what a host reports. It must not call back into the host.
pub type Sink = Box<dyn Fn(HostEvent) + Send + Sync>;

pub struct HostConfig {
    pub connect: Connect,
    /// The workspace, absolute: the session's working directory.
    pub cwd: PathBuf,
    /// Folders of the player's that the agent works in beside its workspace.
    pub project_dirs: Vec<PathBuf>,
    pub provider_id: Option<String>,
    /// What the player calls it. Without it, how the agent introduces itself.
    pub name: Option<String>,
    /// Without `name`: what it is called until it has introduced itself.
    pub known_as: String,
    pub default_model: Option<String>,
    pub default_effort: Option<String>,
    pub model_filter: Vec<String>,
    pub modes: ModeRules,
    /// Leave the agent in whatever mode it is, also one in which the player is not asked.
    pub allow_auto_mode: bool,
    pub own_tools: Option<OwnTools>,
    /// Put before the first prompt of a fresh session.
    pub first_prompt: Option<String>,
    /// Shown when the agent says it is not signed in.
    pub install_hint: Option<String>,
    /// Where the session is remembered, for an agent that can load one.
    pub session: Option<Arc<dyn SessionMemory>>,
    pub mcp_servers: McpServers,
    /// The panel whose changes a turn's Undo covers.
    pub panel: Option<Arc<Panel>>,
    pub timeouts: Timeouts,
    pub counters: Arc<Counters>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptRefusal {
    Busy,
    NotReady,
    Invalid,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoApproveAsked {
    /// The player is to confirm.
    Asked,
    AlreadyOn,
    NotRunning,
}

/// A timer that can be taken back, also one that is just going off.
#[derive(Default)]
struct Timer {
    generation: u64,
    handle: Option<AbortOnDropHandle<()>>,
}

impl Timer {
    fn arm(&mut self, after: Duration, then: impl FnOnce(u64) + Send + 'static) {
        self.generation += 1;
        let generation = self.generation;
        self.handle = Some(AbortOnDropHandle::new(tokio::spawn(async move {
            tokio::time::sleep(after).await;
            then(generation);
        })));
    }

    fn clear(&mut self) {
        self.generation += 1;
        self.handle = None;
    }

    fn armed(&self) -> bool {
        self.handle.is_some()
    }

    /// Whether the timer that goes off is still the one that counts.
    fn due(&mut self, generation: u64) -> bool {
        let due = self.generation == generation && self.handle.is_some();
        if due {
            self.handle = None;
        }
        due
    }
}

struct Turn {
    n: u64,
    /// The answer so far.
    text: String,
    /// The prompt is with the agent.
    sent: bool,
    cancelled: bool,
    timed_out: bool,
    /// Its `done` reply has been given.
    done: bool,
    /// A tool ran since the last piece of the answer.
    tool_since: bool,
    last_alive: Instant,
}

struct Question {
    permission: Permission,
    ask: Box<Ask>,
    answer: oneshot::Sender<Option<String>>,
    _timer: Option<AbortOnDropHandle<()>>,
}

struct State {
    name: String,
    status: AgentStatus,
    activity: Option<String>,
    /// The tool call `activity` is the title of.
    activity_tool: String,
    /// Why it stopped for good.
    failure: Option<HostError>,
    /// Why the last turn failed, until the next one starts.
    turn_error: Option<HostError>,
    published: Option<HostedAgent>,
    started: bool,
    closing: bool,
    connection: Option<Arc<Connection>>,
    control: Option<Arc<dyn Control>>,
    session_id: Option<String>,
    /// The agent has been told `first_prompt` in this session.
    greeted: bool,
    /// The agent can load a session, and this one is not written down yet.
    to_remember: bool,
    /// `session/load` is under way. What the agent sends meanwhile is the past.
    loading: bool,
    died_loading: bool,
    /// `session/new` or `session/load` is under way; its answer is looked at as a whole.
    opening: bool,
    can_list: bool,
    /// The agent can load a session.
    can_load: bool,
    /// The agent takes images in a prompt.
    takes_images: bool,
    turn: Option<Turn>,
    /// Asked in turn: the first is the one shown.
    questions: VecDeque<Question>,
    page_up: bool,
    no_page: Timer,
    grace: Timer,
    auto_approve: bool,
    approved: u64,
    approve_off: Timer,
    confirm: Option<String>,
    confirm_timer: Timer,
    modes: SessionModes,
    options: SessionOptions,
    reverts: Vec<Instant>,
    past: Vec<PastLine>,
    /// The last line is still being told: a tool call, or the other one speaking, ends it.
    past_open: bool,
    /// What is different about an agent that runs elsewhere; None for one that runs here.
    peer: Option<Arc<Peer>>,
    /// The configured modes, with those the agent's computer added.
    rules: Arc<ModeRules>,
}

impl State {
    /// The agent works in a folder of another computer.
    fn runs_elsewhere(&self) -> bool {
        self.peer.as_ref().is_some_and(|p| p.cwd.is_some())
    }

    /// The session's working directory.
    fn cwd(&self, config: &HostConfig) -> PathBuf {
        self.peer
            .as_ref()
            .and_then(|p| p.cwd.clone())
            .unwrap_or_else(|| config.cwd.clone())
    }
}

struct Inner {
    config: HostConfig,
    sink: Sink,
    state: Mutex<State>,
    /// The agent is being put into an asking mode.
    guarding: watch::Sender<bool>,
    closed: tokio::sync::OnceCell<()>,
}

/// Why starting failed, before it is put into words.
enum BootError {
    Host(HostError),
    Rpc(RpcFailure),
}

impl From<RpcFailure> for BootError {
    fn from(e: RpcFailure) -> Self {
        Self::Rpc(e)
    }
}

/// The first place where the agent keeps a mode that does not ask.
fn wrong_mode(allow_auto: bool, rules: &ModeRules, modes: &SessionModes) -> Option<Selector> {
    if allow_auto {
        return None;
    }
    modes
        .selectors()
        .find(|s| classify_mode(&current_mode(s), rules) != ModeClass::Asking)
        .cloned()
}

fn outcome(option: Option<&str>) -> Value {
    match option {
        Some(id) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
        None => json!({ "outcome": { "outcome": "cancelled" } }),
    }
}

/// The hosted agent. Cloning gives another handle to the same one.
#[derive(Clone)]
pub struct Host {
    inner: Arc<Inner>,
}

impl Host {
    pub fn new(config: HostConfig, sink: Sink) -> Self {
        let mut name = clean_line(
            config.name.as_deref().unwrap_or_default(),
            MAX_AGENT_NAME_CHARS,
        );
        if name.is_empty() {
            name = clean_line(&config.known_as, MAX_AGENT_NAME_CHARS);
        }
        if name.is_empty() {
            name = "Agent".into();
        }
        let state = State {
            name,
            status: AgentStatus::Stopped,
            activity: None,
            activity_tool: String::new(),
            failure: None,
            turn_error: None,
            published: None,
            started: false,
            closing: false,
            connection: None,
            control: None,
            session_id: None,
            greeted: false,
            to_remember: false,
            loading: false,
            died_loading: false,
            opening: false,
            can_list: false,
            can_load: false,
            takes_images: false,
            turn: None,
            questions: VecDeque::new(),
            page_up: false,
            no_page: Timer::default(),
            grace: Timer::default(),
            auto_approve: false,
            approved: 0,
            approve_off: Timer::default(),
            confirm: None,
            confirm_timer: Timer::default(),
            modes: SessionModes::default(),
            options: SessionOptions::default(),
            reverts: Vec::new(),
            past: Vec::new(),
            past_open: false,
            peer: None,
            rules: Arc::new(config.modes.clone()),
        };
        Self {
            inner: Arc::new(Inner {
                config,
                sink,
                state: Mutex::new(state),
                guarding: watch::Sender::new(false),
                closed: tokio::sync::OnceCell::new(),
            }),
        }
    }

    /// Starts the agent and opens a session. Resolves once it is idle.
    pub async fn start(&self) -> Result<(), HostError> {
        let inner = &self.inner;
        {
            let mut state = inner.lock();
            if state.started {
                return Err(error("internal", "This agent was started before."));
            }
            state.started = true;
            if state.closing {
                return Err(error("stopped", "The agent was stopped."));
            }
            state.status = AgentStatus::Starting;
            inner.publish(&mut state);
        }
        let booted = match tokio::time::timeout(inner.config.timeouts.start, inner.boot()).await {
            Ok(booted) => booted,
            Err(_) => {
                let name = inner.lock().name.clone();
                let seconds = inner.config.timeouts.start.as_secs();
                Err(BootError::Host(error(
                    "timeout",
                    &format!("{name} did not get ready within {seconds} seconds."),
                )))
            }
        };
        if let Err(why) = booted {
            let (control, failed) = {
                let state = inner.lock();
                if state.closing {
                    return Err(error("stopped", "The agent was stopped."));
                }
                (state.control.clone(), state.failure.is_some())
            };
            if !failed {
                let failure = match why {
                    BootError::Host(e) => e,
                    BootError::Rpc(e) => {
                        // A closed connection says nothing; the exit that caused it does, a
                        // moment later.
                        let mut gone = false;
                        if !matches!(e, RpcFailure::Agent { .. })
                            && let Some(control) = control
                        {
                            gone =
                                tokio::time::timeout(Duration::from_millis(300), control.closed())
                                    .await
                                    .is_ok();
                        }
                        if gone {
                            inner.exit_error()
                        } else {
                            describe(&e, inner.config.install_hint.as_deref())
                        }
                    }
                };
                inner.fail(failure);
            }
            let state = inner.lock();
            return Err(state
                .failure
                .clone()
                .unwrap_or_else(|| error("stopped", "The agent was stopped.")));
        }
        let mut state = inner.lock();
        if state.closing {
            return Err(error("stopped", "The agent was stopped."));
        }
        if let Some(failure) = &state.failure {
            return Err(failure.clone());
        }
        state.status = AgentStatus::Idle;
        tracing::info!("{} is ready", state.name);
        inner.publish(&mut state);
        Ok(())
    }

    /// Gives the agent something to do. Does not wait for it: the answer comes as events. One turn
    /// at a time, and nothing is queued.
    pub fn prompt(&self, text: &str) -> Result<u64, (PromptRefusal, String)> {
        self.prompt_with(text, None)
    }

    /// [`Self::prompt`], with a picture for an agent that takes them.
    pub fn prompt_with(
        &self,
        text: &str,
        picture: Option<Picture>,
    ) -> Result<u64, (PromptRefusal, String)> {
        let inner = &self.inner;
        if text.trim().is_empty() {
            return Err((PromptRefusal::Invalid, "There is nothing to ask.".into()));
        }
        if utf16_len(text) > MAX_PROMPT_CHARS {
            return Err((
                PromptRefusal::Invalid,
                format!("That is longer than {MAX_PROMPT_CHARS} characters."),
            ));
        }
        let mut state = inner.lock();
        if state.turn.is_some()
            || matches!(
                state.status,
                AgentStatus::Working | AgentStatus::WaitingPermission
            )
        {
            let message = format!("{} is busy. Stop it, or wait until it is done.", state.name);
            return Err((PromptRefusal::Busy, message));
        }
        if state.status != AgentStatus::Idle {
            let why = match &state.failure {
                Some(failure) => failure.message.clone(),
                None if state.status == AgentStatus::Starting => {
                    format!("{} is still starting.", state.name)
                }
                None => format!("{} is not running.", state.name),
            };
            return Err((PromptRefusal::NotReady, why));
        }
        let n = next(&inner.config.counters.turn);
        state.turn = Some(Turn {
            n,
            text: String::new(),
            sent: false,
            cancelled: false,
            timed_out: false,
            done: false,
            tool_since: false,
            last_alive: Instant::now(),
        });
        state.turn_error = None;
        state.status = AgentStatus::Working;
        inner.publish(&mut state);
        drop(state);
        tokio::spawn(inner.clone().run_turn(n, text.to_owned(), picture));
        tokio::spawn(inner.clone().watch_idle(n));
        Ok(n)
    }

    /// Stops the turn. Its end is reported like any other, with stop reason `cancelled`. Gives
    /// whether there was a turn to stop.
    pub fn cancel(&self) -> bool {
        let mut state = self.inner.lock();
        match &state.turn {
            Some(turn) if !turn.done => {
                let n = turn.n;
                self.inner.cancel_turn(&mut state, n);
                true
            }
            _ => false,
        }
    }

    /// The player's answer to the permission that is shown; without an option, cancelled. False
    /// when there is no such question (any more) or no such option: nothing is answered then.
    pub fn answer_permission(&self, id: &str, option_id: Option<&str>) -> bool {
        let mut state = self.inner.lock();
        let Some(question) = state.questions.iter().find(|q| q.permission.id == id) else {
            return false;
        };
        let agent_option = match option_id {
            None => None,
            Some(option) => match question.ask.agent_option(option) {
                Some(agent) => Some(agent.to_owned()),
                None => return false,
            },
        };
        self.inner.settle(&mut state, id, agent_option);
        true
    }

    /// Puts the question that is shown once more, under a new id: its answer could not be used,
    /// and a page lets the player answer an id only once.
    pub fn ask_again(&self, id: &str) -> bool {
        let mut state = self.inner.lock();
        match state.questions.front_mut() {
            Some(head) if head.permission.id == id => {
                head.permission.id = format!("p{}", next(&self.inner.config.counters.question));
                self.inner.publish(&mut state);
                true
            }
            _ => false,
        }
    }

    /// Whether there is a page to ask. Without one a question is held for a while and then
    /// answered `cancelled`. The host starts out without a page.
    pub fn page_connected(&self, connected: bool) {
        let inner = &self.inner;
        let mut state = inner.lock();
        state.page_up = connected;
        state.approve_off.clear();
        if connected {
            state.no_page.clear();
            return;
        }
        inner.drop_confirm(&mut state);
        if state.auto_approve {
            let after = inner.config.timeouts.auto_approve_no_page;
            let weak = Arc::downgrade(inner);
            state.approve_off.arm(after, move |generation| {
                let Some(inner) = weak.upgrade() else { return };
                let mut state = inner.lock();
                if state.approve_off.due(generation) {
                    let why = format!("no page was connected for {} s", after.as_secs());
                    inner.approve_off(&mut state, Some(&why));
                    inner.publish(&mut state);
                }
            });
        }
        inner.questions_changed(&mut state);
    }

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
        let mut state = self.inner.lock();
        self.inner.approve_off(&mut state, None);
        self.inner.publish(&mut state);
    }

    pub fn status(&self) -> HostedAgent {
        self.inner.view(&self.inner.lock())
    }

    /// The agent's sessions in `dir` (its own without one), newest first. `None` when it cannot
    /// say: not running, or not an agent that lists them.
    pub async fn sessions(
        &self,
        dir: Option<&std::path::Path>,
        most: usize,
    ) -> Option<Vec<SessionInfo>> {
        let connection = {
            let state = self.inner.lock();
            if !state.can_list || state.closing || state.failure.is_some() {
                return None;
            }
            state.connection.clone()?
        };
        let (cwd, elsewhere) = {
            let state = self.inner.lock();
            (state.cwd(&self.inner.config), state.runs_elsewhere())
        };
        // An agent on another computer has its conversations in the folder it was given there;
        // this computer's folders mean nothing to it.
        let dir = dir.filter(|_| !elsewhere).unwrap_or(&cwd);
        let params = json!({ "cwd": dir });
        let listed = connection
            .request_within(self.inner.config.timeouts.list, "session/list", params)
            .await;
        let result = match listed {
            Ok(result) => result,
            Err(e) => {
                tracing::info!(
                    "the agent did not list its sessions: {}",
                    clean_line(&e.to_string(), 200)
                );
                return None;
            }
        };
        let mut out: Vec<SessionInfo> = result["sessions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|s| {
                let id = s["sessionId"]
                    .as_str()
                    .filter(|id| !id.is_empty() && id.len() <= 512)?;
                let changed = s["updatedAt"]
                    .as_str()
                    .and_then(|at| OffsetDateTime::parse(at, &Rfc3339).ok());
                Some(SessionInfo {
                    id: id.to_owned(),
                    title: clean_line(s["title"].as_str().unwrap_or_default(), 80),
                    changed_ms: changed.map_or(0, |c| {
                        i64::try_from(c.unix_timestamp_nanos() / 1_000_000).unwrap_or_default()
                    }),
                })
            })
            .collect();
        out.sort_by_key(|s| std::cmp::Reverse(s.changed_ms));
        out.truncate(most);
        Some(out)
    }

    /// The agent works in a folder of another computer.
    pub fn runs_elsewhere(&self) -> bool {
        self.inner.lock().runs_elsewhere()
    }

    /// The agent can load its sessions: ending its process loses nothing of a conversation.
    pub fn can_resume(&self) -> bool {
        self.inner.lock().can_load
    }

    /// The session that is open; `None` before there is one and while an earlier one is loaded.
    pub fn session_id(&self) -> Option<String> {
        let state = self.inner.lock();
        if state.loading || state.opening {
            return None;
        }
        state.session_id.clone()
    }

    /// A turn is running, or being wrapped up.
    pub fn busy(&self) -> bool {
        self.inner.lock().turn.is_some()
    }

    /// It ended while it was opening its last session, which is forgotten now: another start may
    /// go better.
    pub fn died_loading(&self) -> bool {
        self.inner.lock().died_loading
    }

    /// Changes the session's model or effort while idle.
    pub async fn set_config(&self, kind: ConfigKind, value: &str) -> Result<(), String> {
        {
            let state = self.inner.lock();
            if state.status != AgentStatus::Idle || state.turn.is_some() {
                return Err(format!("{} is not idle.", state.name));
            }
        }
        self.inner.apply_option(kind, value).await
    }

    pub fn pid(&self) -> Option<u32> {
        self.inner.lock().control.as_ref()?.pid()
    }

    /// The end of what the agent wrote to stderr, for the player's own eyes.
    pub fn stderr(&self) -> String {
        let control = self.inner.lock().control.clone();
        control.map(|c| c.stderr()).unwrap_or_default()
    }

    /// Stops the turn, ends the session and the process. Resolves once the process is gone.
    pub async fn close(&self) {
        let inner = &self.inner;
        inner
            .closed
            .get_or_init(|| async {
                let turn = {
                    let mut state = inner.lock();
                    state.closing = true;
                    state.grace.clear();
                    inner.approve_off(&mut state, Some("the agent was stopped"));
                    inner.drop_questions(&mut state);
                    state.no_page.clear();
                    let turn = state
                        .turn
                        .as_ref()
                        .filter(|t| !t.done)
                        .map(|t| (t.n, t.sent));
                    if let Some((_, true)) = turn {
                        inner.send_cancel(&state);
                    }
                    state.status = AgentStatus::Stopped;
                    inner.publish(&mut state);
                    turn
                };
                if let Some((n, _)) = turn {
                    inner.finish_turn(n, "cancelled", None);
                }
                inner.end().await;
                inner.publish(&mut inner.lock());
            })
            .await;
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    // --- What the page is told.

    fn view(&self, state: &State) -> HostedAgent {
        let busy = matches!(
            state.status,
            AgentStatus::Working | AgentStatus::WaitingPermission
        );
        let active = state.session_id.is_some() && state.failure.is_none() && !state.closing;
        let options = |kind| {
            active
                .then(|| state.options.view(kind, &self.config.model_filter))
                .flatten()
        };
        HostedAgent {
            name: state.name.clone(),
            status: state.status,
            provider_id: self.config.provider_id.clone(),
            activity: state.activity.clone().filter(|_| busy),
            error: state.failure.clone().or_else(|| {
                (state.status == AgentStatus::Idle)
                    .then(|| state.turn_error.clone())
                    .flatten()
            }),
            permission: state
                .questions
                .front()
                .filter(|_| state.status == AgentStatus::WaitingPermission)
                .map(|q| q.permission.clone()),
            mode: state
                .modes
                .selectors()
                .next()
                .filter(|_| active)
                .map(|s| clip(&mode_label(s), MAX_MODE_CHARS)),
            model: options(ConfigKind::Model),
            effort: options(ConfigKind::Effort),
            auto_approve: state.auto_approve,
            confirm: state.confirm.clone().map(|id| Confirm {
                id,
                kind: ConfirmKind::AutoApprove,
            }),
        }
    }

    fn publish(&self, state: &mut State) {
        let now = self.view(state);
        if state.published.as_ref() == Some(&now) {
            return;
        }
        state.published = Some(now.clone());
        (self.sink)(HostEvent::Status(now));
    }

    // --- Turns: one at a time.

    /// A sign of life: the turn has its time again.
    fn alive(state: &mut State) {
        if let Some(turn) = state.turn.as_mut() {
            turn.last_alive = Instant::now();
        }
    }

    /// Cancels a turn that gives no sign of life. Not counted while the player is being asked.
    async fn watch_idle(self: Arc<Self>, n: u64) {
        let limit = self.config.timeouts.idle;
        if limit.is_zero() {
            return;
        }
        let weak = Arc::downgrade(&self);
        drop(self);
        loop {
            let until = {
                let Some(inner) = weak.upgrade() else { return };
                let mut state = inner.lock();
                let waiting = !state.questions.is_empty();
                let closing = state.closing || state.failure.is_some();
                let Some(turn) = state.turn.as_mut().filter(|t| t.n == n) else {
                    return;
                };
                if turn.done || turn.cancelled || closing {
                    return;
                }
                let now = Instant::now();
                if waiting || !turn.sent {
                    now + limit
                } else if now.duration_since(turn.last_alive) >= limit {
                    turn.timed_out = true;
                    tracing::info!(
                        "no sign of life from {} for {} s; cancelling the turn",
                        state.name,
                        limit.as_secs()
                    );
                    inner.cancel_turn(&mut state, n);
                    return;
                } else {
                    turn.last_alive + limit
                }
            };
            tokio::time::sleep_until(until).await;
        }
    }

    fn send_cancel(&self, state: &State) {
        if let (Some(connection), Some(session)) = (&state.connection, &state.session_id) {
            connection.notify("session/cancel", json!({ "sessionId": session }));
        }
    }

    fn cancel_turn(self: &Arc<Self>, state: &mut State, n: u64) {
        let Some(turn) = state.turn.as_mut().filter(|t| t.n == n) else {
            return;
        };
        if turn.done || turn.cancelled {
            return;
        }
        turn.cancelled = true;
        let sent = turn.sent;
        self.drop_questions(state);
        if !sent {
            return;
        }
        self.send_cancel(state);
        let weak = Arc::downgrade(self);
        state
            .grace
            .arm(self.config.timeouts.cancel_grace, move |generation| {
                let Some(inner) = weak.upgrade() else { return };
                let name = {
                    let mut state = inner.lock();
                    let running = state.turn.as_ref().is_some_and(|t| t.n == n && !t.done);
                    if !state.grace.due(generation) || !running {
                        return;
                    }
                    state.name.clone()
                };
                inner.fail(error(
                    "timeout",
                    &format!("{name} did not stop when asked to, and was shut down."),
                ));
            });
    }

    /// Ends a turn: the whole answer, then the bridge's own work, then idle.
    fn finish_turn(&self, n: u64, stop: &str, failure: Option<HostError>) {
        {
            let mut state = self.lock();
            let Some(turn) = state.turn.as_mut().filter(|t| t.n == n && !t.done) else {
                return;
            };
            turn.done = true;
            let text = turn.text.clone();
            state.grace.clear();
            self.drop_questions(&mut state);
            state.activity = None;
            if failure.is_some() {
                state.turn_error = failure;
            }
            if stop != "end_turn" {
                self.note(&state, format!("the turn ended: {stop}"));
            }
            (self.sink)(HostEvent::Reply(Reply {
                turn: n,
                text,
                done: true,
                thought: false,
                stop: Some(stop.to_owned()),
            }));
        }
        if let Some(panel) = &self.config.panel {
            panel.end_turn();
        }
        let mut state = self.lock();
        if state.turn.as_ref().is_some_and(|t| t.n == n) {
            state.turn = None;
        }
        if matches!(
            state.status,
            AgentStatus::Working | AgentStatus::WaitingPermission
        ) {
            state.status = AgentStatus::Idle;
        }
        self.publish(&mut state);
    }

    async fn run_turn(self: Arc<Self>, n: u64, text: String, picture: Option<Picture>) {
        if let Some(panel) = &self.config.panel {
            panel.begin_turn();
        }
        // It may have changed its mode since the last turn, and be on its way back.
        let _ = self.guarding.subscribe().wait_for(|g| !g).await;
        let request = {
            let mut state = self.lock();
            let greeted = state.greeted;
            let (connection, session) = (state.connection.clone(), state.session_id.clone());
            let Some(turn) = state.turn.as_mut().filter(|t| t.n == n && !t.done) else {
                return; // The agent died meanwhile, or the host was closed.
            };
            if turn.cancelled {
                None
            } else if let (Some(connection), Some(session)) = (connection, session) {
                turn.sent = true;
                turn.last_alive = Instant::now();
                let text = match &self.config.first_prompt {
                    Some(first) if !greeted => format!("{first}\n\n{text}"),
                    _ => text,
                };
                let mut prompt = vec![json!({ "type": "text", "text": text })];
                match picture {
                    Some(p) if state.takes_images => prompt.push(
                        json!({ "type": "image", "mimeType": p.mime, "data": p.data_b64 }),
                    ),
                    Some(_) => prompt.push(json!({ "type": "text", "text": "(The picture cannot be given to you: you do not take images. Use lobby_screenshot to see the room.)" })),
                    None => {}
                }
                let params = json!({ "sessionId": session, "prompt": prompt });
                Some(connection.request("session/prompt", params))
            } else {
                None
            }
        };
        let Some(request) = request else {
            return self.finish_turn(n, "cancelled", None);
        };
        let answer = request.await;
        let mut failure = None;
        let mut stop = "error".to_owned();
        {
            let mut state = self.lock();
            let Some(turn) = state.turn.as_ref().filter(|t| t.n == n && !t.done) else {
                return;
            };
            let (cancelled, timed_out) = (turn.cancelled, turn.timed_out);
            match answer {
                Ok(result) => {
                    stop = clean_line(result["stopReason"].as_str().unwrap_or_default(), 40);
                    if stop.is_empty() {
                        stop = "end_turn".into();
                    }
                    // Not before: a prompt that failed may never have reached the model.
                    state.greeted = true;
                    // Not before, either: a session loaded later must be one that knows the
                    // rules, and many agents keep none that is empty.
                    if state.to_remember
                        && let (Some(store), Some(id)) = (&self.config.session, &state.session_id)
                    {
                        store.save(Some(id));
                    }
                    state.to_remember = false;
                }
                // The connection went away: say why once the program has had a moment to report
                // its exit.
                Err(RpcFailure::Closed) => {
                    drop(state);
                    tokio::spawn(self.clone().connection_lost());
                    return;
                }
                Err(RpcFailure::Agent { code, .. }) if cancelled && code == REQUEST_CANCELLED => {
                    stop = "cancelled".into();
                }
                Err(e) => failure = Some(describe(&e, self.config.install_hint.as_deref())),
            }
            if timed_out && failure.is_none() {
                let seconds = self.config.timeouts.idle.as_secs();
                failure = Some(error(
                    "timeout",
                    &format!(
                        "{} gave no sign of life for {seconds} seconds, so the turn was stopped.",
                        state.name
                    ),
                ));
            }
        }
        if let Some(failure) = &failure {
            tracing::warn!("turn {n} failed ({}): {}", failure.code, failure.message);
            stop = "error".into();
        }
        self.finish_turn(n, &stop, failure);
    }

    // --- Questions to the player.

    /// After the list changed: the status, and the clocks that depend on it.
    fn questions_changed(self: &Arc<Self>, state: &mut State) {
        if state.questions.is_empty() {
            if state.status == AgentStatus::WaitingPermission {
                state.status = AgentStatus::Working;
            }
            state.no_page.clear();
        } else {
            if state.status == AgentStatus::Working {
                state.status = AgentStatus::WaitingPermission;
            }
            if !state.page_up && !state.no_page.armed() {
                let weak = Arc::downgrade(self);
                state
                    .no_page
                    .arm(self.config.timeouts.no_page, move |generation| {
                        let Some(inner) = weak.upgrade() else { return };
                        let mut state = inner.lock();
                        if state.no_page.due(generation) && !state.page_up {
                            tracing::info!(
                                "no page to ask: the permission requests were answered as cancelled"
                            );
                            inner.drop_questions(&mut state);
                        }
                    });
            }
        }
        Self::alive(state);
        self.publish(state);
    }

    fn settle(&self, state: &mut State, id: &str, agent_option: Option<String>) {
        let Some(at) = state.questions.iter().position(|q| q.permission.id == id) else {
            return;
        };
        if let Some(question) = state.questions.remove(at) {
            let _ = question.answer.send(agent_option);
        }
        if state.questions.is_empty() {
            if state.status == AgentStatus::WaitingPermission {
                state.status = AgentStatus::Working;
            }
            state.no_page.clear();
        }
        Self::alive(state);
        self.publish(state);
    }

    /// Answers every open question as cancelled. Never as allowed.
    fn drop_questions(&self, state: &mut State) {
        if state.questions.is_empty() {
            return;
        }
        for question in state.questions.drain(..) {
            let _ = question.answer.send(None);
        }
        if state.status == AgentStatus::WaitingPermission {
            state.status = AgentStatus::Working;
        }
        state.no_page.clear();
        Self::alive(state);
        self.publish(state);
    }

    fn on_permission(self: &Arc<Self>, params: Value, reply: RpcReply) {
        tracing::trace!(target: "acp.permissions", request = %clip(&params.to_string(), 4000));
        let (cwd, remote_disk) = {
            let state = self.lock();
            let remote = state.peer.as_ref().is_some_and(|p| p.remote_disk);
            (state.cwd(&self.config), remote)
        };
        let decision = decide(
            &params,
            &Policy {
                cwd: &cwd,
                read_dirs: &self.config.project_dirs,
                own_tools: self.config.own_tools.as_ref(),
                remote_disk,
            },
        );
        let mut state = self.lock();
        Self::alive(&mut state);
        let running = state.turn.as_ref().is_some_and(|t| !t.done && !t.cancelled);
        if !running || state.closing || state.failure.is_some() {
            return reply.ok(outcome(None));
        }
        let ask = match decision {
            Decision::Auto(id) => return reply.ok(outcome(Some(&id))),
            Decision::Ask(ask) => ask,
        };
        if state.auto_approve
            && let Some(once) = ask.allow_once()
        {
            reply.ok(outcome(Some(once)));
            self.note_approved(
                &mut state,
                &ask.title,
                ask.detail.first().map(String::as_str),
            );
            return;
        }
        self.note(&state, format!("asked you: {}", ask.title));
        let id = format!("p{}", next(&self.config.counters.question));
        let (answer, answered) = oneshot::channel();
        let limit = self.config.timeouts.permission;
        // By the question itself, not by its id: `ask_again` renames it.
        let timer = (!limit.is_zero()).then(|| {
            let weak = Arc::downgrade(self);
            let asked = ask.title.clone();
            let detail = ask.detail.clone();
            AbortOnDropHandle::new(tokio::spawn(async move {
                tokio::time::sleep(limit).await;
                let Some(inner) = weak.upgrade() else { return };
                let mut state = inner.lock();
                let found = state
                    .questions
                    .iter()
                    .find(|q| q.ask.title == asked && q.ask.detail == detail)
                    .map(|q| q.permission.id.clone());
                if let Some(id) = found {
                    tracing::info!("nobody answered \"{asked}\"; answered as cancelled");
                    inner.settle(&mut state, &id, None);
                }
            }))
        });
        let permission = Permission {
            id: id.clone(),
            title: ask.title.clone(),
            kind: ask.kind.clone(),
            detail: ask.detail.clone(),
            options: ask.options.clone(),
        };
        state.questions.push_back(Question {
            permission,
            ask,
            answer,
            _timer: timer,
        });
        self.questions_changed(&mut state);
        drop(state);
        let taken_back = reply.taken_back();
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::pin!(answered);
            let chosen = tokio::select! {
                chosen = &mut answered => chosen.ok().flatten(),
                () = taken_back => {
                    if let Some(inner) = weak.upgrade() {
                        let mut state = inner.lock();
                        inner.settle(&mut state, &id, None);
                    }
                    None
                }
            };
            reply.ok(outcome(chosen.as_deref()));
        });
    }

    // --- Auto-approve: the player's switch. The bridge then answers in their place, `allow_once`
    // and never more. Only the page's frames and a spoken command get here. It lives as long as
    // this process.

    fn note_approved(&self, state: &mut State, title: &str, detail: Option<&str>) {
        state.approved += 1;
        // The title is the agent's word; what would run is in the first line of the details.
        tracing::info!(
            "approved without asking ({}): {}",
            state.approved,
            clip(&format!("{title} | {}", detail.unwrap_or_default()), 300)
        );
        let what = detail.unwrap_or_default();
        self.note(state, format!("approved without asking: {title} | {what}"));
        state.activity = Some(clip(&format!("approved: {title}"), MAX_ACTIVITY_CHARS));
        state.activity_tool.clear();
        self.publish(state);
    }

    /// A line of the log, of the turn that runs.
    fn note(&self, state: &State, text: String) {
        let turn = state.turn.as_ref().map_or(0, |t| t.n);
        (self.sink)(HostEvent::Trace(Traced::note(turn, clip(&text, 300))));
    }

    fn drop_confirm(&self, state: &mut State) {
        state.confirm_timer.clear();
        state.confirm = None;
    }

    fn approve_off(&self, state: &mut State, why: Option<&str>) {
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

    // --- The agent's permission mode: one that asks, whatever the agent makes of it.

    /// Puts the agent into a mode that asks, and makes sure that it is in it.
    async fn ask_for_modes(&self) -> Result<(), BootError> {
        let rules = self.lock().rules.clone();
        let rules = &*rules;
        let allow_auto = self.config.allow_auto_mode;
        let mut why = "it did not stay in one that asks";
        for _ in 0..MODE_ATTEMPTS {
            let (selector, request, target) = {
                let mut state = self.lock();
                let Some(selector) = wrong_mode(allow_auto, rules, &state.modes) else {
                    return Ok(());
                };
                let Some(target) = asking_mode(&selector, rules).map(|m| m.id.clone()) else {
                    let ids = mode_ids(&selector);
                    tracing::info!(
                        "the modes {} offers: {}",
                        state.name,
                        if ids.is_empty() { "none" } else { &ids }
                    );
                    let why = match &rules.mode {
                        None => "it offers none that is known to ask".to_owned(),
                        Some(mode) => format!("it has no mode \"{}\"", clean_line(mode, 40)),
                    };
                    return Err(BootError::Host(error(
                        "mode",
                        &mode_problem(&selector, rules, &why),
                    )));
                };
                let (Some(connection), Some(session)) =
                    (state.connection.clone(), state.session_id.clone())
                else {
                    return Err(RpcFailure::Closed.into());
                };
                state.modes.awaiting(selector.config_id.as_deref());
                let (method, params) = match &selector.config_id {
                    None => (
                        "session/set_mode",
                        json!({ "sessionId": session, "modeId": target }),
                    ),
                    Some(config) => (
                        "session/set_config_option",
                        json!({ "sessionId": session, "configId": config, "value": target }),
                    ),
                };
                let request = connection.request_within(self.config.timeouts.mode, method, params);
                (selector, request, target)
            };
            match request.await {
                Ok(_) => {
                    let confirmed = self
                        .lock()
                        .modes
                        .answered(selector.config_id.as_deref(), &target);
                    if !confirmed {
                        why = "it did not confirm the change";
                    }
                }
                Err(RpcFailure::Closed) => return Err(RpcFailure::Closed.into()),
                Err(e) => {
                    let why = format!(
                        "changing it to \"{}\" failed: {}",
                        clean_line(&target, 40),
                        clean_line(&e.to_string(), 60)
                    );
                    return Err(BootError::Host(error(
                        "mode",
                        &mode_problem(&selector, rules, &why),
                    )));
                }
            }
        }
        let state = self.lock();
        match wrong_mode(allow_auto, rules, &state.modes) {
            None => Ok(()),
            Some(s) => Err(BootError::Host(error(
                "mode",
                &mode_problem(&s, rules, why),
            ))),
        }
    }

    /// The agent has said which mode it is in. If it is a wrong one, it is put back at once, or
    /// stopped.
    fn modes_changed(self: &Arc<Self>, state: &mut State) {
        if state.opening || state.session_id.is_none() || state.failure.is_some() || state.closing {
            return;
        }
        self.publish(state);
        let Some(wrong) = wrong_mode(self.config.allow_auto_mode, &state.rules, &state.modes)
        else {
            return;
        };
        if *self.guarding.borrow() {
            return;
        }
        let label = clean_line(&wrong.current, 40);
        let now = Instant::now();
        state
            .reverts
            .retain(|at| now.duration_since(*at) < Duration::from_secs(60));
        state.reverts.push(now);
        let too_often = state.reverts.len() > MAX_MODE_REVERTS;
        tracing::info!(
            "{} changed its mode to \"{label}\"; putting it back into one that asks",
            state.name
        );
        self.guarding.send_replace(true);
        let rules = state.rules.clone();
        let inner = self.clone();
        tokio::spawn(async move {
            let put_back = if too_often {
                Err(BootError::Host(error(
                    "mode",
                    &mode_problem(&wrong, &rules, "it keeps leaving the one that asks"),
                )))
            } else {
                inner.ask_for_modes().await
            };
            let mut state = inner.lock();
            if state.failure.is_some() || state.closing {
                inner.guarding.send_replace(false);
                return;
            }
            match put_back {
                Ok(()) => {
                    inner.guarding.send_replace(false);
                    let back = state.modes.selectors().next().map(|s| s.current.clone());
                    tracing::info!(
                        "{} is in mode \"{}\" again",
                        state.name,
                        clean_line(&back.unwrap_or_default(), 40)
                    );
                    if state.turn.as_ref().is_some_and(|t| !t.done) {
                        state.activity = Some(clip(
                            &format!(
                                "put back into the mode that asks you: it had changed to \"{label}\""
                            ),
                            MAX_ACTIVITY_CHARS,
                        ));
                        state.activity_tool.clear();
                    }
                    inner.publish(&mut state);
                    // One that came while the last was being dealt with.
                    inner.modes_changed(&mut state);
                }
                Err(e) => {
                    if state.turn.as_ref().is_some_and(|t| t.sent && !t.done) {
                        inner.send_cancel(&state);
                    }
                    drop(state);
                    inner.fail(match e {
                        BootError::Host(e) => e,
                        BootError::Rpc(e) => describe(&e, None),
                    });
                    inner.guarding.send_replace(false);
                }
            }
        });
    }

    // --- What the agent sends without being asked.

    /// One update of an earlier session, while it is opened again.
    fn remember(state: &mut State, update: &Value) {
        let from = match update["sessionUpdate"].as_str() {
            Some("user_message_chunk") => ChatFrom::Player,
            Some("agent_message_chunk") => ChatFrom::Agent,
            Some("tool_call") => {
                state.past_open = false;
                return;
            }
            _ => return,
        };
        let content = &update["content"];
        let Some(text) = content["text"]
            .as_str()
            .filter(|_| content["type"] == "text")
        else {
            return;
        };
        let piece = clean_text(text, MAX_REPLY_CHARS);
        match state.past.last_mut() {
            Some(last) if state.past_open && last.from == from => {
                last.text = clip(&format!("{}{piece}", last.text), MAX_REPLY_CHARS);
            }
            _ if !piece.trim().is_empty() => state.past.push(PastLine { from, text: piece }),
            _ => {}
        }
        state.past_open = true;
        if state.past.len() > MAX_PAST_LINES {
            state.past.remove(0);
        }
    }

    /// The `params` of a `session/update`. Anything may be in here.
    fn on_update(self: &Arc<Self>, params: &Value) {
        let mut state = self.lock();
        let update = &params["update"];
        if state.session_id.is_none()
            || params["sessionId"].as_str() != state.session_id.as_deref()
            || !update.is_object()
        {
            return;
        }
        // Turn or no turn.
        if state.modes.absorb(update) {
            self.modes_changed(&mut state);
        }
        if state.options.absorb(update) && !state.opening {
            self.publish(&mut state);
        }
        if state.loading {
            return Self::remember(&mut state, update);
        }
        let state = &mut *state;
        let Some(turn) = state.turn.as_mut().filter(|t| !t.done && t.sent) else {
            return;
        };
        turn.last_alive = Instant::now();
        let content = &update["content"];
        let text = content["text"]
            .as_str()
            .filter(|_| content["type"] == "text");
        match update["sessionUpdate"].as_str() {
            Some("agent_message_chunk") => {
                let Some(text) = text else { return };
                let used = utf16_len(&turn.text);
                if used >= MAX_REPLY_CHARS {
                    return;
                }
                let mut piece = clean_text(text, MAX_REPLY_CHARS);
                // Words on either side of a tool call are separate remarks.
                if turn.tool_since
                    && !turn.text.is_empty()
                    && !turn.text.ends_with('\n')
                    && !piece.is_empty()
                {
                    piece = format!("\n\n{piece}");
                }
                let piece = clip(&piece, MAX_REPLY_CHARS - used);
                if piece.is_empty() {
                    return;
                }
                turn.tool_since = false;
                turn.text.push_str(&piece);
                (self.sink)(HostEvent::Reply(Reply {
                    turn: turn.n,
                    text: piece,
                    done: false,
                    thought: false,
                    stop: None,
                }));
            }
            Some("agent_thought_chunk") => {
                let piece = clean_text(text.unwrap_or_default(), MAX_THOUGHT_CHARS);
                if !piece.is_empty() {
                    (self.sink)(HostEvent::Trace(Traced::thought(turn.n, piece.clone())));
                    (self.sink)(HostEvent::Reply(Reply {
                        turn: turn.n,
                        text: piece,
                        done: false,
                        thought: true,
                        stop: None,
                    }));
                }
            }
            Some("tool_call" | "tool_call_update") => {
                if !turn.tool_since {
                    (self.sink)(HostEvent::Paused);
                }
                turn.tool_since = true;
                let id = update["toolCallId"].as_str().unwrap_or_default();
                let title = clean_line(
                    update["title"].as_str().unwrap_or_default(),
                    MAX_ACTIVITY_CHARS,
                );
                let over = matches!(update["status"].as_str(), Some("completed" | "failed"));
                (self.sink)(HostEvent::Trace(Traced::tool(turn.n, id, &title, update)));
                if !title.is_empty() && !over {
                    state.activity = Some(title);
                    state.activity_tool = id.to_owned();
                } else if over && id == state.activity_tool {
                    state.activity = None;
                }
                self.publish(state);
            }
            // Plans, usage, and whatever a later version of the protocol adds.
            _ => {}
        }
    }

    // --- Failing and stopping.

    fn exit_error(&self) -> HostError {
        let (name, control) = {
            let state = self.lock();
            (state.name.clone(), state.control.clone())
        };
        let mut why = control.map(|c| c.last_error()).unwrap_or_default();
        if why.is_empty() {
            why = "(connection closed).".into();
        }
        if !why.starts_with('(') {
            why = format!("({why}).");
        }
        error(
            "exited",
            &clip(&format!("{name} ended unexpectedly {why}"), MAX_ERROR_CHARS),
        )
    }

    /// The connection closed under us. Which is usually the program ending, reported a moment
    /// later.
    async fn connection_lost(self: Arc<Self>) {
        let control = {
            let state = self.lock();
            if state.failure.is_some() || state.closing {
                return;
            }
            state.control.clone()
        };
        if let Some(control) = control {
            let _ = tokio::time::timeout(Duration::from_millis(300), control.closed()).await;
        }
        let failure = self.exit_error();
        self.fail(failure);
    }

    /// The agent is of no use any more.
    fn fail(self: &Arc<Self>, failure: HostError) {
        let turn = {
            let mut state = self.lock();
            if state.failure.is_some() || state.closing {
                return;
            }
            state.died_loading = state.loading;
            tracing::warn!(
                "{} stopped ({}): {}",
                state.name,
                failure.code,
                failure.message
            );
            state.grace.clear();
            self.drop_questions(&mut state);
            state.failure = Some(failure.clone());
            state.status = AgentStatus::Error;
            self.approve_off(&mut state, Some("the agent ended"));
            let turn = state.turn.as_ref().filter(|t| !t.done).map(|t| t.n);
            // A turn that was running is answered first, and the status follows it, as at the end
            // of any turn.
            if turn.is_none() {
                self.publish(&mut state);
            }
            turn
        };
        if let Some(n) = turn {
            self.finish_turn(n, "error", Some(failure));
        }
        let inner = self.clone();
        tokio::spawn(async move { inner.end().await });
    }

    /// Closes the connection and ends the program.
    async fn end(&self) {
        let (connection, control) = {
            let mut state = self.lock();
            (state.connection.take(), state.control.clone())
        };
        // Its input closes with it, which many agents end at.
        drop(connection);
        if let Some(control) = control {
            control.close().await;
        }
    }

    // --- Model and effort.

    async fn apply_option(&self, kind: ConfigKind, value: &str) -> Result<(), String> {
        let word = match kind {
            ConfigKind::Model => "model",
            ConfigKind::Effort => "effort",
        };
        let request = {
            let state = self.lock();
            let name = &state.name;
            let Some(selector) = state
                .options
                .selector(kind)
                .filter(|s| !s.available.is_empty())
            else {
                return Err(format!("{name} does not expose a {word} selector."));
            };
            if !selector.offers(value) {
                return Err(format!(
                    "\"{}\" is not an available {word}.",
                    clean_line(value, 60)
                ));
            }
            if selector.current == value {
                return Ok(());
            }
            let (Some(connection), Some(session)) = (&state.connection, &state.session_id) else {
                return Err(format!("{name} is not ready."));
            };
            let (method, params) = match &selector.config_id {
                None => (
                    "session/set_model",
                    json!({ "sessionId": session, "modelId": value }),
                ),
                Some(config) => (
                    "session/set_config_option",
                    json!({ "sessionId": session, "configId": config, "value": value }),
                ),
            };
            connection.request_within(self.config.timeouts.mode, method, params)
        };
        match request.await {
            Ok(_) => {
                let mut state = self.lock();
                if kind == ConfigKind::Model {
                    state.options.set_legacy_model(value);
                }
                self.publish(&mut state);
                Ok(())
            }
            Err(e) => Err(clip(
                &format!(
                    "Could not change {word}: {}",
                    clean_line(&e.to_string(), 120)
                ),
                200,
            )),
        }
    }

    /// Applies the configured model and effort to a session, without failing the start over one
    /// that is not offered.
    async fn apply_defaults(&self) {
        let wanted = [
            (ConfigKind::Model, "model", &self.config.default_model),
            (ConfigKind::Effort, "effort", &self.config.default_effort),
        ];
        for (kind, word, value) in wanted {
            let Some(value) = value else { continue };
            let offered = {
                let state = self.lock();
                state.options.selector(kind).map(|s| s.offers(value))
            };
            match offered {
                None => {}
                Some(false) => tracing::warn!(
                    "the configured {word} \"{}\" is not offered",
                    clean_line(value, 60)
                ),
                Some(true) => {
                    if let Err(why) = self.apply_option(kind, value).await {
                        tracing::warn!("{why}");
                    }
                }
            }
        }
    }

    // --- Starting.

    async fn boot(self: &Arc<Self>) -> Result<(), BootError> {
        let transport = (self.config.connect)()
            .await
            .map_err(|e| BootError::Host(error(e.code, &e.message)))?;
        let control = transport.control.clone();
        let mut rules = self.config.modes.clone();
        if let Some(peer) = &transport.peer {
            // What its computer knows of it is added to what is configured here, never taken away.
            rules.ask_mode = rules.ask_mode.or_else(|| peer.ask_mode.clone());
            for mode in &peer.auto_modes {
                if !rules.auto_modes.contains(mode) {
                    rules.auto_modes.push(mode.clone());
                }
            }
        }
        let (closing, name) = {
            let mut state = self.lock();
            state.peer = transport.peer.clone();
            state.rules = Arc::new(rules);
            state.control = Some(control.clone());
            (state.closing, state.name.clone())
        };
        if closing {
            control.close().await;
            return Err(BootError::Host(error("stopped", "The agent was stopped.")));
        }
        tokio::spawn({
            let weak = Arc::downgrade(self);
            let closed = control.closed();
            async move {
                closed.await;
                let Some(inner) = weak.upgrade() else { return };
                let connected = inner.lock().connection.is_some();
                if connected {
                    let failure = inner.exit_error();
                    inner.fail(failure);
                }
            }
        });
        let connection = Arc::new(
            Connection::open(
                transport.input,
                transport.output,
                Arc::new(Ear(Arc::downgrade(self))),
            )
            .await?,
        );
        self.lock().connection = Some(connection.clone());

        let hello = connection
            .request(
                "initialize",
                json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "clientInfo": { "name": "vr-lobby-bridge", "version": crate::VERSION },
                    "clientCapabilities": {
                        "fs": { "readTextFile": false, "writeTextFile": false },
                        "terminal": false,
                    },
                }),
            )
            .await?;
        if hello["protocolVersion"] != PROTOCOL_VERSION {
            let theirs = clean_line(&hello["protocolVersion"].to_string(), 20);
            return Err(BootError::Host(error(
                "protocol",
                &format!(
                    "{name} speaks version {theirs} of the Agent Client Protocol; this bridge speaks version {PROTOCOL_VERSION}."
                ),
            )));
        }
        if self.config.name.is_none() {
            let introduced = name_of_agent(&hello["agentInfo"]);
            if !introduced.is_empty() {
                let mut state = self.lock();
                state.name = introduced;
                self.publish(&mut state);
            }
        }
        let capabilities = &hello["agentCapabilities"];
        let (peer, cwd) = {
            let state = self.lock();
            (state.peer.clone(), state.cwd(&self.config))
        };
        let mcp = (self.config.mcp_servers)(capabilities, peer.as_deref());
        let can_load = capabilities["loadSession"] == true && self.config.session.is_some();
        let session_capabilities = &capabilities["sessionCapabilities"];
        {
            let mut state = self.lock();
            state.can_load = can_load;
            state.takes_images = capabilities["promptCapabilities"]["image"] == true;
            state.can_list = can_load && session_capabilities["list"].is_object();
        }
        // Only an agent that says it takes them is given the player's folders; another one asks
        // for each file there.
        let takes_dirs = session_capabilities["additionalDirectories"].is_object();
        if !self.config.project_dirs.is_empty() && !takes_dirs {
            tracing::info!(
                "{name} takes no folders beside its workspace; it will ask for each file there"
            );
        }
        let mut params = json!({ "cwd": cwd, "mcpServers": mcp });
        if takes_dirs && !self.config.project_dirs.is_empty() {
            params["additionalDirectories"] = json!(self.config.project_dirs);
        }
        let previous = self
            .config
            .session
            .as_ref()
            .filter(|_| can_load)
            .and_then(|memory| memory.load());
        if let Some(previous) = &previous
            && self.load_session(&connection, previous, &params).await?
        {
            self.keep_asking().await?;
            self.apply_defaults().await;
            return Ok(());
        }

        {
            let mut state = self.lock();
            state.modes.clear();
            state.options.clear();
            state.opening = true;
            state.session_id = None;
        }
        let session = match connection.request("session/new", params).await {
            Ok(session) => session,
            Err(e) => {
                // Not signed in, say: then the old session may still open next time.
                if matches!(e, RpcFailure::Agent { .. })
                    && let (Some(store), Some(previous)) = (&self.config.session, &previous)
                {
                    store.save(Some(previous));
                }
                return Err(e.into());
            }
        };
        let Some(id) = session["sessionId"].as_str().filter(|s| !s.is_empty()) else {
            return Err(BootError::Host(error(
                "protocol",
                &format!("{name} did not open a session."),
            )));
        };
        {
            let mut state = self.lock();
            state.session_id = Some(id.to_owned());
            // An answer to a `session/load` that was given up may have come in between.
            if previous.is_some() {
                state.modes.absorb(&session);
                state.options.absorb(&session);
            }
            state.to_remember = can_load;
        }
        self.keep_asking().await?;
        self.apply_defaults().await;
        Ok(())
    }

    /// A session is open: before anything is asked of the agent, it has to be in a mode in which
    /// it asks.
    async fn keep_asking(self: &Arc<Self>) -> Result<(), BootError> {
        let (name, before) = {
            let mut state = self.lock();
            state.opening = false;
            let name = state.name.clone();
            if self.config.allow_auto_mode {
                if let Some(s) = state.modes.selectors().next() {
                    tracing::info!(
                        "{name} is in mode \"{}\" and is left in it (allow_auto_mode)",
                        clean_line(&s.current, 40)
                    );
                }
                return Ok(());
            }
            if state.modes.selectors().next().is_none() {
                let thinking = if state.modes.only_thinking() {
                    " (those it names are levels of thinking)"
                } else {
                    ""
                };
                tracing::info!(
                    "{name} has no permission modes{thinking}, so there is nothing to set. It asks you only if it does so by itself."
                );
                return Ok(());
            }
            let Some(before) = wrong_mode(self.config.allow_auto_mode, &state.rules, &state.modes)
            else {
                return Ok(());
            };
            (name, before)
        };
        self.guarding.send_replace(true);
        let asked = self.ask_for_modes().await;
        self.guarding.send_replace(false);
        asked?;
        let mut state = self.lock();
        self.modes_changed(&mut state);
        let now = state.modes.selectors().next().map(|s| s.current.clone());
        tracing::info!(
            "{name} started in mode \"{}\"; it is in \"{}\" now, in which it asks you",
            clean_line(&before.current, 40),
            clean_line(&now.unwrap_or_default(), 40)
        );
        Ok(())
    }

    /// Opens the session of the last time once more. One attempt: whatever goes wrong, a fresh one
    /// is opened. Gives whether it is open; an error when the agent did not survive it.
    async fn load_session(
        self: &Arc<Self>,
        connection: &Connection,
        previous: &str,
        session: &Value,
    ) -> Result<bool, BootError> {
        let Some(store) = &self.config.session else {
            return Ok(false);
        };
        // Forgotten until it has worked, so that a session the agent dies of is not tried at
        // every start.
        store.save(None);
        {
            let mut state = self.lock();
            state.loading = true;
            state.past.clear();
            state.past_open = false;
            state.modes.clear();
            state.options.clear();
            state.opening = true;
            state.session_id = Some(previous.to_owned());
        }
        let mut params = session.clone();
        params["sessionId"] = previous.into();
        let loaded = connection
            .request_within(self.config.timeouts.load, "session/load", params)
            .await;
        let mut state = self.lock();
        if let Err(e) = loaded {
            state.session_id = None;
            if matches!(e, RpcFailure::Closed) || state.failure.is_some() || state.closing {
                return Err(e.into());
            }
            state.loading = false;
            tracing::info!(
                "{} could not open its last session again ({}); it starts a fresh one",
                state.name,
                clean_line(&e.to_string(), 200)
            );
            return Ok(false);
        }
        state.loading = false;
        state.greeted = true;
        store.save(Some(previous));
        if !state.past.is_empty() {
            let past = std::mem::take(&mut state.past);
            (self.sink)(HostEvent::Past(past));
        }
        tracing::info!("{} goes on with its last session", state.name);
        Ok(true)
    }
}

/// What the connection gives the host. It does not keep the host alive.
struct Ear(std::sync::Weak<Inner>);

impl Incoming for Ear {
    fn notification(&self, method: &str, params: &Value) {
        if method == "session/update"
            && let Some(inner) = self.0.upgrade()
        {
            inner.on_update(params);
        }
    }

    fn request(self: Arc<Self>, method: &str, params: Value, reply: RpcReply) {
        let Some(inner) = self.0.upgrade() else {
            return reply.invalid("The session has ended.");
        };
        if method != "session/request_permission" {
            return reply.unknown_method();
        }
        let ours = {
            let state = inner.lock();
            state.session_id.is_some()
                && params["sessionId"].as_str() == state.session_id.as_deref()
        };
        if !ours {
            return reply.invalid("Unknown session.");
        }
        inner.on_permission(params, reply);
    }

    fn answer(self: Arc<Self>, result: &Value) {
        let Some(inner) = self.0.upgrade() else {
            return;
        };
        let mut state = inner.lock();
        // Updates of a new session may follow its answer closely: they are its own from here.
        if state.opening
            && let Some(id) = result["sessionId"].as_str().filter(|s| !s.is_empty())
        {
            state.session_id = Some(id.to_owned());
        }
        if state.modes.absorb(result) {
            inner.modes_changed(&mut state);
        }
        if state.options.absorb(result) && !state.opening {
            inner.publish(&mut state);
        }
    }

    fn closed(self: Arc<Self>) {
        if let Some(inner) = self.0.upgrade() {
            let connected = inner.lock().connection.is_some();
            if connected {
                tokio::spawn(inner.connection_lost());
            }
        }
    }
}
