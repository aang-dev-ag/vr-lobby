//! `/v2/page`: JSON text frames between the bridge and the one lobby client. Every frame has a
//! `type` of the form `domain.name`.
//!
//! The client sends `sys.hello` first; the bridge answers `sys.welcome` and then
//! `acp.agents`, `acp.chat_history`, and for a hosted agent `acp.providers`, `acp.agent`,
//! `ui.change`, `ui.panel` and `acp.sessions`.
//!
//! World data (entities, patches, physics, notices) is described by `protocol/world.md`; the
//! bridge passes it through without looking inside.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::persona::{Grant, LendCall, Lent, Offers, Person, Persona, Prompt, RunningPersona};
use crate::script_ask::{ScriptAnswer, ScriptPrompt};
use crate::voice_pick::{VoiceSound, VoiceState};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ClientKind {
    Web,
    Frame,
}

/// What one side can do, in `sys.hello` and `sys.welcome`. Unknown names are ignored.
pub mod capability {
    pub const VIDEO_WEBRTC: &str = "video_webrtc";
    pub const VIDEO_WEBCODECS: &str = "video_webcodecs";
    pub const STREAMING_STT: &str = "streaming_stt";
    pub const MCP_UI_TOOLS: &str = "mcp_ui_tools";
    /// The bridge hosts an agent over ACP.
    pub const HOSTED_AGENT: &str = "hosted_agent";
    /// The bridge passes [`super::PageRequest::picture`] on. One without this would drop it unsaid.
    pub const REQUEST_PICTURE: &str = "request_picture";
    /// The bridge also passes [`super::PageRequest::more_pictures`] on.
    pub const REQUEST_PICTURES: &str = "request_pictures";
    /// The `persona.*` frames. Neither end sends them to one that did not say this.
    pub const PERSONAS: &str = "personas";
    /// The bridge answers `sys.settings_get`. A page asks only one that says so.
    pub const SETTINGS: &str = "settings";
    /// The bridge answers `link.fetch` and `link.open`. A page asks only one that says so.
    pub const LINKS: &str = "links";
    /// `acp.cancel` accepts `key` and `pause`, `acp.restart` accepts `key`, and `acp.resume` is supported.
    pub const CONVO_CONTROL: &str = "convo_control";
    /// `script.prompt` and `script.answer`: the question about a script that is not sandboxed
    /// and not from this computer. A bridge asks only a page that said this, and a page answers
    /// only a bridge that said it.
    pub const SCRIPT_APPROVAL: &str = "script_approval";
    /// `acp.agents` lists only the sessions that have named themselves or used a tool, and says
    /// what `lobby_task` told of each ([`super::AgentInfo::task`]). A bridge without this lists
    /// every session that connected.
    pub const AGENT_TASKS: &str = "agent_tasks";
    /// The `voice.*` frames: the player chooses a puppet's voice on the page and hears a sample
    /// of one. A page sends them only to a bridge that said this, and a bridge sends
    /// `voice.state` by itself only to a page that said it.
    pub const PUPPET_VOICES: &str = "puppet_voices";
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct OpError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum RequestSource {
    Typed,
    /// Written down from speech: words may be misheard, and the whole text may be a command for
    /// the lobby itself.
    Voice,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Head {
    pub pos: [f64; 3],
    pub rot: [f64; 4],
}

/// A rule set asking an agent to take a turn (`world.wake`): the text is not the player's.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct PageWake {
    pub text: String,
    /// The name of the rule set.
    pub rules: String,
    #[serde(default)]
    #[ts(type = "number")]
    pub peer_id: i64,
    /// `Date.now()` on the page.
    #[serde(default)]
    #[ts(type = "number")]
    pub at_ms: i64,
    /// The `key` of the hosted agent's open conversation it is for, in front or not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub convo: Option<String>,
    /// The id of the one agent it is for, as in [`PageRequest::to`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub to: Option<String>,
}

/// What the player saw, sent along with what they typed or said.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Picture {
    /// `image/jpeg`.
    pub mime: String,
    pub data_b64: String,
}

/// Something the player typed or said.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct PageRequest {
    pub text: String,
    #[serde(default)]
    #[ts(type = "number")]
    pub peer_id: i64,
    /// `Date.now()` on the page.
    #[serde(default)]
    #[ts(type = "number")]
    pub at_ms: i64,
    /// Id of the entity the player was pointing at.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pointing_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub head: Option<Head>,
    /// The id of the one agent this is for. Without it, whichever agent asks first; with a hosted
    /// agent, always that one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source: Option<RequestSource>,
    /// Sent only to a bridge that has [`capability::REQUEST_PICTURE`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub picture: Option<Picture>,
    /// Further ones after `picture`, at most [`MAX_MORE_PICTURES`]. Sent only to a bridge that has
    /// [`capability::REQUEST_PICTURES`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<Picture>>")]
    pub more_pictures: Vec<Picture>,
}

/// How many pictures a request may carry beside its first.
pub const MAX_MORE_PICTURES: usize = 3;

impl PageRequest {
    /// All the pictures of the request, in the order the player attached them.
    pub fn pictures(&self) -> impl Iterator<Item = &Picture> {
        self.picture.iter().chain(&self.more_pictures)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ConfigKind {
    Model,
    Effort,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChangeAction {
    Keep,
    Undo,
}

fn yes() -> bool {
    true
}

/// Client → bridge.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "type")]
pub enum PageMessage {
    /// The player's person key id, and the other player once they proved theirs.
    #[serde(rename = "persona.people")]
    PersonaPeople {
        #[serde(rename = "self")]
        own: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        peer: Option<Person>,
    },
    /// Ask this player to allow the persona, for themselves or for the friend.
    #[serde(rename = "persona.ask")]
    PersonaAsk { persona: Persona, for_friend: bool },
    /// This player pressed a button of a prompt.
    #[serde(rename = "persona.answer")]
    PersonaAnswer {
        #[ts(type = "number")]
        id: u64,
        allow: bool,
        #[serde(default)]
        session: bool,
    },
    /// This player pressed a button of the question about a script. Sent only to a bridge that
    /// has [`capability::SCRIPT_APPROVAL`], and only from a press on that question.
    #[serde(rename = "script.answer")]
    ScriptAnswer { answer: ScriptAnswer },
    #[serde(rename = "persona.revoke")]
    PersonaRevoke {
        persona_id: String,
        digest: String,
        peer: String,
    },
    #[serde(rename = "persona.start")]
    PersonaStart { persona: Persona },
    #[serde(rename = "persona.stop")]
    PersonaStop { persona_id: String },
    /// The friend's words to the persona that runs here.
    #[serde(rename = "persona.say")]
    PersonaSay { persona_id: String, text: String },
    /// The friend's persona wants a voice or tool of ours.
    #[serde(rename = "persona.lend")]
    PersonaLend {
        req: String,
        persona: Persona,
        call: LendCall,
    },
    /// What the friend's bridge answered to `persona.borrow`.
    #[serde(rename = "persona.borrowed")]
    PersonaBorrowed { lent: Lent },
    #[serde(rename = "sys.hello")]
    Hello {
        protocol_version: u32,
        client_kind: ClientKind,
        #[serde(default)]
        capabilities: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        client_version: Option<String>,
    },
    /// The answer to a `sys.op`.
    #[serde(rename = "sys.result")]
    Result {
        #[ts(type = "number")]
        id: u64,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "unknown")]
        result: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        error: Option<OpError>,
    },
    /// Something that happened in the world (`protocol/world.md`).
    #[serde(rename = "world.notice")]
    WorldNotice {
        #[ts(type = "unknown")]
        change: Value,
    },
    /// Asks for `sys.settings`. Sent only to a bridge that has [`capability::SETTINGS`], as are
    /// the two below.
    #[serde(rename = "sys.settings_get")]
    SettingsGet,
    /// Changes one setting to one of the options it was offered with, in `config.toml`.
    #[serde(rename = "sys.settings_set")]
    SettingsSet { key: String, value: String },
    /// Reads `config.toml` again.
    #[serde(rename = "sys.reload")]
    Reload,
    /// Asks for `voice.state`. Sent only to a bridge that has [`capability::PUPPET_VOICES`], as
    /// are the two below.
    #[serde(rename = "voice.get")]
    VoiceGet,
    /// Gives the puppet `puppet` a voice of its own; without `voice`, the usual one again.
    #[serde(rename = "voice.set")]
    VoiceSet {
        puppet: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        voice: Option<String>,
    },
    /// Asks for a short fixed sentence in `voice` (without it, the usual one), answered with
    /// `voice.sound` of the same `id`. One is made at a time; a newer one replaces one that waits.
    #[serde(rename = "voice.sample")]
    VoiceSample {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        voice: Option<String>,
    },
    /// Fetches a web link or reads a local file inside the workspace/project folders.
    #[serde(rename = "link.fetch")]
    LinkFetch {
        #[ts(type = "number")]
        id: u64,
        url: String,
        #[serde(default)]
        allow_local: bool,
    },
    /// Opens an `http(s)` link in the player's default desktop browser.
    #[serde(rename = "link.open")]
    LinkOpen { url: String },
    #[serde(rename = "acp.request")]
    Request { request: PageRequest },
    #[serde(rename = "acp.wake")]
    Wake { wake: PageWake },
    /// Stop the turn of the hosted agent in front, or of `key`. With `pause`, also hold queued
    /// prompts and wakes until resumed.
    #[serde(rename = "acp.cancel")]
    Cancel {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        key: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(optional, as = "Option<bool>")]
        pause: bool,
    },
    /// Honoured while the hosted agent's status is `error` or `stopped`.
    #[serde(rename = "acp.restart")]
    Restart {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        key: Option<String>,
    },
    /// Unpause a conversation, restart it if stopped or errored, and drain held requests or
    /// prompt it to continue where it left off.
    #[serde(rename = "acp.resume")]
    Resume {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        key: Option<String>,
    },
    /// Without `option_id`: the question was dismissed.
    #[serde(rename = "acp.permission_answer")]
    PermissionAnswer {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        option_id: Option<String>,
    },
    /// The player's switch. `on: true` alone brings up a `confirm`; with its `id` it switches on.
    #[serde(rename = "acp.auto_approve")]
    AutoApprove {
        on: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        permission_id: Option<String>,
    },
    #[serde(rename = "acp.session_browse")]
    SessionBrowse,
    /// With `key`, one that is open; with `session`, one of the last list; with neither, a new one.
    #[serde(rename = "acp.session_open")]
    SessionOpen {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        session: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        key: Option<String>,
    },
    #[serde(rename = "acp.session_archive")]
    SessionArchive {
        session: String,
        #[serde(default = "yes")]
        archived: bool,
    },
    #[serde(rename = "acp.session_desktop")]
    SessionDesktop {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        key: Option<String>,
    },
    #[serde(rename = "acp.provider_select")]
    ProviderSelect { id: String },
    /// Change the open session's model or effort while the agent is idle.
    #[serde(rename = "acp.config")]
    Config { kind: ConfigKind, value: String },
    /// A press (no `value`), a toggle (boolean) or a slider let go (number) on the agent's panel.
    #[serde(rename = "ui.input")]
    UiInput {
        #[ts(type = "number")]
        revision: u64,
        widget: String,
        node: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "number | boolean")]
        value: Option<Value>,
    },
    #[serde(rename = "ui.change_action")]
    ChangeAction { action: ChangeAction },
    #[serde(rename = "video.start")]
    VideoStart { source_id: String },
    #[serde(rename = "video.stop")]
    VideoStop { source_id: String },
    /// The client's answer to `video.offer`.
    #[serde(rename = "video.answer")]
    VideoAnswer { source_id: String, sdp: String },
    #[serde(rename = "video.keyframe")]
    VideoKeyframe { source_id: String },
    /// The player's pointer on the picture: `u` and `v` are 0 to 1 from its top left, `dy` is
    /// in notches of the wheel, up positive.
    #[serde(rename = "video.pointer")]
    VideoPointer {
        source_id: String,
        action: crate::video::PointerAction,
        u: f64,
        v: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        button: Option<crate::video::PointerButton>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        dy: Option<f64>,
    },
    /// Words the player dictated to the computer that is shown, and taking them back. Sent only to
    /// a source that says `keyboard`.
    #[serde(rename = "video.keyboard")]
    VideoKeyboard {
        source_id: String,
        action: crate::video::KeyboardAction,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        count: Option<u32>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct AgentRef {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct AgentInfo {
    pub id: String,
    pub name: String,
    /// The program, as it introduced itself over MCP.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub client: Option<String>,
    /// Waiting in `lobby_next_request` now. The hosted agent: idle.
    pub listening: bool,
    /// Not heard from for a minute. After five it leaves the list.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub silent: bool,
    /// What it said of its task with `lobby_task`. Then `status` is how it is, whatever
    /// `listening` says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub task: Option<AgentTask>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Working,
    Finished,
}

/// The task an agent session is there for, as it or the agent that started it said.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct AgentTask {
    pub status: TaskStatus,
    /// Where the task's own conversation is kept outside the lobby, as the agent named it: a
    /// thread's id or title. Shown, never followed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub thread: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChatFrom {
    Player,
    Agent,
}

/// One line of the conversation between the player and their agents.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ChatMessage {
    #[ts(type = "number")]
    pub id: u64,
    #[ts(type = "number")]
    pub at_ms: i64,
    pub from: ChatFrom,
    pub text: String,
    /// From an agent: who said it. From the player: whom it was for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agent: Option<AgentRef>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub spoken: bool,
    /// From the player, by pressing a button on the hosted agent's panel.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub panel: bool,
    /// A voice command for the lobby itself, which no agent gets: what came of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub taken_by: Option<AgentRef>,
    /// Said before this conversation was opened, told again from the agent's record.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub past: bool,
    /// From the player, with a picture of what they saw.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub picture: bool,
    /// The `key` of the hosted agent's open conversation this belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub convo: Option<String>,
    /// No agent will get it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub undelivered: bool,
    /// Marked `from: "player"`, yet not the player's: the rule set of this name woke the agent
    /// with it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rules: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "kebab-case")]
pub enum AgentStatus {
    Starting,
    Idle,
    Working,
    WaitingPermission,
    Error,
    Stopped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct HostError {
    /// `spawn_failed`, `exited`, `auth_required`, `protocol`, `timeout`, `agent_error`, `mode`,
    /// `workspace`, `internal`.
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum PermissionKind {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct PermissionOption {
    pub id: String,
    pub name: String,
    pub kind: PermissionKind,
}

/// A question to the player. Every string is plain text, already stripped.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Permission {
    pub id: String,
    pub title: String,
    /// ACP's tool kind: `execute`, `edit`, `delete`, …
    pub kind: String,
    /// At most 8 lines of 200 characters: what would run, on which files.
    pub detail: Vec<String>,
    pub options: Vec<PermissionOption>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ConfigChoice {
    pub value: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ConfigSelector {
    pub current: String,
    pub options: Vec<ConfigChoice>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ConfirmKind {
    AutoApprove,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Confirm {
    pub id: String,
    pub kind: ConfirmKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum TraceKind {
    Thought,
    Tool,
    Note,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct TraceEntry {
    /// Among those of its conversation: a later entry with the same one takes its place, or
    /// with `append` goes on from it.
    #[ts(type = "number")]
    pub seq: u64,
    #[ts(type = "number")]
    pub at_ms: i64,
    pub kind: TraceKind,
    pub text: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub append: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct HostedAgent {
    pub name: String,
    pub status: AgentStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_id: Option<String>,
    /// One line: what it is doing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub activity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<HostError>,
    /// Present while `status` is `waiting-permission`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub permission: Option<Permission>,
    /// The agent's own permission mode, as it calls it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<ConfigSelector>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<ConfigSelector>,
    /// Only while the player's switch is on.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub auto_approve: bool,
    /// The player is to confirm that auto-approve goes on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub confirm: Option<Confirm>,
    /// The player stopped this conversation; queued prompts and wakes wait until it is resumed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub paused: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Added,
    Updated,
    Removed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChangeWhat {
    Widget,
    Layout,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ChangeEntry {
    pub kind: ChangeKind,
    pub what: ChangeWhat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub id: Option<String>,
}

/// What the hosted agent's last turns changed on its panel, to keep or undo.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Change {
    /// "Added the timer widget".
    pub label: String,
    pub changes: Vec<ChangeEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ConvoState {
    Working,
    Asking,
    Starting,
    Ready,
    Error,
    /// The Claude desktop app has it; it has no process here.
    Desktop,
}

/// A conversation of the hosted agent. With `state` it is open, with a process of its own.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct SessionRow {
    pub id: String,
    pub title: String,
    /// 0 when the agent did not say.
    #[ts(type = "number")]
    pub changed_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub state: Option<ConvoState>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct OpenConvo {
    /// Names the conversation while it is open, in `convo` of chat lines.
    pub key: String,
    pub id: Option<String>,
    pub title: String,
    pub state: ConvoState,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub can_desktop: bool,
    /// It is a persona's: not one of the agent's own conversations, which `sessions` lists.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub persona: bool,
    /// The player stopped this conversation; queued prompts and wakes wait until it is resumed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub paused: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProviderTransport {
    /// A program the bridge starts.
    Stdio,
    /// Through a `vr-lobby-bridge endpoint`.
    Endpoint,
    /// A server that speaks ACP over HTTP or WebSocket.
    Remote,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ProviderInfo {
    pub id: String,
    pub name: String,
    pub transport: ProviderTransport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum LinkContentKind {
    Markdown,
    Html,
    Text,
    Video,
    Image,
}

/// Bridge → client.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "type")]
pub enum BridgeMessage {
    #[serde(rename = "persona.offers")]
    PersonaOffers { offers: Offers },
    #[serde(rename = "persona.state")]
    PersonaState {
        running: Vec<RunningPersona>,
        approvals: Vec<Grant>,
    },
    /// Ask the player; without a prompt: take it away.
    #[serde(rename = "persona.prompt")]
    PersonaPrompt { prompt: Option<Prompt> },
    /// Ask the player whether a script may run; without a prompt: no script waits. Sent only to
    /// a page that has [`capability::SCRIPT_APPROVAL`].
    #[serde(rename = "script.prompt")]
    ScriptPrompt { prompt: Option<ScriptPrompt> },
    #[serde(rename = "persona.borrow")]
    PersonaBorrow {
        req: String,
        persona: Persona,
        call: LendCall,
    },
    /// The answer to `persona.lend`.
    #[serde(rename = "persona.lent")]
    PersonaLent { lent: Lent },
    /// Something was refused or failed, in words for the player.
    #[serde(rename = "persona.notice")]
    PersonaNotice { text: String },
    #[serde(rename = "sys.welcome")]
    Welcome {
        protocol_version: u32,
        server_version: String,
        capabilities: Vec<String>,
    },
    /// A frame that could not be used.
    #[serde(rename = "sys.error")]
    Error { code: String, message: String },
    /// The voices and who has which: after `voice.get` and `voice.set`, and to a page that has
    /// [`capability::PUPPET_VOICES`] when it connects and whenever any of it changes.
    #[serde(rename = "voice.state")]
    VoiceState { state: VoiceState },
    /// The answer to `voice.sample`.
    #[serde(rename = "voice.sound")]
    VoiceSound { sound: VoiceSound },
    /// The configuration, after `sys.settings_get` and after each change or reload.
    #[serde(rename = "sys.settings")]
    Settings {
        facts: Vec<crate::settings::BridgeFact>,
        settings: Vec<crate::settings::BridgeSetting>,
        /// Why `config.toml`, or the last change to it, was not taken.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        problem: Option<String>,
    },
    /// An op for the page to carry out and answer with `sys.result`: `spawn`, `update`,
    /// `remove`, `clear`, `get`, `set_physics`, `room_caption`, `asset_put`, `asset_list`,
    /// `play_sound`, `screenshot`, `rules_load`, `rules_unload`, `rules_list`, `window_help`,
    /// `window_show`, `window_patch`, `window_close`, `window_list`, `world_build`, `ui_screenshot`.
    #[serde(rename = "sys.op")]
    Op {
        #[ts(type = "number")]
        id: u64,
        op: String,
        #[ts(type = "Record<string, unknown>")]
        args: Value,
    },
    /// The agent sessions: after `sys.welcome`, and whenever the list or a `listening` changes.
    #[serde(rename = "acp.agents")]
    Agents {
        #[ts(type = "number")]
        count: usize,
        agents: Vec<AgentInfo>,
    },
    #[serde(rename = "acp.chat_history")]
    ChatHistory { messages: Vec<ChatMessage> },
    /// A new line, or one that changed (same `id`).
    #[serde(rename = "acp.convo_message")]
    ConvoMessage { message: ChatMessage },
    /// A turn of the hosted agent ended with an answer, which is in the chat's lines.
    #[serde(rename = "acp.convo_reply")]
    ConvoReply {
        convo: String,
        agent: AgentRef,
        text: String,
    },
    #[serde(rename = "acp.providers")]
    Providers {
        active: Option<String>,
        providers: Vec<ProviderInfo>,
    },
    #[serde(rename = "acp.agent")]
    Agent { agent: HostedAgent },
    /// A piece of the answer in `turn`; with `done`, the whole of it.
    #[serde(rename = "acp.reply")]
    Reply {
        #[ts(type = "number")]
        turn: u64,
        text: String,
        done: bool,
        /// Thinking aloud: show dimly, do not keep.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(optional, as = "Option<bool>")]
        thought: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        stop: Option<String>,
    },
    /// What a conversation of the hosted agent thought and did, for the player's own window of it.
    /// Sent for every open conversation, in front or not. With `reset`, all there is of it.
    #[serde(rename = "acp.trace")]
    Trace {
        convo: String,
        entries: Vec<TraceEntry>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(optional, as = "Option<bool>")]
        reset: bool,
    },
    #[serde(rename = "acp.sessions")]
    Sessions {
        sessions: Vec<SessionRow>,
        current: Option<String>,
        can: bool,
        open: Vec<OpenConvo>,
        front: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        archived: Option<Vec<SessionRow>>,
    },
    #[serde(rename = "ui.change")]
    UiChange { change: Option<Change> },
    /// The panel and its state. Without `panel` the state alone changed.
    #[serde(rename = "ui.panel")]
    UiPanel {
        #[ts(type = "number")]
        revision: u64,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        #[ts(optional, type = "unknown")]
        panel: Option<Value>,
        #[ts(type = "Record<string, number | string | boolean>")]
        state: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        errors: Option<Vec<String>>,
    },
    #[serde(rename = "video.sources")]
    VideoSources {
        sources: Vec<crate::video::VideoSource>,
    },
    #[serde(rename = "video.offer")]
    VideoOffer { source_id: String, sdp: String },
    #[serde(rename = "video.state")]
    VideoState {
        source_id: String,
        state: crate::video::StreamState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        detail: Option<String>,
    },
    /// Answer to `link.fetch`.
    #[serde(rename = "link.result")]
    LinkResult {
        #[ts(type = "number")]
        id: u64,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        kind: Option<LinkContentKind>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        final_url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        body: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        truncated: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        error: Option<String>,
    },
}

/// A `panel` that is there stays `Some`, also when it is `null` (there is no panel).
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_panel_frame_tells_null_from_absent() {
        let none = json!({ "type": "ui.panel", "revision": 1, "panel": null, "state": {} });
        let state = json!({ "type": "ui.panel", "revision": 1, "state": {} });
        for frame in [none, state] {
            let read: BridgeMessage = serde_json::from_value(frame.clone()).unwrap();
            assert_eq!(serde_json::to_value(read).unwrap(), frame);
        }
    }

    #[test]
    fn frames_are_named_by_domain() {
        let hello = json!({ "type": "sys.hello", "protocol_version": 2, "client_kind": "web" });
        assert!(serde_json::from_value::<PageMessage>(hello).is_ok());
        let cancel = serde_json::to_value(PageMessage::Cancel {
            key: None,
            pause: false,
        })
        .unwrap();
        assert_eq!(cancel, json!({ "type": "acp.cancel" }));
        assert_eq!(
            serde_json::from_value::<PageMessage>(json!({ "type": "acp.cancel" })).unwrap(),
            PageMessage::Cancel {
                key: None,
                pause: false
            }
        );
        assert_eq!(
            serde_json::from_value::<PageMessage>(json!({ "type": "acp.restart" })).unwrap(),
            PageMessage::Restart { key: None }
        );
        assert_eq!(
            serde_json::from_value::<PageMessage>(
                json!({ "type": "acp.cancel", "key": "c2", "pause": true })
            )
            .unwrap(),
            PageMessage::Cancel {
                key: Some("c2".into()),
                pause: true
            }
        );
        assert_eq!(
            serde_json::from_value::<PageMessage>(json!({ "type": "acp.resume", "key": "c2" }))
                .unwrap(),
            PageMessage::Resume {
                key: Some("c2".into())
            }
        );
        let archive = json!({ "type": "acp.session_archive", "session": "s" });
        assert_eq!(
            serde_json::from_value::<PageMessage>(archive).unwrap(),
            PageMessage::SessionArchive {
                session: "s".into(),
                archived: true
            }
        );
    }
}
