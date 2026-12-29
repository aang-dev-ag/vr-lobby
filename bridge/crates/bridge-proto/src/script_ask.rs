//! The question a bridge asks its own player before a script that is not sandboxed and did not
//! come from this computer may run, and the player's answer. Every word of it is made by the
//! bridge from what it knows itself; nothing in it is text that the script or its pack wrote,
//! but for the names of its file and folder, which the bridge holds to a few plain characters.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// One script that waits for the player's word.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ScriptPrompt {
    /// Made by the bridge for this question on this connection, at random. The answer names it,
    /// and it is used once.
    pub id: String,
    /// The file as the owner knows it: `extensions/shared/tidy.lua`.
    pub name: String,
    /// The extension it belongs to.
    pub extension: String,
    /// Where it came from, in the bridge's words.
    pub origin: String,
    /// The language it is in, which is also the runtime that would run it.
    pub runtime: String,
    /// SHA-256 of its text, in hex. The answer names it too.
    pub hash: String,
    /// How many more wait behind this one.
    pub waiting: u32,
}

/// What the player chose.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ScriptAnswer {
    /// [`ScriptPrompt::id`] of the question that was shown.
    pub id: String,
    /// [`ScriptPrompt::hash`] and [`ScriptPrompt::runtime`] as they were shown: the answer is
    /// for that text in that language, and for nothing else.
    pub hash: String,
    pub runtime: String,
    /// Run it from now on, or do not run it.
    pub run: bool,
}
