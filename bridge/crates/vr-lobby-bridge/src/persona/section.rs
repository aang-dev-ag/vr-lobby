//! `[offers]` in config.toml: what this computer's owner is willing to lend to personas
//! (`docs/PERSONAS.md`).

use std::collections::HashSet;

use indexmap::IndexMap;
use serde::Deserialize;

use crate::acp::argv::split_command_line;
use crate::config::{Config, ConfigError, check_secret_ref, check_url, fail, short};
use crate::voice::{TtsSection, is_voice_name};

const MAX_OFFERS: usize = 16;
pub const MAX_TOOLS: usize = 64;

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentOfferSection {
    pub id: String,
    pub name: String,
    /// The `[[providers]]` entry that runs it.
    pub provider: String,
    pub models: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoiceOfferSection {
    pub id: String,
    pub name: String,
    pub voices: Option<Vec<String>>,
    /// Where it is made; without it, `[tts]`.
    pub tts: Option<TtsSection>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct McpOfferSection {
    pub id: String,
    pub name: String,
    pub url: Option<String>,
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: IndexMap<String, String>,
    pub secret_ref: Option<String>,
    pub tools: Option<Vec<String>>,
    /// Lent to the friend's persona, these are not asked about each time.
    #[serde(default)]
    pub unasked: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct OffersSection {
    pub agents: Vec<AgentOfferSection>,
    pub voices: Vec<VoiceOfferSection>,
    pub mcp: Vec<McpOfferSection>,
}

/// Short, as it becomes part of a tool's name.
fn is_offer_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 24
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

impl OffersSection {
    pub fn is_empty(&self) -> bool {
        self.agents.is_empty() && self.voices.is_empty() && self.mcp.is_empty()
    }

    pub(crate) fn check(&self, config: &Config) -> Result<(), ConfigError> {
        let head = |kind: &str,
                    i: usize,
                    id: &str,
                    name: &str,
                    seen: &mut HashSet<String>|
         -> Result<(), ConfigError> {
            if i >= MAX_OFFERS {
                return fail(format!("offers.{kind}"), format!("at most {MAX_OFFERS}"));
            }
            if !is_offer_id(id) || !seen.insert(id.to_owned()) {
                return fail(
                    format!("offers.{kind}[{i}].id"),
                    "must be 1 to 24 of a-z, 0-9 and -, and not used twice",
                );
            }
            if name.trim().is_empty() || name.len() > 80 || name.chars().any(char::is_control) {
                return fail(
                    format!("offers.{kind}[{i}].name"),
                    "must be 1 to 80 characters",
                );
            }
            Ok(())
        };
        let mut seen = HashSet::new();
        for (i, agent) in self.agents.iter().enumerate() {
            head("agents", i, &agent.id, &agent.name, &mut seen)?;
            if !config.providers.iter().any(|p| p.id == agent.provider) {
                return fail(
                    format!("offers.agents[{i}].provider"),
                    "there is no [[providers]] entry with this id",
                );
            }
            if agent.models.as_ref().is_some_and(|m| {
                m.len() > 256 || m.iter().any(|m| m.trim().is_empty() || m.len() > 160)
            }) {
                return fail(format!("offers.agents[{i}].models"), "model ids");
            }
        }
        seen.clear();
        for (i, voice) in self.voices.iter().enumerate() {
            head("voices", i, &voice.id, &voice.name, &mut seen)?;
            match &voice.tts {
                Some(tts) => tts.check()?,
                None if config.tts.is_none() => {
                    return fail(format!("offers.voices[{i}].tts"), "is needed without [tts]");
                }
                None => {}
            }
            if voice
                .voices
                .as_ref()
                .is_some_and(|v| v.len() > 64 || !v.iter().all(|v| is_voice_name(v)))
            {
                return fail(
                    format!("offers.voices[{i}].voices"),
                    "up to 64 names of letters, digits, \"-\" and \"_\"",
                );
            }
        }
        seen.clear();
        for (i, mcp) in self.mcp.iter().enumerate() {
            head("mcp", i, &mcp.id, &mcp.name, &mut seen)?;
            let key = |field: &str| format!("offers.mcp[{i}].{field}");
            match (&mcp.url, &mcp.command) {
                (Some(url), None) => check_url(&key("url"), url, &["http", "https"])?,
                (None, Some(command)) => {
                    split_command_line(command).or_else(|e| fail(key("command"), e))?;
                    if mcp.secret_ref.is_some() {
                        return fail(key("secret_ref"), "goes with url only; use env");
                    }
                }
                _ => return fail(key("url"), "give url or command"),
            }
            if let Some(reference) = &mcp.secret_ref {
                check_secret_ref(&key("secret_ref"), reference)?;
            }
            short(&key("command"), &mcp.command, 1000)?;
            if mcp.tools.as_ref().is_some_and(|t| t.len() > MAX_TOOLS) {
                return fail(key("tools"), format!("at most {MAX_TOOLS}"));
            }
        }
        Ok(())
    }
}
