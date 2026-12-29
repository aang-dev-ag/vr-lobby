//! Forwarded video sources, named in the `video.*` frames of `/v2/page`.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum StreamState {
    Idle,
    Starting,
    Live,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct VideoSource {
    pub id: String,
    pub label: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub state: StreamState,
    /// Whether `video.pointer` moves the mouse of the computer that is shown.
    pub pointer: bool,
    /// Whether the source's sound comes with its picture, for a client that asks for it.
    #[serde(default)]
    pub audio: bool,
}

/// What `video.pointer` does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum PointerAction {
    Move,
    Down,
    Up,
    Scroll,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum PointerButton {
    Left,
    Right,
    Middle,
}
