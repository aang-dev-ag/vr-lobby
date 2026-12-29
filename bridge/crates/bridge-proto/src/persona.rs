//! Personas (`docs/PERSONAS.md`): what an owner's bridge offers, the recipe the players share and
//! the owner's approvals. No command, environment variable or secret is part of any of these.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct AgentOffer {
    pub id: String,
    pub name: String,
    /// Model ids a persona may name; empty: only the agent's usual one.
    pub models: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct VoiceOffer {
    pub id: String,
    pub name: String,
    /// Voice names; empty: only the usual one.
    pub voices: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ToolOffer {
    pub name: String,
    pub description: String,
    #[ts(type = "unknown")]
    pub input_schema: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct McpOffer {
    pub id: String,
    pub name: String,
    pub tools: Vec<ToolOffer>,
    /// Why its tools could not be listed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}

/// A group of the room's own tools a persona may have.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ToolGroup {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Offers {
    pub agents: Vec<AgentOffer>,
    pub voices: Vec<VoiceOffer>,
    pub mcp: Vec<McpOffer>,
    pub room_tools: Vec<ToolGroup>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct AgentPick {
    /// The person key id of whoever offers it.
    pub owner: String,
    pub offer: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct VoicePick {
    pub owner: String,
    pub offer: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub voice: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct McpPick {
    pub owner: String,
    pub offer: String,
    pub tools: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Persona {
    pub id: String,
    /// Raised by every edit; the higher one wins between the players' copies.
    #[ts(type = "number")]
    pub rev: u64,
    pub name: String,
    pub instructions: String,
    pub agent: AgentPick,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub voice: Option<VoicePick>,
    /// Ids of [`ToolGroup`]s.
    pub room_tools: Vec<String>,
    pub mcp: Vec<McpPick>,
    /// The bridge answers its agent's permission questions itself (`allow_once`), for whoever may
    /// talk to it. Part of what its owner approves.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub auto_approve: bool,
}

/// The other player, as the page has made them prove it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Person {
    pub key: String,
    pub name: String,
}

/// One yes of this bridge's owner.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Grant {
    pub persona_id: String,
    pub persona_name: String,
    /// The revision it was given for.
    #[ts(type = "number")]
    pub rev: u64,
    pub digest: String,
    /// A person key id, or `self`.
    pub peer: String,
    pub peer_name: String,
    /// Forgotten when the session ends.
    pub session: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum PromptKind {
    /// Allow a persona.
    Persona,
    /// Allow one call of a borrowed tool.
    Call,
}

/// What the owner is asked, in words made by their own bridge.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Prompt {
    #[ts(type = "number")]
    pub id: u64,
    pub kind: PromptKind,
    pub title: String,
    pub lines: Vec<String>,
    /// The persona's instructions in full, or the call's arguments.
    pub detail: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct RunningPersona {
    pub id: String,
    pub name: String,
    #[ts(type = "number")]
    pub rev: u64,
    /// The `key` of the hosted agent's conversation it is, once that is open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub convo: Option<String>,
}

/// Something of the other owner's that a persona uses.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LendCall {
    Speak {
        offer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        voice: Option<String>,
        text: String,
    },
    Tool {
        offer: String,
        tool: String,
        #[ts(type = "unknown")]
        args: Value,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Lent {
    pub req: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub audio_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}
