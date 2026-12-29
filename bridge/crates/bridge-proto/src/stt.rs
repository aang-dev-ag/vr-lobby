//! `WS /v1/listen`: Deepgram's streaming protocol, the one the client speaks. Binary frames are
//! PCM16 little-endian mono at [`SAMPLE_RATE`]; text frames are these. Final results are joined;
//! a partial replaces the partial before it.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const SAMPLE_RATE: u32 = 16_000;

// There is no limit on how long a recording may be. A client keeps what it has recorded until the
// result marked `from_finalize` arrives: on an `Error`, or when the link drops, it sends the whole
// recording again on a new connection and discards what it had received for it.

/// Client → server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "type")]
pub enum ListenControl {
    /// Push-to-talk was let go: flush, and mark the last result `from_finalize`.
    Finalize,
    CloseStream,
    KeepAlive,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Alternative {
    pub transcript: String,
    #[serde(default)]
    pub confidence: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Channel {
    pub alternatives: Vec<Alternative>,
}

/// Server → client.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "type")]
pub enum ListenEvent {
    Results {
        #[serde(default)]
        start: f64,
        #[serde(default)]
        duration: f64,
        /// False: a partial that the next one replaces.
        is_final: bool,
        #[serde(default)]
        speech_final: bool,
        #[serde(default)]
        from_finalize: bool,
        channel: Channel,
    },
    Error {
        code: String,
        message: String,
    },
}

impl ListenEvent {
    pub fn transcript(
        text: impl Into<String>,
        is_final: bool,
        speech_final: bool,
        from_finalize: bool,
    ) -> Self {
        Self::Results {
            start: 0.0,
            duration: 0.0,
            is_final,
            speech_final,
            from_finalize,
            channel: Channel {
                alternatives: vec![Alternative {
                    transcript: text.into(),
                    confidence: 0.0,
                }],
            },
        }
    }
}
