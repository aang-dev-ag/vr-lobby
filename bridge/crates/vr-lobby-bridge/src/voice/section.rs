//! `[tts]` in config.toml. It is here and not in `config.rs` for that file's length.

use serde::Deserialize;

use super::is_voice_name;
use crate::acp::argv::split_command_line;
use crate::config::{ConfigError, check_secret_ref, check_url, fail, short};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TtsProtocol {
    Openai,
    Wyoming,
    Cmd,
}

impl TtsProtocol {
    pub fn name(self) -> &'static str {
        match self {
            Self::Openai => "openai",
            Self::Wyoming => "wyoming",
            Self::Cmd => "cmd",
        }
    }
}

/// So many voices can be named in `tts.voices`.
const MAX_VOICES: usize = 64;

/// The agents' voice. Without it, what they say is only written.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TtsSection {
    pub protocol: TtsProtocol,
    /// `openai`: `http[s]://…/v1/audio/speech`. `wyoming`: `tcp://host:port`.
    pub url: Option<String>,
    /// For `cmd`: a command line with `{file}` where the sound is to be written, and optionally
    /// `{voice}`. The text arrives on its standard input.
    pub cmd: Option<String>,
    pub secret_ref: Option<String>,
    pub model: Option<String>,
    /// The voice of whoever has none of their own.
    pub voice: Option<String>,
    /// The voices a puppet can be given. Without it, any name is tried.
    pub voices: Option<Vec<String>>,
}

impl TtsSection {
    pub(crate) fn check(&self) -> Result<(), ConfigError> {
        let protocol = self.protocol.name();
        // Whether a voice can be named to the backend.
        let takes_voice = if self.protocol == TtsProtocol::Cmd {
            let Some(cmd) = &self.cmd else {
                return fail("tts.cmd", "is needed for protocol = \"cmd\"");
            };
            let argv = split_command_line(cmd).or_else(|e| fail("tts.cmd", e))?;
            if !argv.iter().skip(1).any(|a| a.contains("{file}")) {
                return fail("tts.cmd", "needs {file} where the sound is to be written");
            }
            if self.url.is_some() {
                return fail("tts.url", "does not go with protocol = \"cmd\"");
            }
            argv.iter().any(|a| a.contains("{voice}"))
        } else {
            let Some(url) = &self.url else {
                return fail(
                    "tts.url",
                    format!("is needed for protocol = \"{protocol}\""),
                );
            };
            if self.cmd.is_some() {
                return fail("tts.cmd", "goes with protocol = \"cmd\" only");
            }
            if self.protocol == TtsProtocol::Wyoming {
                check_url("tts.url", url, &["tcp"])?;
                if url::Url::parse(url).is_ok_and(|u| u.port().is_none()) {
                    return fail("tts.url", "needs a port, like tcp://127.0.0.1:10200");
                }
            } else {
                check_url("tts.url", url, &["http", "https"])?;
            }
            true
        };
        if self.protocol != TtsProtocol::Openai {
            if self.secret_ref.is_some() {
                return fail("tts.secret_ref", "goes with protocol = \"openai\" only");
            }
            if self.model.is_some() {
                return fail("tts.model", "goes with protocol = \"openai\" only");
            }
        }
        if !takes_voice && (self.voice.is_some() || self.voices.is_some()) {
            return fail("tts.voice", "needs {voice} in cmd");
        }
        if takes_voice && self.protocol == TtsProtocol::Cmd && self.voice.is_none() {
            return fail(
                "tts.voice",
                "is needed with {voice} in cmd: the voice of those without one of their own",
            );
        }
        if let Some(voices) = &self.voices
            && (voices.is_empty()
                || voices.len() > MAX_VOICES
                || !voices.iter().all(|v| is_voice_name(v)))
        {
            return fail(
                "tts.voices",
                "1 to 64 names of letters, digits, \"-\" and \"_\"",
            );
        }
        if let Some(reference) = &self.secret_ref {
            check_secret_ref("tts.secret_ref", reference)?;
        }
        short("tts.model", &self.model, 160)?;
        short("tts.voice", &self.voice, 160)
    }
}
