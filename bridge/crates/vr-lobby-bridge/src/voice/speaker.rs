//! Turns words into sound with the backend of `[tts]`: an OpenAI-compatible server, a Wyoming
//! server, or a program. The bridge makes no speech of its own.

use std::collections::HashSet;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use vr_lobby_bridge_proto::discovery::TtsInfo;

use super::{TtsProtocol, TtsSection, is_voice_name, wav, wyoming};
use crate::acp::argv::split_command_line;
use crate::assets;
use crate::paths::Paths;
use crate::process;
use crate::secrets::{KeyStore, Secret, SecretRef, resolve};
use crate::text::clean_line;

/// How long one thing said may take to turn into sound.
const TIMEOUT: Duration = Duration::from_secs(30);
/// As much sound as the page takes for one thing said.
pub const MAX_VOICE_BYTES: usize = 4 * 1024 * 1024;
const MAX_LOG_BYTES: usize = 800;

/// A sound, and what kind it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sound {
    pub audio: Vec<u8>,
    pub mime: &'static str,
}

fn checked(mut audio: Vec<u8>) -> Result<Sound, String> {
    if audio.is_empty() {
        return Err("no sound came back".into());
    }
    if audio.len() > MAX_VOICE_BYTES {
        return Err(format!("more than {MAX_VOICE_BYTES} bytes of sound"));
    }
    match assets::sniff(&audio) {
        Some(mime @ ("audio/wav" | "audio/mpeg" | "audio/ogg")) => {
            wav::correct_lengths(&mut audio);
            Ok(Sound { audio, mime })
        }
        _ => Err("what came back is not a WAV, MP3 or Ogg sound".into()),
    }
}

enum Backend {
    Command {
        argv: Vec<String>,
        /// Variables that hold the bridge's secrets: the program does not get them.
        strip_env: Vec<String>,
    },
    Openai {
        url: String,
        model: Option<String>,
        key: Option<Secret>,
        http: reqwest::Client,
    },
    Wyoming {
        url: String,
    },
}

pub struct Speaker {
    backend: Backend,
    protocol: TtsProtocol,
    model: Option<String>,
    usual: Option<String>,
    voices: Option<Vec<String>>,
    about: String,
    /// One at a time: a speech model takes all the processor it can get.
    turn: Semaphore,
    closing: CancellationToken,
}

impl Speaker {
    /// `section` has been checked. `strip_env`: the variables that hold secrets.
    pub fn new(
        section: &TtsSection,
        strip_env: Vec<String>,
        paths: &Paths,
        keys: &dyn KeyStore,
    ) -> Result<Arc<Self>, String> {
        let url = section.url.clone().unwrap_or_default();
        let sent_to = || {
            url::Url::parse(&url)
                .map(|u| {
                    let host = u.host_str().unwrap_or_default();
                    let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
                    format!(
                        "what agents say is sent to {}://{host}{port} to be spoken",
                        u.scheme()
                    )
                })
                .map_err(|e| format!("tts.url: {e}"))
        };
        let (backend, about) = match section.protocol {
            TtsProtocol::Cmd => {
                let cmd = section.cmd.as_deref().unwrap_or_default();
                let argv = split_command_line(cmd).map_err(|e| format!("tts.cmd: {e}"))?;
                let program = argv.first().cloned().unwrap_or_default();
                let about = format!("what agents say is spoken by {program:?} on this computer");
                (Backend::Command { argv, strip_env }, about)
            }
            TtsProtocol::Wyoming => (Backend::Wyoming { url: url.clone() }, sent_to()?),
            TtsProtocol::Openai => {
                let key = match &section.secret_ref {
                    Some(reference) => {
                        let reference: SecretRef = reference
                            .parse()
                            .map_err(|e: String| format!("tts.secret_ref: {e}"))?;
                        let key = resolve(&reference, paths, keys)
                            .map_err(|e| format!("tts.secret_ref: {e}"))?;
                        Some(key)
                    }
                    None => None,
                };
                // Neither the words nor the key goes anywhere the player did not name.
                let http = crate::http_client()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .map_err(|e| format!("cannot set up HTTP: {e}"))?;
                let backend = Backend::Openai {
                    url: url.clone(),
                    model: section.model.clone(),
                    key,
                    http,
                };
                (backend, sent_to()?)
            }
        };
        // The usual voice is one of those to choose from.
        let voices = section.voices.clone().map(|mut voices| {
            if let Some(usual) = section.voice.as_ref().filter(|v| is_voice_name(v)) {
                voices.insert(0, usual.clone());
            }
            let mut seen = HashSet::new();
            voices.retain(|v| seen.insert(v.clone()));
            voices
        });
        Ok(Arc::new(Self {
            backend,
            protocol: section.protocol,
            model: section.model.clone(),
            usual: section.voice.clone(),
            voices,
            about,
            turn: Semaphore::new(1),
            closing: CancellationToken::new(),
        }))
    }

    pub fn about(&self) -> &str {
        &self.about
    }

    pub fn described(&self) -> TtsInfo {
        TtsInfo {
            protocol: self.protocol.name().into(),
            model: self.model.clone(),
            voices: self.voices.clone(),
        }
    }

    /// Whether a puppet can have a voice of its own: a server takes a name, a command only where
    /// it has `{voice}`.
    pub fn per_puppet(&self) -> bool {
        match &self.backend {
            Backend::Command { argv, .. } => argv.iter().any(|a| a.contains("{voice}")),
            Backend::Openai { .. } | Backend::Wyoming { .. } => true,
        }
    }

    /// The voices to choose from, or `None` where any name is tried.
    pub fn voices(&self) -> Option<&[String]> {
        self.voices.as_deref()
    }

    /// The voice of whoever has none of their own, if it has a name.
    pub fn usual(&self) -> Option<&str> {
        self.usual.as_deref()
    }

    /// Why `name` cannot be a puppet's voice, or `None` when it can.
    pub fn refuses(&self, name: &str) -> Option<String> {
        if !self.per_puppet() {
            return Some(
                "the player's voice program speaks with one voice only: its cmd has no {voice} in it"
                    .into(),
            );
        }
        if !is_voice_name(name) {
            return Some("a voice's name is 1 to 64 letters, digits, \"-\" and \"_\"".into());
        }
        match &self.voices {
            Some(all) if !all.iter().any(|v| v == name) => Some(format!(
                "there is no voice \"{name}\": the voices are {}",
                all.join(", ")
            )),
            _ => None,
        }
    }

    /// The voice for what another computer asks to have said in `name`. A server may know voices
    /// whose names are not of the plain kind; a program is given plain names only.
    pub fn requested<'a>(&'a self, name: Option<&'a str>) -> Result<Option<&'a str>, String> {
        let usual = self.usual();
        let Some(name) = name.filter(|n| !n.is_empty() && Some(*n) != usual) else {
            return Ok(usual);
        };
        if !self.per_puppet() {
            return Ok(usual);
        }
        let plain = matches!(self.backend, Backend::Command { .. }) || self.voices.is_some();
        match self.refuses(name) {
            Some(why) if plain => Err(why),
            _ if name.len() > 160 || name.chars().any(char::is_control) => {
                Err("that is no voice's name".into())
            }
            _ => Ok(Some(name)),
        }
    }

    /// Stops what runs and says nothing more.
    pub fn close(&self) {
        self.closing.cancel();
    }

    /// The sound of `words`, as they are, in `voice`; the backend's own where there is none.
    pub async fn synthesize(&self, words: &str, voice: Option<&str>) -> Result<Sound, String> {
        let work = async {
            let _turn = self.turn.acquire().await;
            tokio::time::timeout(TIMEOUT, self.make(words, voice))
                .await
                .unwrap_or_else(|_| Err("the time is up".into()))
        };
        tokio::select! {
            biased;
            () = self.closing.cancelled() => Err("cut off: the configuration was read again, or the bridge is stopping".into()),
            made = work => made,
        }
    }

    async fn make(&self, text: &str, voice: Option<&str>) -> Result<Sound, String> {
        match &self.backend {
            Backend::Command { argv, strip_env } => command(argv, strip_env, text, voice).await,
            Backend::Wyoming { url } => checked(wyoming::synthesize(url, text, voice).await?),
            Backend::Openai {
                url,
                model,
                key,
                http,
            } => {
                let mut body = json!({ "input": text, "response_format": "wav" });
                if let Some(model) = model {
                    body["model"] = json!(model);
                }
                if let Some(voice) = voice {
                    body["voice"] = json!(voice);
                }
                let mut request = http.post(url).json(&body);
                if let Some(key) = key {
                    request = request.bearer_auth(key.expose());
                }
                checked(answer(request).await?)
            }
        }
    }
}

/// The body of a successful answer, up to what the page takes.
async fn answer(request: reqwest::RequestBuilder) -> Result<Vec<u8>, String> {
    let response = request
        .send()
        .await
        .map_err(|e| format!("cannot reach the server: {}", e.without_url()))?;
    let status = response.status();
    let mut body = Vec::new();
    let mut chunks = response.bytes_stream();
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.map_err(|_| "the answer broke off".to_owned())?;
        body.extend_from_slice(&chunk);
        if body.len() > MAX_VOICE_BYTES {
            break;
        }
    }
    if !status.is_success() {
        // It says what was wrong: a voice or a model it does not have, say.
        let said = clean_line(&String::from_utf8_lossy(&body), 300);
        return Err(format!("the server answered {}: {said}", status.as_u16()));
    }
    Ok(body)
}

async fn command(
    argv: &[String],
    strip_env: &[String],
    text: &str,
    voice: Option<&str>,
) -> Result<Sound, String> {
    let io = |e: std::io::Error| format!("cannot keep the sound: {e}");
    let mut builder = tempfile::Builder::new();
    builder.prefix("lobby-voice-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let dir = builder.tempdir().map_err(io)?;
    let file = dir.path().join("voice.wav");
    let path = file.to_string_lossy();

    let [program, args @ ..] = argv else {
        return Err("there is no command".into());
    };
    let mut command = Command::new(program);
    command
        .args(args.iter().map(|a| {
            // The voice first: a path may hold anything.
            a.replace("{voice}", voice.unwrap_or_default())
                .replace("{file}", &path)
        }))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    for name in strip_env {
        command.env_remove(name);
    }
    process::prepare(&mut command);
    let mut child = command
        .spawn()
        .map_err(|e| format!("could not start \"{program}\": {e}"))?;
    // Ends what it started as well, when this is dropped.
    let tree = process::Tree::of(&child);
    let (Some(mut input), Some(mut errors)) = (child.stdin.take(), child.stderr.take()) else {
        return Err("the program has no input".into());
    };
    let line = format!("{text}\n");
    let say = async move {
        // A program that does not read its input is judged by the file it writes.
        let _ = input.write_all(line.as_bytes()).await;
    };
    let complained = async {
        let mut tail = Vec::new();
        let mut buffer = [0; 4096];
        while let Ok(n @ 1..) = errors.read(&mut buffer).await {
            tail.extend_from_slice(&buffer[..n]);
            tail.drain(..tail.len().saturating_sub(MAX_LOG_BYTES));
        }
        tail
    };
    let ((), complained, status) = tokio::join!(say, complained, child.wait());
    drop(tree);
    let status = status.map_err(|e| format!("the command was lost: {e}"))?;
    if !status.success() {
        // Debug form: it is a program's output, on its way to a terminal.
        let said = String::from_utf8_lossy(&complained);
        tracing::info!(said = ?said.trim(), "voice command");
        return Err(format!("the command ended with {status}"));
    }
    let size = tokio::fs::metadata(&file)
        .await
        .map_err(|_| "the command wrote no file at {file}".to_owned())?
        .len();
    if size > MAX_VOICE_BYTES as u64 {
        return Err(format!("more than {MAX_VOICE_BYTES} bytes of sound"));
    }
    checked(tokio::fs::read(&file).await.map_err(io)?)
}
