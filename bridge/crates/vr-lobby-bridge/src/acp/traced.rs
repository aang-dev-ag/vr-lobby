//! What a host tells of an agent's thoughts and deeds, for the player to look into
//! (`HostEvent::Trace`).

use serde_json::Value;
use vr_lobby_bridge_proto::v2_page::TraceKind;

/// A thought or a deed of the agent.
#[derive(Debug, Clone, PartialEq)]
pub struct Traced {
    pub kind: TraceKind,
    pub text: String,
    /// The turn it is of: a thought goes on only within one.
    pub turn: u64,
    /// The tool call it is about: news of the same one takes its place.
    pub tool: Option<String>,
}

impl Traced {
    pub fn thought(turn: u64, text: String) -> Self {
        Self {
            kind: TraceKind::Thought,
            text,
            turn,
            tool: None,
        }
    }

    pub fn note(turn: u64, text: String) -> Self {
        Self {
            kind: TraceKind::Note,
            text,
            turn,
            tool: None,
        }
    }

    /// Of a `tool_call` or `tool_call_update`: what it is called, and how it ended. An update
    /// may say only the one.
    pub(super) fn tool(turn: u64, id: &str, title: &str, update: &Value) -> Self {
        let status = update["status"].as_str();
        let text = match status {
            Some(status @ ("completed" | "failed")) if !title.is_empty() => {
                format!("{title} · {status}")
            }
            Some(status @ ("completed" | "failed")) => format!("· {status}"),
            _ => title.to_owned(),
        };
        Self {
            kind: if status == Some("failed") {
                TraceKind::Error
            } else {
                TraceKind::Tool
            },
            text,
            turn,
            tool: (!id.is_empty()).then(|| id.to_owned()),
        }
    }
}
