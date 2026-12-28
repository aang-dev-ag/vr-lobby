//! Core constants, types, and sandbox traits for Agent World rule sets.
//!
//! Matches `web/src/world/rules/types.ts`.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const RULES_MAX_SETS: usize = 8;
pub const RULES_MAX_RULES: usize = 64;
pub const RULES_MAX_VARS: usize = 64;
/// Maximum character count of a string variable.
pub const RULES_MAX_VAR_CHARS: usize = 200;
pub const RULES_MAX_CONDITIONS: usize = 8;
pub const RULES_MAX_ACTIONS: usize = 16;
/// Maximum UTF-8 byte length of a script, and of a table serialized as JSON.
pub const RULES_MAX_SOURCE_BYTES: usize = 65_536;
pub const RULES_MIN_TIMER_S: f64 = 0.1;
pub const RULES_MAX_TIMER_S: f64 = 86_400.0;
pub const RULES_LOG_LINES: usize = 100;
pub const RULES_LOG_LINE_CHARS: usize = 500;
/// Lines `list` exposes; older lines stay in the ring buffer for snapshots.
pub const RULES_LIST_LOG_LINES: usize = 30;
/// Maximum store/world calls a single rule set may make per second.
pub const RULES_CALLS_PER_SEC: u32 = 200;
/// Maximum cascading event depth triggered by rules within a single frame.
pub const RULES_MAX_CASCADE: usize = 8;
/// Maximum frequency of script `tick` callbacks and pose refreshes.
pub const RULES_TICK_HZ: u32 = 30;
/// Unresponsive scripts are killed after this duration (ms).
pub const RULES_WATCHDOG_MS: u64 = 2000;
pub const RULES_MAX_ERRORS_IN_A_ROW: u32 = 20;
/// Maximum character length of a `say` caption from a rule set.
pub const SAY_MAX_CHARS: usize = 500;

/// Event name notifying the peer that a rule set started or stopped: `data: { name, on }`.
pub const RULES_EVENT: &str = "rules";
/// From the client running a copy of the peer's shared script, back to its home side: the copy
/// runs, or has stopped here (stopped by the player or failed). `data: { name, load, on, reason? }`.
pub const RULES_COPY_EVENT: &str = "rules-copy";

/// Scalar value stored in rule set variables.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RuleScalar {
    Bool(bool),
    Number(f64),
    String(String),
}

impl RuleScalar {
    pub fn as_number(&self) -> Option<f64> {
        match self {
            Self::Number(n) => Some(*n),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }
}

impl From<bool> for RuleScalar {
    fn from(v: bool) -> Self {
        Self::Bool(v)
    }
}

impl From<f64> for RuleScalar {
    fn from(v: f64) -> Self {
        Self::Number(v)
    }
}

impl From<i32> for RuleScalar {
    fn from(v: i32) -> Self {
        Self::Number(v as f64)
    }
}

impl From<String> for RuleScalar {
    fn from(v: String) -> Self {
        Self::String(v)
    }
}

impl From<&str> for RuleScalar {
    fn from(v: &str) -> Self {
        Self::String(v.to_string())
    }
}

pub type RuleVars = BTreeMap<String, RuleScalar>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleSetKind {
    Table,
    Script,
}

/// `Stopped`: halted by the player or replaced/unloaded.
/// `Error`: halted automatically (syntax error, watchdog, error streak); see `reason`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleSetState {
    Running,
    Stopped,
    Error,
}

/// Of a shared script, what its home knows of the copy on the peer's client. `None`: no peer is
/// ready, or their client has not said that it runs (it may be too old to know shared scripts).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FriendCopyState {
    None,
    Running,
    Stopped,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RuleSetInfo {
    pub name: String,
    pub kind: RuleSetKind,
    pub state: RuleSetState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub vars: RuleVars,
    /// Oldest first, each prefixed with elapsed seconds since the set was loaded.
    pub log: Vec<String>,
    /// Only set on a shared home script.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub friend_copy: Option<FriendCopyState>,
}

/// Arguments sent by an agent or HTTP client to `rules_load`.
/// Kept as raw JSON `Value` fields so validation reports exact actionable errors.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct RulesLoadArgs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vars: Option<Value>,
    /// Scripts only: the peer's client runs a copy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared: Option<Value>,
}

impl RulesLoadArgs {
    /// Parses a JSON object into `RulesLoadArgs`, preserving explicit `null` values as `Some(Value::Null)`
    /// so validation catches them identically to JavaScript.
    pub fn from_json(value: &Value) -> Result<Self, RuleError> {
        let Some(obj) = value.as_object() else {
            return Err(RuleError::invalid("args: must be an object"));
        };
        Ok(Self {
            name: obj.get("name").cloned(),
            rules: obj.get("rules").cloned(),
            script: obj.get("script").cloned(),
            vars: obj.get("vars").cloned(),
            shared: obj.get("shared").cloned(),
        })
    }
}

/// Structured error returned by rule parsing, execution, and `RulesWorldBridge` calls.
/// Matches `WorldError` codes (`invalid`, `exists`, `not_found`, `limit`, `unavailable`, `internal`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleError {
    pub code: String,
    pub message: String,
}

impl RuleError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("not_found", message)
    }

    pub fn exists(message: impl Into<String>) -> Self {
        Self::new("exists", message)
    }

    pub fn limit(message: impl Into<String>) -> Self {
        Self::new("limit", message)
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new("unavailable", message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("internal", message)
    }
}

impl fmt::Display for RuleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for RuleError {}

/// Serialized representation of one rule set for live reload / restart.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SavedRuleSet {
    pub name: String,
    pub kind: RuleSetKind,
    pub state: RuleSetState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    pub first_vars: RuleVars,
    pub vars: RuleVars,
    pub poses: Vec<(String, [f32; 3], [f32; 4])>,
    pub log: Vec<String>,
    /// Milliseconds since the set was originally loaded.
    pub age_ms: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared: Option<bool>,
}

/// Serialized representation of a copy of the peer's shared script running on this client.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SavedCopy {
    pub name: String,
    pub load: u32,
    pub state: RuleSetState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub script: String,
    pub first_vars: RuleVars,
    pub vars: RuleVars,
    pub log: Vec<String>,
    /// Milliseconds since the copy was started.
    pub age_ms: f64,
}

/// Plain snapshot of all local rule sets, peer rule-set names, and copies of peer shared scripts.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct RulesSnapshot {
    pub sets: Vec<SavedRuleSet>,
    pub friend: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub copies: Vec<SavedCopy>,
}

/// Running script handle isolated from the host. JSON strings travel in both directions.
pub trait Sandbox: Send {
    fn post(&self, text: String);
    /// Immediately stops the script. No further callbacks are delivered after this returns.
    fn close(&self);
}

/// Messages emitted asynchronously from a `Sandbox` back to `RulesHost`.
pub trait SandboxEvents: Send + Sync {
    fn message(&self, text: String);
    /// The script failed to start, raised an uncaught runtime failure, or was killed.
    fn failed(&self, reason: String);
}

/// Factory that creates a `Sandbox` for a wrapped worker program string.
pub type SandboxFactory =
    Arc<dyn Fn(String, Arc<dyn SandboxEvents>) -> Result<Box<dyn Sandbox>, RuleError> + Send + Sync>;
