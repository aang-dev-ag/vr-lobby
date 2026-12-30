//! The agent the bridge hosts itself: one provider at a time, with a process and a panel for each
//! conversation that is open. The player talks to one of them, the one in front; the others go on
//! working, and only their state is shown. A persona (`docs/PERSONAS.md`) is one more open
//! conversation, with a provider, a folder and tools of its own.
//!
//! One lock guards it all. It may be held around calls into a [`Host`], the [`Hub`] and a panel,
//! none of which calls back into this module while doing what is asked: what a host has to say
//! arrives through a channel, and is taken up by one task.

mod choose;
mod events;
mod handoff;
mod player;
mod provider;
mod scripted;
mod slots;
mod stage;
mod trace;
mod view;

pub use provider::{FIRST_PROMPT_END, HostedSetup, as_persona, setup, test_provider};
use provider::{
    connector, first_prompt, mcp_servers, mode_rules, own_words, persona_prompt, projects_of,
    provider_key, transport_of,
};
pub use stage::Stage;
use trace::TraceLog;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use futures_util::future::{BoxFuture, join_all};
use indexmap::{IndexMap, IndexSet};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use vr_lobby_agent_ui::utf16_prefix;
use vr_lobby_bridge_proto::v2_page::{
    AgentInfo, AgentRef, AgentStatus, BridgeMessage, ChatFrom, ConvoState, HostError, HostedAgent,
    OpenConvo, PageMessage, PageRequest, Picture, ProviderInfo, ProviderTransport, RequestSource,
    SessionRow, TraceKind,
};
use vr_lobby_bridge_proto::{
    HOSTED_AGENT_ID, MAX_AGENT_NAME_CHARS, MAX_REQUEST_CHARS, MAX_SAY_CHARS, MCP_PATH,
};

use crate::acp::argv::split_command_line;
use crate::acp::catalog::{Isolation, resolve_agent};
use crate::acp::desktop::{ClaudeDesktop, Desktop};
use crate::acp::host::{
    AutoApproveAsked, AutoApproveMemory, Connect, Counters, Host, HostConfig, HostEvent,
    McpServers, PastLine, PromptRefusal, Reply, SessionInfo, Timeouts,
};
use crate::acp::isolation::{inherited, opencode_env, plain_env};
use crate::acp::modes::ModeRules;
use crate::acp::permissions::OwnTools;
use crate::acp::session_store::{SessionMemory, SessionStore};
use crate::acp::traced::Traced;
use crate::acp::transport::{Launch, TransportError, start};
use crate::config::{Config, ProviderSection};
use crate::config_store::{self, create_private_dir, write_atomic};
use crate::host_commands::{self, HostCommand};
use crate::hub::{HostedControl, Hub, Line, NewLine, Wake, now_ms};
use crate::mcp::stdio_proxy;
use crate::paths::Paths;
use crate::persona::Running;
use crate::security;
use crate::text::clip;
use crate::ui::{AgentControl, Panel, Panels};
use crate::voice::{self, Sentences};

/// So many conversations have an agent process of their own at once. One more takes the place of
/// one that is idle.
pub const MAX_OPEN: usize = 4;
/// So many requests of the player wait for a busy agent; one more is not delivered.
const MAX_WAITING: usize = 20;
/// Two failed restarts within this long, and a request no longer starts the agent by itself.
const RESTART_WINDOW: Duration = Duration::from_secs(60);
/// Below the workspace: a folder for each conversation started as a new one.
pub const CONVERSATIONS_DIR: &str = "conversations";
/// So many of those folders, the newest, are looked into for conversations to go back to.
const MAX_FOLDERS: usize = 12;
/// In the workspace: the ids of the conversations the player has put away.
pub const ARCHIVE_FILE: &str = ".archived.json";
const MAX_ARCHIVED: usize = 500;
const MAX_SESSIONS_LISTED: usize = 9;
const MAX_SESSIONS_ASKED: usize = 60;
/// So many conversations are remembered with the name of their panel.
const MAX_PANEL_NAMES: usize = 500;
const PANEL_INDEX: &str = "index.json";
const DESKTOP_POLL: Duration = Duration::from_secs(3);

/// The bridge's own tools that the hosted agent uses without the player being asked: they change
/// the room and the panel, which is what the agent is there for, and the page checks every
/// argument. Not among them is `world_upload_asset`, which with a `path` reads a file of the
/// player's and can show it to their friend, `behavior_save` and `behavior_remove`, which change
/// files that other agents load later, or the `puppet_*` tools that act, which a woken agent
/// could use on the players. A new tool is asked about until it is listed here.
pub const UNASKED_ROOM_TOOLS: &[&str] = &[
    "world_spawn",
    "world_update",
    "world_remove",
    "world_clear",
    "world_get",
    "world_set_physics",
    "world_events",
    "world_assets",
    "world_play_sound",
    "lobby_next_request",
    "lobby_say",
    "lobby_screenshot",
    "lobby_get_picture",
    "rules_load",
    "rules_unload",
    "rules_list",
    "window_help",
    "window_show",
    "window_patch",
    "window_close",
    "window_list",
    "world_build",
    "puppet_list",
    "puppet_sense",
    "behavior_list",
    "ui_get_guide",
    "ui_list_recipes",
    "ui_get_recipe",
    "ui_get_panel",
    "ui_put_widget",
    "ui_delete_widget",
    "ui_put_layout",
    "ui_screenshot",
];

/// The session a conversation's next process opens, and whether the next start of the bridge is to
/// go on with it.
struct Memory {
    wanted: Mutex<Option<String>>,
    remember: AtomicBool,
    store: SessionStore,
}

impl Memory {
    fn wanted(&self) -> MutexGuard<'_, Option<String>> {
        self.wanted.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl SessionMemory for Memory {
    fn load(&self) -> Option<String> {
        self.wanted().clone()
    }

    fn save(&self, session_id: Option<&str>) {
        *self.wanted() = session_id.map(str::to_owned);
        if self.remember.load(Ordering::Relaxed) {
            self.store.save(session_id);
        }
    }
}

/// `[node] auto_approve`, which the player's switch changes.
struct SavedAutoApprove {
    on: AtomicBool,
    paths: Paths,
}

impl SavedAutoApprove {
    fn write(&self, on: bool) -> Result<(), String> {
        let file = self.paths.config();
        let text = match std::fs::read_to_string(&file) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => "schema_version = 1\n".into(),
            Err(e) => return Err(e.to_string()),
        };
        let changed = config_store::set_auto_approve(&text, on)?;
        Config::parse(&changed).map_err(|e| e.to_string())?;
        write_atomic(&file, changed.as_bytes()).map_err(|e| e.to_string())
    }
}

impl AutoApproveMemory for SavedAutoApprove {
    fn load(&self) -> bool {
        self.on.load(Ordering::Relaxed)
    }

    fn save(&self, on: bool) {
        self.on.store(on, Ordering::Relaxed);
        if let Err(why) = self.write(on) {
            tracing::warn!(
                "auto_approve could not be saved in config.toml, so it holds until a restart: {why}"
            );
        }
    }
}

/// A persona's switch: on where its recipe says so, off for this run once its owner switches it
/// off. Nothing is saved.
struct PersonaAutoApprove(AtomicBool);

impl AutoApproveMemory for PersonaAutoApprove {
    fn load(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    fn save(&self, on: bool) {
        self.0.store(on, Ordering::Relaxed);
    }
}

fn persona_auto_approve(on: bool) -> Option<Arc<dyn AutoApproveMemory>> {
    on.then(|| Arc::new(PersonaAutoApprove(AtomicBool::new(true))) as _)
}

struct Waiting {
    text: String,
    context: Option<String>,
    pictures: Vec<Picture>,
    line: Line,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AtDesktop {
    Opening,
    Open,
}

type Launched = watch::Receiver<Option<bool>>;

/// One conversation that is open.
struct Slot {
    key: String,
    /// The agent's working directory: the workspace, or a folder of the conversation's own.
    dir: PathBuf,
    /// The folder was made for it just now.
    made: bool,
    /// The session it was opened with; `None` for a new one.
    opened: Option<String>,
    provider: usize,
    /// What a persona's conversation is made of instead; `None` for one of the hosted agent's own.
    persona: Option<Arc<HostedSetup>>,
    memory: Arc<Memory>,
    host: Option<Host>,
    /// Which of its processes: what an earlier one still says about its status does not count.
    generation: u64,
    /// Tells this process's own MCP sessions from those of others.
    nonce: Option<String>,
    panel: Arc<Panel>,
    panel_name: String,
    /// Something was asked in it since it was opened.
    prompted: bool,
    /// What was said in it before it was opened is in the conversation's lines.
    past_told: bool,
    /// It comes back from the desktop app: only what was said there is new.
    returning: bool,
    /// How often the agent used `lobby_say` in this turn.
    said: u32,
    /// The answer being written, as far as it has not been said.
    speech: Sentences,
    last_asked: Option<String>,
    /// How many earlier lines the agent told of when it was last opened.
    past_count: usize,
    used_at: Instant,
    /// When a turn last ran in it.
    active_at: Instant,
    last_reply: Option<Reply>,
    waiting: VecDeque<Waiting>,
    /// Between one process and the next: to the page the agent is starting.
    between: bool,
    launching: Option<Launched>,
    only_when_told: bool,
    restart_failed_at: Option<Instant>,
    /// Its status when it was last looked at.
    seen: Option<AgentStatus>,
    /// What it thought and did, for the page's window of it.
    trace: TraceLog,
    /// Its process was given up while it sat in the background; it comes back when it is chosen.
    parked: bool,
    desktop: Option<AtDesktop>,
    /// The desktop app was seen to have a process for it since it was handed over.
    held: bool,
    /// The player stopped this conversation; queued prompts and wakes wait until it is resumed.
    paused: bool,
    /// A turn was stopped or failed, so Resume should ask the agent to continue.
    interrupted: bool,
}

impl Slot {
    /// The agent's id of this conversation, as far as it is known.
    fn id(&self) -> Option<String> {
        self.host
            .as_ref()
            .and_then(Host::session_id)
            .or_else(|| self.memory.wanted().clone())
            .or_else(|| self.opened.clone())
    }

    fn is_new(&self) -> bool {
        self.opened.is_none()
    }

    /// Not yet anything to come back to.
    fn untouched(&self) -> bool {
        self.persona.is_none() && self.is_new() && !self.prompted && self.waiting.is_empty()
    }

    fn running(&self) -> Option<&Arc<Running>> {
        self.persona.as_ref()?.persona.as_ref()
    }

    /// Of `providers`, those of the hosted agent, the one it runs on, or its persona's own.
    fn provider_of<'a>(&'a self, providers: &'a [ProviderSection]) -> &'a ProviderSection {
        match &self.persona {
            Some(own) => &own.providers[0],
            None => &providers[self.provider],
        }
    }
}

struct State {
    /// Those of the configuration as it is now; a reload may change them while the agent runs.
    providers: Vec<ProviderSection>,
    active: usize,
    switches: u64,
    /// What the hosted agent is listed as.
    name: String,
    slots: Vec<Slot>,
    front: String,
    slot_serial: u64,
    /// The model and effort last chosen, per provider, for as long as the bridge runs.
    overrides: HashMap<String, (Option<String>, Option<String>)>,
    /// The agent's own list of conversations, as it last gave it; `None` when it could not.
    known: Option<Vec<SessionInfo>>,
    /// The rows the page was last told of: only one of them can be opened.
    listed: Vec<SessionRow>,
    /// Those the player last heard listed: the numbers they say count in this.
    spoken: Vec<SessionRow>,
    /// The page was last told that there are conversations to choose from.
    offered: bool,
    archived: IndexSet<String>,
    /// The names the player gave, by id ([`scripted`]).
    titles: IndexMap<String, String>,
    /// Where each conversation the agent listed lives.
    where_of: HashMap<String, PathBuf>,
    in_folder: HashMap<PathBuf, Vec<SessionInfo>>,
    /// Session id to the name of its panel's folder.
    panel_names: IndexMap<String, String>,
    /// Conversations the desktop app was found to know.
    on_desktop: HashSet<String>,
    /// Why the workspace cannot be used.
    failure: Option<HostError>,
    closed: bool,
}

impl State {
    fn slot(&self, key: &str) -> Option<&Slot> {
        self.slots.iter().find(|s| s.key == key)
    }

    fn slot_mut(&mut self, key: &str) -> Option<&mut Slot> {
        self.slots.iter_mut().find(|s| s.key == key)
    }

    fn front_slot(&self) -> Option<&Slot> {
        self.slot(&self.front)
    }

    /// Not those of personas: what the hosted agent's own limits and lists are about.
    fn own_slots(&self) -> impl Iterator<Item = &Slot> {
        self.slots.iter().filter(|s| s.persona.is_none())
    }

    /// What the conversation `key` is heard and listed as.
    fn name_in(&self, key: &str) -> String {
        self.slot(key)
            .and_then(Slot::running)
            .map_or_else(|| self.name.clone(), |r| r.persona.name.clone())
    }
}

type Event = (String, u64, HostEvent);

pub struct Hosted {
    hub: Arc<Hub>,
    setup: Arc<HostedSetup>,
    me: Weak<Hosted>,
    state: Mutex<State>,
    events: mpsc::UnboundedSender<Event>,
    /// One listing of the agent's conversations at a time.
    listing: tokio::sync::Mutex<()>,
    counters: Arc<Counters>,
    auto_approve: Arc<SavedAutoApprove>,
    stop: CancellationToken,
}

/// What a press on a panel reaches; weak, as the panels belong to the hub the agent holds.
struct FromPanel(Weak<Hosted>);

impl AgentControl for FromPanel {
    fn prompt(&self, convo: &str, text: &str) -> Result<(), String> {
        let hosted = self.0.upgrade().ok_or("the agent is not running")?;
        let mut state = hosted.lock();
        if state.slot(convo).is_some_and(|s| s.paused) {
            return Err("That conversation is paused. Resume it first.".into());
        }
        hosted
            .prompt_slot(&mut state, convo, text, None, &[])
            .map_err(|(_, why)| why)?;
        // Only what was sent: a button pressed again and again while the agent works would fill
        // the conversation.
        let agent = Hosted::reference(&state, convo);
        hosted.hub.add_line(
            ChatFrom::Player,
            NewLine {
                text: text.to_owned(),
                panel: true,
                agent: Some(agent.clone()),
                taken_by: Some(agent),
                convo: Some(convo.to_owned()),
                ..NewLine::default()
            },
        );
        Ok(())
    }

    fn cancel(&self, convo: &str) {
        if let Some(hosted) = self.0.upgrade()
            && let Some(host) = hosted.lock().slot(convo).and_then(|s| s.host.clone())
        {
            host.cancel();
        }
    }
}

fn bare(
    name: &str,
    status: AgentStatus,
    provider_id: &str,
    error: Option<HostError>,
) -> HostedAgent {
    HostedAgent {
        name: name.to_owned(),
        status,
        provider_id: Some(provider_id.to_owned()),
        activity: None,
        error,
        permission: None,
        mode: None,
        model: None,
        effort: None,
        auto_approve: false,
        confirm: None,
        paused: false,
    }
}

fn busy(status: AgentStatus) -> bool {
    matches!(
        status,
        AgentStatus::Working | AgentStatus::WaitingPermission | AgentStatus::Starting
    )
}

/// An id as the page's entities have it (`web/src/world/types.ts`).
fn is_entity_id(id: &str) -> bool {
    let mut chars = id.chars();
    id.len() <= 48
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

fn stamp() -> String {
    let now = time::OffsetDateTime::now_utc();
    format!(
        "{:04}{:02}{:02}{:02}{:02}{:02}",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    )
}

fn suffix() -> String {
    let mut bytes = [0u8; 3];
    if getrandom::fill(&mut bytes).is_err() {
        bytes = (now_ms() as u32).to_le_bytes()[..3]
            .try_into()
            .unwrap_or_default();
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn read_json<T: serde::de::DeserializeOwned>(file: &Path) -> Option<T> {
    let info = std::fs::symlink_metadata(file).ok()?;
    if !info.is_file() || info.len() > 1024 * 1024 {
        return None;
    }
    serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

impl Hosted {
    /// Sets the hosted agent up and starts it. The caller keeps it: the hub holds it weakly.
    pub fn start(hub: Arc<Hub>, setup: HostedSetup) -> Arc<Self> {
        let setup = Arc::new(setup);
        let active = setup
            .default_provider
            .as_ref()
            .and_then(|id| setup.providers.iter().position(|p| &p.id == id))
            .unwrap_or(0);
        let archived: Vec<String> =
            read_json(&setup.workspace.join(ARCHIVE_FILE)).unwrap_or_default();
        let skip = archived.len().saturating_sub(MAX_ARCHIVED);
        let titles: IndexMap<String, String> =
            read_json(&setup.workspace.join(scripted::TITLES_FILE)).unwrap_or_default();
        let panel_names: IndexMap<String, String> =
            read_json(&setup.panels_dir.join(PANEL_INDEX)).unwrap_or_default();
        let state = State {
            providers: setup.providers.clone(),
            active,
            switches: 0,
            name: setup.providers[active].display_name(),
            slots: Vec::new(),
            front: String::new(),
            slot_serial: 0,
            overrides: HashMap::new(),
            known: None,
            listed: Vec::new(),
            spoken: Vec::new(),
            offered: false,
            archived: archived
                .into_iter()
                .skip(skip)
                .filter(|id| !id.is_empty() && id.len() <= 512)
                .collect(),
            titles,
            where_of: HashMap::new(),
            in_folder: HashMap::new(),
            panel_names,
            on_desktop: HashSet::new(),
            failure: None,
            closed: false,
        };
        let (events, mut arriving) = mpsc::unbounded_channel::<Event>();
        let stop = CancellationToken::new();
        let auto_approve = Arc::new(SavedAutoApprove {
            on: AtomicBool::new(setup.auto_approve),
            paths: setup.paths.clone(),
        });
        let hosted = Arc::new_cyclic(|me| Self {
            hub,
            setup,
            me: me.clone(),
            state: Mutex::new(state),
            events,
            listing: tokio::sync::Mutex::new(()),
            counters: Arc::new(Counters::default()),
            auto_approve,
            stop,
        });
        let control: Weak<dyn HostedControl> = hosted.me.clone();
        hosted.hub.set_control(Some(control));
        hosted
            .hub
            .panels
            .set_agent(Some(Arc::new(FromPanel(hosted.me.clone()))));
        hosted.hub.switch_bucket(&hosted.setup.providers[active].id);
        let weak = hosted.me.clone();
        tokio::spawn(async move {
            while let Some((key, generation, event)) = arriving.recv().await {
                let Some(hosted) = weak.upgrade() else {
                    break;
                };
                hosted.on_event(&key, generation, event);
            }
        });
        hosted.clone().watch();
        {
            let mut state = hosted.lock();
            hosted.open_first(&mut state);
        }
        hosted
    }

    /// Parks what has sat idle, and looks at what the desktop app has open.
    fn watch(self: Arc<Self>) {
        let weak = self.me.clone();
        let stop = self.stop.clone();
        if let Some(after) = self.setup.idle_after {
            let every = (after / 4).clamp(Duration::from_millis(20), Duration::from_secs(60));
            let (weak, stop) = (weak.clone(), stop.clone());
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        () = stop.cancelled() => return,
                        () = tokio::time::sleep(every) => {}
                    }
                    let Some(hosted) = weak.upgrade() else {
                        return;
                    };
                    hosted.park_idle(after);
                }
            });
        }
        if self.setup.desktop.is_some() {
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        () = stop.cancelled() => return,
                        () = tokio::time::sleep(DESKTOP_POLL) => {}
                    }
                    let Some(hosted) = weak.upgrade() else {
                        return;
                    };
                    hosted.watch_desktop();
                }
            });
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Takes `[node] auto_approve` of a configuration that was read again.
    pub fn set_auto_approve(&self, on: bool) {
        self.auto_approve.on.store(on, Ordering::Relaxed);
        self.follow_auto_approve(&self.lock());
    }

    /// Every conversation's process goes by the one switch.
    fn follow_auto_approve(&self, state: &State) {
        for host in state.slots.iter().filter_map(|s| s.host.as_ref()) {
            host.follow_auto_approve();
        }
    }

    /// Takes a changed list of providers without disturbing the conversations. `false`: the one
    /// in use was changed or removed, so the agent has to be started anew.
    pub fn update_providers(&self, providers: &[ProviderSection]) -> bool {
        let mut state = self.lock();
        let used = &state.providers[state.active];
        let Some(at) = providers.iter().position(|p| p == used) else {
            return false;
        };
        for slot in &mut state.slots {
            slot.provider = at;
        }
        state.active = at;
        state.providers = providers.to_vec();
        self.notify_providers(&state);
        true
    }

    fn reference(state: &State, key: &str) -> AgentRef {
        AgentRef {
            id: HOSTED_AGENT_ID.into(),
            name: state.name_in(key),
        }
    }

    /// Opens a persona's conversation, made of `own`; with `front` the player is taken to it.
    pub(super) fn add_persona(&self, mut own: HostedSetup, front: bool) {
        let Some(running) = own.persona.clone() else {
            return;
        };
        let id = running.persona.id.clone();
        own.tools.clone_from(&self.setup.tools);
        let key = {
            let mut state = self.lock();
            if state.closed {
                return;
            }
            self.close_persona(&mut state, &id);
            let key = self.make_persona_slot(&mut state, Arc::new(own));
            self.launch(&mut state, &key);
            if front || state.front_slot().is_none() {
                self.bring(&mut state, &key);
            } else {
                self.send_sessions(&mut state);
            }
            key
        };
        self.hub.personas.placed(&self.hub, &id, &key);
    }

    /// Closes the conversation of the persona `id`, and takes the player back to one of the
    /// hosted agent's own if they were in it.
    pub(super) fn remove_persona(&self, id: &str) {
        let mut state = self.lock();
        self.close_persona(&mut state, id);
    }

    fn close_persona(&self, state: &mut State, id: &str) {
        let Some(key) = state
            .slots
            .iter()
            .find(|s| s.running().is_some_and(|r| r.persona.id == id))
            .map(|s| s.key.clone())
        else {
            return;
        };
        let was_front = key == state.front;
        // Its processes end by themselves.
        drop(self.close_slot(state, &key));
        if state.closed {
            return;
        }
        if was_front {
            let next = state
                .own_slots()
                .max_by_key(|s| s.used_at)
                .map(|s| s.key.clone());
            match next {
                Some(next) => self.bring(state, &next),
                None => {
                    self.open_session(state, None);
                }
            }
        }
        // Also an agent that lists no conversations has to say that this one is gone.
        let offered = std::mem::replace(&mut state.offered, true);
        self.send_sessions(state);
        state.offered = offered;
    }

    fn connected(&self) -> bool {
        self.hub.page.connected()
    }

    /// Stops every turn and process of the agent. Resolves once the processes are gone.
    pub async fn close(&self) {
        let closing: Vec<JoinHandle<()>> = {
            let mut state = self.lock();
            state.closed = true;
            let keys: Vec<String> = state.slots.iter().map(|s| s.key.clone()).collect();
            keys.iter()
                .filter_map(|key| {
                    // Kept, also when nothing was said: the next start makes its own.
                    self.close_slot(&mut state, key)
                })
                .collect()
        };
        self.stop.cancel();
        join_all(closing).await;
    }

    /// [`close`](Self::close), and takes the agent off the hub, for a node that keeps running:
    /// another may be started on the same hub afterwards.
    pub async fn retire(&self) {
        self.close().await;
        self.hub.set_control(None);
        self.hub.panels.set_agent(None);
        Panels::bring(&self.hub, None);
        self.hub.set_hosted(None);
        self.hub.page.notify(&BridgeMessage::Providers {
            active: None,
            providers: Vec::new(),
        });
    }

    /// How many conversations work now, and whether one waits for the player.
    pub fn activity(&self) -> (usize, bool) {
        let state = self.lock();
        let statuses = state.slots.iter().map(|s| self.status_of(&state, s));
        statuses.fold((0, false), |(working, waiting), status| match status {
            AgentStatus::Working => (working + 1, waiting),
            AgentStatus::WaitingPermission => (working, true),
            _ => (working, waiting),
        })
    }

    /// Tells a page that was connected before this agent was started about it.
    pub fn greet_connected(&self) {
        if self.connected() {
            HostedControl::greet(self);
        }
    }
}

impl HostedControl for Hosted {
    fn ask(&self, request: PageRequest, wake: Option<Wake>) {
        let mut state = self.lock();
        self.request(&mut state, request, wake, None, None);
    }

    fn hand_over(&self, request: PageRequest, from: AgentRef, line: Option<Line>) {
        let mut state = self.lock();
        self.request(&mut state, request, None, None, Some((from, line)));
    }

    fn ask_friend(&self, request: PageRequest, name: String, persona_id: &str) {
        let mut state = self.lock();
        let convo = state
            .slots
            .iter()
            .find(|s| s.running().is_some_and(|r| r.persona.id == persona_id))
            .map(|s| s.key.clone());
        if let Some(convo) = convo {
            self.request(&mut state, request, None, Some((name, convo)), None);
        }
    }

    fn name_in(&self, convo: &str) -> Option<String> {
        let state = self.lock();
        state.slot(convo)?;
        Some(state.name_in(convo))
    }

    fn frame(&self, message: PageMessage) {
        let mut state = self.lock();
        self.receive(&mut state, message);
    }

    fn greet(&self) {
        let mut state = self.lock();
        for slot in &state.slots {
            if let Some(host) = &slot.host {
                host.page_connected(true);
            }
        }
        self.notify_providers(&state);
        self.notify_front_agent(&state);
        let panel = state.front_slot().map(|s| s.panel.clone());
        Panels::bring(&self.hub, panel);
        if state.offered {
            self.send_sessions(&mut state);
        }
        for slot in &state.slots {
            let entries = slot.trace.all();
            if !entries.is_empty() {
                self.hub.page.notify(&BridgeMessage::Trace {
                    convo: slot.key.clone(),
                    entries,
                    reset: true,
                });
            }
        }
        drop(state);
        self.browse();
    }

    fn page_gone(&self) {
        let connected = self.connected();
        for slot in &self.lock().slots {
            if let Some(host) = &slot.host {
                host.page_connected(connected);
            }
        }
    }

    fn spoke(&self, convo: &str) {
        if let Some(slot) = self.lock().slot_mut(convo) {
            slot.said = slot.said.saturating_add(1);
            if slot.spoke() {
                voice::hush(&self.hub, slot.speech.id());
            }
        }
    }
}

impl Slot {
    /// The agent speaks for itself, so its answer is not said again. The first `lobby_say` of a
    /// turn is the quick reaction it is asked to give before it works.
    fn spoke(&self) -> bool {
        self.said > 1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_the_bridge_put_around_the_players_words_comes_off() {
        let projects = [PathBuf::from("/a/project")];
        for (dirs, own) in [(&projects[..], None), (&[], Some("Speak like a pirate."))] {
            let sent = format!(
                "{}\n\nturn the lamp on\n\n(From the lobby: The player was pointing at the entity \"lamp\".)",
                first_prompt(dirs, own)
            );
            assert_eq!(own_words(&sent), "turn the lamp on");
        }
        assert_eq!(own_words("just (this)"), "just (this)");
        assert_eq!(
            own_words("a\n\n(From the lobby: x)\nand more"),
            "a\n\n(From the lobby: x)\nand more"
        );
    }
}
