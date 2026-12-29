//! What the page is shown of the bridge's configuration, and what it may change of it
//! (protocol/bridge-v2.md §3). The bridge words all of it, so a page shows settings added later.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Something to read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct BridgeFact {
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct SettingOption {
    pub value: String,
    pub name: String,
}

/// Something the player may change, to one of its `options`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct BridgeSetting {
    pub key: String,
    pub label: String,
    /// The `value` of the option in effect.
    pub value: String,
    pub options: Vec<SettingOption>,
}
