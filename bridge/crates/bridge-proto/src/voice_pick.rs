//! The voice of a puppet, chosen by the player on the page: what the bridge can speak in, which
//! puppet has which voice, and a short sample of one. Agents choose with the `puppet_voice`
//! tool; this is the same choice, for the player.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// What there is to choose from, and what was chosen.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct VoiceState {
    /// A puppet can be given a voice of its own here, and a sample can be asked for.
    pub available: bool,
    /// The names the player listed (`tts.voices`), the usual one first if it has a name. Empty:
    /// none are listed.
    pub voices: Vec<String>,
    /// The voice of whoever has none of their own, if it has a name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub usual: Option<String>,
    /// The puppets that have a voice of their own, by id. Kept while the bridge runs.
    pub puppets: BTreeMap<String, String>,
    /// Why the last `voice.set` was not taken, in words for the player.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub problem: Option<String>,
}

/// The answer to `voice.sample`: the sound, or why there is none.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct VoiceSound {
    /// The `id` of the `voice.sample` it answers.
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub audio_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}
