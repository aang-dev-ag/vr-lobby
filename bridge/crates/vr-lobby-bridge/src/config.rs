//! `config.toml`: the one configuration of a node or an endpoint. It holds no secret, only the
//! names of where secrets are. Every refusal names the setting by its dotted key.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::PathBuf;

use indexmap::IndexMap;
use serde::Deserialize;
use vr_lobby_bridge_proto::{DEFAULT_ENDPOINT_PORT, DEFAULT_NODE_PORT, MAX_AGENT_NAME_CHARS};

use crate::acp::argv::split_command_line;
use crate::acp::catalog::{Isolation, catalog_agent, load_overrides, resolve_agent};
use crate::acp::modes::is_auto_mode;
use crate::endpoint::resolver::parse_bind;
use crate::paths::Paths;
pub use crate::persona::OffersSection;
use crate::secrets::SecretRef;
use crate::security::{DEFAULT_PAGES, Page, parse_page};
use crate::text::clean_line;
pub use crate::voice::section::{TtsProtocol, TtsSection};

pub const MAX_CONFIG_BYTES: usize = 256 * 1024;
/// Folders of the player's the hosted agent may be given beside its workspace.
pub const MAX_PROJECTS: usize = 4;
pub const MAX_PROVIDERS: usize = 32;
const MAX_MODEL_FILTER: usize = 256;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    #[default]
    Node,
    Endpoint,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct NodeSection {
    pub bind: String,
    /// Lobby pages that may connect, beside the local dev servers.
    pub origins: Vec<String>,
    /// Lets a client without an `Origin` header (the Steam Frame client) connect with the token.
    pub allow_native_client: bool,
    pub tls_cert: String,
    pub tls_key: String,
    /// Folders the hosted agent may work in beside its workspace.
    pub projects: Vec<String>,
    /// After so long without a turn, a conversation in the background gives up its process.
    pub slot_idle_timeout_min: u64,
    /// Where the hosted agent works; default `<config dir>/workspace`.
    pub workspace: String,
    /// The hosted agent is allowed what it asks for, without the player being asked. The
    /// player's switch in the lobby writes it here.
    pub auto_approve: bool,
}

impl Default for NodeSection {
    fn default() -> Self {
        Self {
            bind: format!("127.0.0.1:{DEFAULT_NODE_PORT}"),
            origins: Vec::new(),
            allow_native_client: false,
            tls_cert: String::new(),
            tls_key: String::new(),
            projects: Vec::new(),
            slot_idle_timeout_min: 30,
            workspace: String::new(),
            auto_approve: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct TraySection {
    pub auto_reload_config: bool,
    /// Whether releases are looked for by itself, at start and then regularly.
    pub check_updates_on_start: bool,
    /// Whether a newer release found that way is installed by itself once nothing uses the
    /// bridge.
    pub auto_update: bool,
}

impl Default for TraySection {
    fn default() -> Self {
        Self {
            auto_reload_config: false,
            check_updates_on_start: true,
            auto_update: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SttProtocol {
    Deepgram,
    OpenaiRealtime,
    OpenaiBatch,
    Wyoming,
    Cmd,
}

impl SttProtocol {
    pub fn name(self) -> &'static str {
        match self {
            Self::Deepgram => "deepgram",
            Self::OpenaiRealtime => "openai-realtime",
            Self::OpenaiBatch => "openai-batch",
            Self::Wyoming => "wyoming",
            Self::Cmd => "cmd",
        }
    }
}

/// The dialect of the OpenAI Realtime protocol a server speaks.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RealtimeDialect {
    #[default]
    Ga,
    Beta,
    Vllm,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SttSection {
    pub protocol: SttProtocol,
    pub url: Option<String>,
    /// For `cmd`: a command line with `{file}` where the WAV goes.
    pub cmd: Option<String>,
    pub secret_ref: Option<String>,
    pub model: Option<String>,
    pub language: Option<String>,
    #[serde(default)]
    pub dialect: RealtimeDialect,
    /// What the backend wants; audio is resampled from 16 kHz. Default: 24000 for OpenAI's own
    /// realtime service, 16000 elsewhere.
    pub sample_rate: Option<u32>,
    /// `openai-batch`: show text while the player speaks, by sending what was said so far again
    /// and again. Default: only when the server is on this computer, where that costs nothing.
    pub partials: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderSection {
    pub id: String,
    pub name: Option<String>,
    /// A catalog name or a launch command: the bridge starts it.
    pub command: Option<String>,
    /// `ws://host:47820` of a `vr-lobby-bridge endpoint`.
    pub endpoint: Option<String>,
    /// A server that speaks ACP over HTTP or WebSocket.
    pub url: Option<String>,
    /// With `endpoint`: the id of the agent there.
    pub agent: Option<String>,
    pub secret_ref: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// Model ids to offer in VR, in this order.
    pub models: Option<Vec<String>>,
    /// The mode of the agent in which it asks, when the player chooses it.
    pub mode: Option<String>,
    pub ask_mode: Option<String>,
    #[serde(default)]
    pub auto_modes: Vec<String>,
    #[serde(default)]
    pub allow_auto_mode: bool,
    /// Also ask before the room's tools are used.
    #[serde(default)]
    pub ask_tools: bool,
    #[serde(default)]
    pub env: IndexMap<String, String>,
    /// Reserved (IDEA-19). Only `none` today.
    pub sandbox: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VideoMode {
    #[default]
    Webrtc,
    Webcodecs,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    #[default]
    Moonlight,
    Relay,
}

fn d1920() -> u32 {
    1920
}
fn d1080() -> u32 {
    1080
}
fn d60() -> u32 {
    60
}
fn d20000() -> u32 {
    20_000
}
fn yes() -> bool {
    true
}

fn desktop() -> String {
    "Desktop".into()
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VideoSourceSection {
    pub id: String,
    pub label: Option<String>,
    #[serde(default)]
    pub kind: SourceKind,
    pub host: String,
    #[serde(default = "d1920")]
    pub width: u32,
    #[serde(default = "d1080")]
    pub height: u32,
    #[serde(default = "d60")]
    pub fps: u32,
    #[serde(default = "d20000")]
    pub bitrate_kbps: u32,
    #[serde(default = "desktop")]
    pub app: String,
    /// Whether the player's clicks on the picture reach that computer; false: to be seen only.
    #[serde(default = "yes")]
    pub control: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct VideoSection {
    pub default_mode: VideoMode,
    pub playout_delay_hint_ms: u32,
    pub sources: Vec<VideoSourceSection>,
}

/// Static switches (IDEA-06).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Features {
    pub video_forwarder: bool,
    pub claude_desktop_handoff: bool,
    pub t3_orchestrator: bool,
    pub eye_tracking_osc: bool,
}

impl Default for Features {
    fn default() -> Self {
        Self {
            video_forwarder: true,
            claude_desktop_handoff: false,
            t3_orchestrator: false,
            eye_tracking_osc: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct EndpointSection {
    /// `host:port`, `interface:<name>:port` or `tailscale:port`.
    pub bind: String,
    pub name: String,
    pub mdns: bool,
    pub secret_ref: String,
    pub tls_cert: String,
    pub tls_key: String,
    /// Put before `PATH` when an agent is looked for and started.
    pub extra_path: Vec<String>,
}

impl Default for EndpointSection {
    fn default() -> Self {
        Self {
            bind: format!("0.0.0.0:{DEFAULT_ENDPOINT_PORT}"),
            name: String::new(),
            mdns: true,
            secret_ref: "keyring:endpoint_token".into(),
            tls_cert: String::new(),
            tls_key: String::new(),
            extra_path: Vec::new(),
        }
    }
}

/// Where the shared pack comes from ([`crate::ext::pack`]).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PackSource {
    /// Fetched from the site the lobby page is published on.
    #[default]
    Site,
    /// None: only what is built in and the files of this computer.
    Builtin,
}

/// `[pack]`: the extensions that are published with the lobby page for both players.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PackSection {
    pub source: PackSource,
    /// Use only the pack whose fingerprint begins like this (`config check` shows it).
    pub pin: String,
    /// Where it is published, instead of the address built into the bridge.
    pub url: String,
}

impl PackSection {
    fn check(&self) -> Result<(), ConfigError> {
        let hex = |c: char| c.is_ascii_hexdigit();
        if !self.pin.is_empty()
            && !((8..=64).contains(&self.pin.len()) && self.pin.chars().all(hex))
        {
            return fail(
                "pack.pin",
                "is the beginning of a pack's fingerprint: 8 to 64 of 0-9 and a-f",
            );
        }
        if !self.url.is_empty() {
            crate::ext::pack::fetch::base_of(&self.url)
                .or_else(|why| fail("pack.url", why.trim_start_matches("[pack] url ")))?;
        }
        Ok(())
    }
}

/// An MCP server of the endpoint's own that an agent gets beside the bridge's.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtraMcp {
    pub name: String,
    pub url: Option<String>,
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentSection {
    pub id: String,
    pub name: Option<String>,
    pub catalog: Option<String>,
    pub command: Option<String>,
    /// Finds a versioned install: the newest match of the program's path wins.
    pub command_glob: Option<String>,
    pub ask_mode: Option<String>,
    #[serde(default)]
    pub auto_modes: Vec<String>,
    #[serde(default)]
    pub env: IndexMap<String, String>,
    #[serde(default)]
    pub extra_mcp: Vec<ExtraMcp>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub schema_version: u32,
    pub role: Role,
    pub default_provider: Option<String>,
    pub node: NodeSection,
    pub tray: TraySection,
    pub stt: Option<SttSection>,
    pub tts: Option<TtsSection>,
    pub providers: Vec<ProviderSection>,
    pub video: VideoSection,
    pub features: Features,
    pub endpoint: EndpointSection,
    pub agents: Vec<AgentSection>,
    /// What may be lent to personas.
    pub offers: OffersSection,
    /// The shared pack.
    pub pack: PackSection,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct ConfigError(pub String);

pub(crate) fn fail<T>(
    key: impl std::fmt::Display,
    why: impl std::fmt::Display,
) -> Result<T, ConfigError> {
    Err(ConfigError(format!("{key}: {why}")))
}

fn is_slug(id: &str) -> bool {
    let mut chars = id.chars();
    id.len() <= 32
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

const SLUG: &str = "must be 1 to 32 of a-z, 0-9, _ and -, starting with a letter or digit";

pub(crate) fn check_url(key: &str, value: &str, schemes: &[&str]) -> Result<(), ConfigError> {
    match url::Url::parse(value) {
        Ok(url) if schemes.contains(&url.scheme()) && url.has_host() => {
            if url.password().is_some() || !url.username().is_empty() {
                return fail(key, "must not contain a user or password; use secret_ref");
            }
            Ok(())
        }
        Ok(_) => fail(
            key,
            format!("must start with {}", schemes.join(":// or ") + "://"),
        ),
        Err(_) => fail(
            key,
            format!("is not an address: \"{}\"", clean_line(value, 80)),
        ),
    }
}

pub(crate) fn check_secret_ref(key: &str, value: &str) -> Result<(), ConfigError> {
    value
        .parse::<SecretRef>()
        .map(drop)
        .or_else(|why| fail(key, why))
}

pub(crate) fn short(key: &str, value: &Option<String>, max: usize) -> Result<(), ConfigError> {
    match value {
        Some(v) if v.trim().is_empty() || v.len() > max => {
            fail(key, format!("must be 1 to {max} characters"))
        }
        _ => Ok(()),
    }
}

impl Config {
    /// Reads `config.toml` of `paths`; without the file, the defaults.
    pub fn load(paths: &Paths) -> Result<Self, ConfigError> {
        // Before the configuration is checked, which may name an agent of the owner's catalog.
        load_overrides(&paths.overrides().join(crate::overrides::AGENTS_FILE));
        let file = paths.config();
        let text = match std::fs::read_to_string(&file) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Self {
                    schema_version: 1,
                    ..Self::default()
                });
            }
            Err(e) => return fail(file.display(), format!("cannot be read: {e}")),
        };
        Self::parse(&text)
    }

    pub fn parse(text: &str) -> Result<Self, ConfigError> {
        if text.len() > MAX_CONFIG_BYTES {
            return fail(
                "config.toml",
                format!("is larger than {MAX_CONFIG_BYTES} bytes"),
            );
        }
        // Only the message of a syntax error: its full form quotes the line, which may hold what
        // should not be shown.
        let deserializer = toml::Deserializer::parse(text).or_else(|e| {
            let line = e.span().map_or(1, |s| {
                text[..s.start.min(text.len())].matches('\n').count() + 1
            });
            fail(format!("config.toml line {line}"), e.message())
        })?;
        let config: Self = serde_path_to_error::deserialize(deserializer).or_else(|e| {
            let key = e.path().to_string();
            let key = if key == "." {
                "config.toml".into()
            } else {
                key
            };
            fail(key, e.into_inner().message())
        })?;
        config.check()?;
        Ok(config)
    }

    /// The variables that hold secrets of the bridge's: no program it starts gets them.
    pub fn secret_env_names(&self) -> Vec<String> {
        self.providers
            .iter()
            .filter_map(|p| p.secret_ref.as_ref())
            .chain(self.stt.iter().filter_map(|s| s.secret_ref.as_ref()))
            .chain(self.tts.iter().filter_map(|t| t.secret_ref.as_ref()))
            .chain([&self.endpoint.secret_ref])
            .chain(self.offers.mcp.iter().filter_map(|m| m.secret_ref.as_ref()))
            .chain(
                self.offers
                    .voices
                    .iter()
                    .filter_map(|v| v.tts.as_ref()?.secret_ref.as_ref()),
            )
            .filter_map(|r| match r.parse() {
                Ok(SecretRef::Env(name)) => Some(name),
                _ => None,
            })
            .collect()
    }

    /// The settings that the types cannot express.
    fn check(&self) -> Result<(), ConfigError> {
        if self.schema_version != 1 {
            return fail("schema_version", "must be 1");
        }
        self.node.check()?;
        if let Some(stt) = &self.stt {
            stt.check()?;
        }
        if let Some(tts) = &self.tts {
            tts.check()?;
        }
        if self.providers.len() > MAX_PROVIDERS {
            return fail("providers", format!("at most {MAX_PROVIDERS}"));
        }
        let mut seen = HashSet::new();
        for (i, provider) in self.providers.iter().enumerate() {
            provider.check(i)?;
            if !seen.insert(&provider.id) {
                return fail(
                    format!("providers[{i}].id"),
                    format!("\"{}\" is used twice", provider.id),
                );
            }
        }
        if let Some(id) = &self.default_provider
            && !seen.contains(id)
        {
            return fail(
                "default_provider",
                format!("there is no provider \"{}\"", clean_line(id, 40)),
            );
        }
        let mut sources = HashSet::new();
        for (i, source) in self.video.sources.iter().enumerate() {
            let key = format!("video.sources[{i}]");
            if !is_slug(&source.id) || !sources.insert(&source.id) {
                return fail(format!("{key}.id"), format!("{SLUG}, and not used twice"));
            }
            if source.app.trim().is_empty() || source.app.chars().any(char::is_control) {
                return fail(
                    format!("{key}.app"),
                    "must be the name of an app on the host",
                );
            }
            if source.host.trim().is_empty()
                || source.host.starts_with('-')
                || source.host.contains(char::is_whitespace)
            {
                return fail(format!("{key}.host"), "must be a host name or address");
            }
            if !(320..=7680).contains(&source.width) || !(240..=4320).contains(&source.height) {
                return fail(format!("{key}.width"), "must be 320x240 to 7680x4320");
            }
            if !(1..=240).contains(&source.fps) {
                return fail(format!("{key}.fps"), "must be 1 to 240");
            }
            if !(500..=200_000).contains(&source.bitrate_kbps) {
                return fail(format!("{key}.bitrate_kbps"), "must be 500 to 200000");
            }
        }
        check_secret_ref("endpoint.secret_ref", &self.endpoint.secret_ref)?;
        parse_bind(&self.endpoint.bind).or_else(|why| fail("endpoint.bind", why))?;
        if self.endpoint.tls_cert.is_empty() != self.endpoint.tls_key.is_empty() {
            return fail(
                "endpoint.tls_cert",
                "needs tls_key beside it, and the other way round",
            );
        }
        let mut agents = HashSet::new();
        for (i, agent) in self.agents.iter().enumerate() {
            agent.check(i)?;
            if !agents.insert(&agent.id) {
                return fail(
                    format!("agents[{i}].id"),
                    format!("\"{}\" is used twice", agent.id),
                );
            }
        }
        self.offers.check(self)?;
        self.pack.check()?;
        Ok(())
    }

    /// The provider the hosted agent starts with.
    pub fn first_provider(&self) -> Option<&ProviderSection> {
        match &self.default_provider {
            Some(id) => self.providers.iter().find(|p| &p.id == id),
            None => self.providers.first(),
        }
    }

    /// The pages that may connect: the configured ones and the local dev servers.
    pub fn pages(&self) -> Vec<Page> {
        self.node
            .origins
            .iter()
            .map(String::as_str)
            .chain(DEFAULT_PAGES)
            .filter_map(|value| parse_page(value).ok())
            .collect()
    }

    pub fn workspace(&self, paths: &Paths) -> PathBuf {
        if self.node.workspace.is_empty() {
            paths.workspace()
        } else {
            paths.resolve(&self.node.workspace)
        }
    }

    pub fn projects(&self, paths: &Paths) -> Vec<PathBuf> {
        self.node
            .projects
            .iter()
            .map(|p| paths.resolve(p))
            .collect()
    }
}

impl NodeSection {
    fn check(&self) -> Result<(), ConfigError> {
        let Ok(bind) = self.bind.parse::<SocketAddr>() else {
            return fail(
                "node.bind",
                "must be an address and port such as 127.0.0.1:47810",
            );
        };
        if !bind.ip().is_loopback() && !self.allow_native_client {
            return fail(
                "node.bind",
                "is not a loopback address; only set this with allow_native_client = true",
            );
        }
        for (i, origin) in self.origins.iter().enumerate() {
            parse_page(origin).or_else(|why| fail(format!("node.origins[{i}]"), why))?;
        }
        if self.tls_cert.is_empty() != self.tls_key.is_empty() {
            return fail(
                "node.tls_cert",
                "needs tls_key beside it, and the other way round",
            );
        }
        if self.projects.len() > MAX_PROJECTS || self.projects.iter().any(|p| p.trim().is_empty()) {
            return fail("node.projects", format!("at most {MAX_PROJECTS} folders"));
        }
        if self.slot_idle_timeout_min > 24 * 60 {
            return fail("node.slot_idle_timeout_min", "at most 1440; 0 never parks");
        }
        Ok(())
    }
}

impl SttSection {
    pub(crate) fn check(&self) -> Result<(), ConfigError> {
        match self.protocol {
            SttProtocol::Cmd => {
                let Some(cmd) = &self.cmd else {
                    return fail("stt.cmd", "is needed for protocol = \"cmd\"");
                };
                split_command_line(cmd).or_else(|e| fail("stt.cmd", e))?;
                if !cmd.contains("{file}") {
                    return fail("stt.cmd", "needs {file} where the recording goes");
                }
            }
            protocol => {
                let Some(url) = &self.url else {
                    return fail(
                        "stt.url",
                        format!("is needed for protocol = \"{}\"", protocol.name()),
                    );
                };
                let schemes: &[&str] = match protocol {
                    SttProtocol::Deepgram | SttProtocol::OpenaiRealtime => &["ws", "wss"],
                    SttProtocol::Wyoming => &["tcp"],
                    _ => &["http", "https"],
                };
                check_url("stt.url", url, schemes)?;
            }
        }
        if let Some(reference) = &self.secret_ref {
            check_secret_ref("stt.secret_ref", reference)?;
        }
        short("stt.model", &self.model, 160)?;
        short("stt.language", &self.language, 16)?;
        if self
            .sample_rate
            .is_some_and(|r| !(8_000..=48_000).contains(&r))
        {
            return fail("stt.sample_rate", "must be 8000 to 48000");
        }
        Ok(())
    }
}

impl ProviderSection {
    fn check(&self, i: usize) -> Result<(), ConfigError> {
        if !is_slug(&self.id) {
            return fail(format!("providers[{i}].id"), SLUG);
        }
        let key = |field: &str| format!("providers.{}.{field}", self.id);
        let targets = [&self.command, &self.endpoint, &self.url]
            .iter()
            .filter(|t| t.is_some())
            .count();
        if targets != 1 {
            return fail(
                key("command"),
                "give exactly one of command, endpoint and url",
            );
        }
        if let Some(command) = &self.command {
            let resolved = resolve_agent(command).or_else(|why| fail(key("command"), why))?;
            split_command_line(&resolved.command).or_else(|e| fail(key("command"), e))?;
        }
        if let Some(endpoint) = &self.endpoint {
            check_url(&key("endpoint"), endpoint, &["ws", "wss"])?;
            match &self.agent {
                Some(agent) if is_slug(agent) => {}
                Some(_) => return fail(key("agent"), SLUG),
                None => {
                    return fail(
                        key("agent"),
                        "is needed with endpoint: the agent's id there",
                    );
                }
            }
        } else if self.agent.is_some() {
            return fail(key("agent"), "goes with endpoint only");
        }
        if let Some(url) = &self.url {
            check_url(&key("url"), url, &["ws", "wss", "http", "https"])?;
        }
        if self.endpoint.is_some() && self.secret_ref.is_none() {
            return fail(key("secret_ref"), "is needed with endpoint: its token");
        }
        if self.command.is_none() && !self.env.is_empty() {
            return fail(
                key("env"),
                "goes with command only; set it for the agent on its own computer",
            );
        }
        if let Some(reference) = &self.secret_ref {
            check_secret_ref(&key("secret_ref"), reference)?;
        }
        if let Some(name) = &self.name {
            let clean = clean_line(name, 500);
            if clean.is_empty() || vr_lobby_agent_ui::utf16_len(&clean) > MAX_AGENT_NAME_CHARS {
                return fail(
                    key("name"),
                    format!("must be 1 to {MAX_AGENT_NAME_CHARS} characters"),
                );
            }
        }
        short(&key("model"), &self.model, 160)?;
        short(&key("effort"), &self.effort, 80)?;
        short(&key("mode"), &self.mode, 200)?;
        short(&key("ask_mode"), &self.ask_mode, 200)?;
        if let Some(models) = &self.models
            && (models.len() > MAX_MODEL_FILTER
                || models.iter().any(|m| m.trim().is_empty() || m.len() > 160))
        {
            return fail(
                key("models"),
                format!("at most {MAX_MODEL_FILTER} model ids"),
            );
        }
        if let Some(mode) = &self.mode {
            if self.allow_auto_mode {
                return fail(key("mode"), "cannot be used together with allow_auto_mode");
            }
            if is_auto_mode(mode, &self.all_auto_modes()) {
                return fail(
                    key("mode"),
                    format!(
                        "is for a mode in which the agent asks you; in \"{}\" it decides for itself. Use allow_auto_mode = true instead",
                        clean_line(mode, 40)
                    ),
                );
            }
        }
        if self.sandbox.as_deref().is_some_and(|s| s != "none") {
            return fail(key("sandbox"), "only \"none\" for now");
        }
        Ok(())
    }

    /// The catalog entry this provider comes from: by its command, or the agent on the endpoint.
    fn catalog_name(&self) -> Option<&str> {
        self.command.as_deref().or(self.agent.as_deref())
    }

    /// Modes in which the agent decides, from the catalog and the configuration.
    pub fn all_auto_modes(&self) -> Vec<String> {
        let mut modes = self
            .catalog_name()
            .and_then(catalog_agent)
            .map(|a| a.auto_modes.clone())
            .unwrap_or_default();
        for mode in &self.auto_modes {
            if !modes.contains(mode) {
                modes.push(mode.clone());
            }
        }
        modes
    }

    pub fn ask_mode(&self) -> Option<String> {
        self.ask_mode.clone().or_else(|| {
            self.catalog_name()
                .and_then(catalog_agent)
                .and_then(|a| a.ask_mode.clone())
        })
    }

    /// What the player sees it called.
    pub fn display_name(&self) -> String {
        if let Some(name) = &self.name {
            return clean_line(name, MAX_AGENT_NAME_CHARS);
        }
        let label = match (&self.command, &self.agent) {
            (Some(command), _) => resolve_agent(command).ok().map(|r| r.label),
            (None, Some(agent)) => catalog_agent(agent).map(|a| a.label.clone()),
            (None, None) => None,
        };
        let label = clean_line(&label.unwrap_or_default(), MAX_AGENT_NAME_CHARS);
        if label.is_empty() {
            self.id.clone()
        } else {
            label
        }
    }
}

impl AgentSection {
    fn check(&self, i: usize) -> Result<(), ConfigError> {
        if !is_slug(&self.id) {
            return fail(format!("agents[{i}].id"), SLUG);
        }
        let key = |field: &str| format!("agents.{}.{field}", self.id);
        if let Some(name) = &self.catalog
            && catalog_agent(name).is_none()
        {
            return fail(
                key("catalog"),
                format!("there is no catalog agent \"{}\"", clean_line(name, 40)),
            );
        }
        if self.catalog.is_none() && self.command.is_none() && self.command_glob.is_none() {
            return fail(key("catalog"), "give catalog, command or command_glob");
        }
        for (field, command) in [
            ("command", &self.command),
            ("command_glob", &self.command_glob),
        ] {
            if let Some(command) = command {
                split_command_line(command).or_else(|e| fail(key(field), e))?;
            }
        }
        for (i, mcp) in self.extra_mcp.iter().enumerate() {
            let key = |field: &str| format!("agents.{}.extra_mcp[{i}].{field}", self.id);
            if !is_slug(&mcp.name) || mcp.name == "vr-lobby" {
                return fail(key("name"), format!("{SLUG}, and not \"vr-lobby\""));
            }
            match (&mcp.url, &mcp.command) {
                (Some(url), None) => check_url(&key("url"), url, &["http", "https"])?,
                (None, Some(_)) => {}
                _ => return fail(key("url"), "give url or command"),
            }
        }
        Ok(())
    }

    /// OpenCode is isolated, whether it comes from the catalog or a command of its own.
    pub fn isolation(&self) -> Option<Isolation> {
        self.catalog
            .as_deref()
            .and_then(catalog_agent)
            .and_then(|a| a.isolate)
            .or_else(|| {
                self.command
                    .as_deref()
                    .or(self.command_glob.as_deref())
                    .and_then(|c| resolve_agent(c).ok())
                    .and_then(|r| r.isolate)
            })
    }
}

/// What `config init` writes.
pub fn template(role: Role) -> String {
    let common = "# vr-lobby-bridge. See bridge/README.md. No secret belongs in this file: secret_ref names\n# keyring:<name> (store it with `vr-lobby-bridge secret set <name>`), file:<path> or env:<VAR>.\nschema_version = 1\n";
    match role {
        Role::Node => format!(
            "{common}role = \"node\"\n# default_provider = \"claude\"\n\n[node]\nbind = \"127.0.0.1:{DEFAULT_NODE_PORT}\"\n# Lobby pages that may connect, beside the local dev servers.\n# origins = [\"https://<owner>.github.io/vr-lobby/\"]\n# projects = []\n# auto_approve = false     # the switch in the lobby sets it: the agent acts without asking\n\n# [pack]                    # tools, commands and scripts published with the lobby page for both players\n# source = \"builtin\"      # none of them: only what is built in and your own files\n# pin = \"\"                # only the pack with this fingerprint (`config check` shows it)\n\n# [stt]\n# protocol = \"deepgram\"   # deepgram | openai-realtime | openai-batch | wyoming | cmd\n# url = \"ws://<endpoint-host>.local:{DEFAULT_ENDPOINT_PORT}/v1/listen\"\n# secret_ref = \"keyring:endpoint_token\"\n# partials = true           # openai-batch: text while speaking, by sending the audio again\n\n# [tts]                     # the agents' voice; without it, what they say is only written\n# protocol = \"wyoming\"    # openai | wyoming | cmd\n# url = \"tcp://127.0.0.1:10200\"\n\n# [[providers]]\n# id = \"claude\"\n# command = \"claude\"      # opencode | claude | codex | pi | cursor | copilot | qwen | antigravity, or a command\n\n# [[providers]]\n# id = \"mac-opencode\"\n# endpoint = \"ws://<endpoint-host>.local:{DEFAULT_ENDPOINT_PORT}\"\n# agent = \"opencode\"\n# secret_ref = \"keyring:endpoint_token\"\n"
        ),
        Role::Endpoint => format!(
            "{common}role = \"endpoint\"\n\n[endpoint]\nbind = \"0.0.0.0:{DEFAULT_ENDPOINT_PORT}\"   # or interface:en0:{DEFAULT_ENDPOINT_PORT}, or tailscale:{DEFAULT_ENDPOINT_PORT}\nmdns = true\nsecret_ref = \"keyring:endpoint_token\"\n# extra_path = [\"/opt/homebrew/bin\", \"~/.local/bin\"]\n\n# [stt]\n# protocol = \"openai-realtime\"\n# url = \"ws://127.0.0.1:8000/v1/realtime?intent=transcription\"\n\n# [tts]                     # this computer speaks for the node\n# protocol = \"wyoming\"\n# url = \"tcp://127.0.0.1:10200\"\n\n[[agents]]\nid = \"claude\"\ncatalog = \"claude\"\n"
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NODE: &str = r#"
schema_version = 1
role = "node"
default_provider = "mac-opencode"

[node]
origins = ["https://a.github.io/vr-lobby/"]

[stt]
protocol = "deepgram"
url = "ws://mac.local:47820/v1/listen"
secret_ref = "keyring:endpoint_token"

[[providers]]
id = "mac-opencode"
name = "OpenCode (Mac)"
endpoint = "ws://mac.local:47820"
agent = "opencode"
secret_ref = "keyring:endpoint_token"

[[providers]]
id = "local-codex"
command = "codex"

[[video.sources]]
id = "secondary-pc"
host = "laptop.local"
"#;

    #[test]
    fn the_plans_example_is_read() {
        let config = Config::parse(NODE).unwrap();
        assert_eq!(
            config.first_provider().unwrap().display_name(),
            "OpenCode (Mac)"
        );
        assert_eq!(config.providers[1].display_name(), "Codex");
        assert_eq!(config.providers[1].ask_mode().as_deref(), Some("read-only"));
        assert_eq!(
            config.providers[1].all_auto_modes(),
            ["agent", "agent-full-access"]
        );
        assert_eq!(config.pages()[0].origin, "https://a.github.io");
        assert_eq!(config.video.sources[0].width, 1920);
        assert!(config.features.video_forwarder && !config.features.claude_desktop_handoff);
    }

    #[test]
    fn templates_are_valid() {
        for role in [Role::Node, Role::Endpoint] {
            assert_eq!(Config::parse(&template(role)).unwrap().role, role);
        }
    }

    #[test]
    fn refusals_name_the_setting() {
        for (change, key) in [
            (("bind", "[node]\nbind = \"0.0.0.0:1\""), "node.bind"),
            (
                ("slot", "[node]\nslot_idle_timeout_min = \"x\""),
                "node.slot_idle_timeout_min",
            ),
            (("typo", "[node]\nportz = 1"), "node"),
            (
                (
                    "two",
                    "[[providers]]\nid = \"a\"\ncommand = \"x\"\nurl = \"ws://h\"",
                ),
                "providers.a.command",
            ),
            (
                (
                    "secret",
                    "[[providers]]\nid = \"a\"\nurl = \"ws://h\"\nsecret_ref = \"sk-123\"",
                ),
                "providers.a.secret_ref",
            ),
            (
                (
                    "userinfo",
                    "[[providers]]\nid = \"a\"\nurl = \"ws://u:p@h\"",
                ),
                "providers.a.url",
            ),
            (
                (
                    "mode",
                    "[[providers]]\nid = \"a\"\ncommand = \"codex\"\nmode = \"agent\"",
                ),
                "providers.a.mode",
            ),
            (
                ("default", "default_provider = \"nobody\""),
                "default_provider",
            ),
            (("stt", "[stt]\nprotocol = \"cmd\"\ncmd = \"x\""), "stt.cmd"),
            (("tts", "[tts]\nprotocol = \"cmd\"\ncmd = \"x\""), "tts.cmd"),
            (("tts url", "[tts]\nprotocol = \"openai\""), "tts.url"),
            (
                (
                    "tts port",
                    "[tts]\nprotocol = \"wyoming\"\nurl = \"tcp://h\"",
                ),
                "tts.url",
            ),
            (
                (
                    "tts key",
                    "[tts]\nprotocol = \"wyoming\"\nurl = \"tcp://h:1\"\nsecret_ref = \"env:K\"",
                ),
                "tts.secret_ref",
            ),
            (
                (
                    "tts one voice",
                    "[tts]\nprotocol = \"cmd\"\ncmd = \"x {file}\"\nvoice = \"a\"",
                ),
                "tts.voice",
            ),
            (
                (
                    "tts no usual voice",
                    "[tts]\nprotocol = \"cmd\"\ncmd = \"x {voice} {file}\"",
                ),
                "tts.voice",
            ),
            (
                (
                    "tts voices",
                    "[tts]\nprotocol = \"openai\"\nurl = \"http://h\"\nvoices = [\"../a\"]",
                ),
                "tts.voices",
            ),
            (
                (
                    "mcp",
                    "[[agents]]\nid = \"a\"\ncatalog = \"pi\"\n[[agents.extra_mcp]]\nname = \"vr-lobby\"\nurl = \"http://h\"",
                ),
                "agents.a.extra_mcp[0].name",
            ),
        ] {
            let text = format!("schema_version = 1\n{}\n", change.1);
            let error = Config::parse(&text).unwrap_err().0;
            assert!(error.starts_with(key), "{}: {error}", change.0);
        }
        // The secret that was put where its name belongs is not repeated.
        let error = Config::parse("schema_version = 1\n[[providers]]\nid = \"a\"\nurl = \"ws://h\"\nsecret_ref = \"sk-123\"\n").unwrap_err();
        assert!(!error.0.contains("sk-123"), "{error}");
    }
}
