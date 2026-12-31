//! `config.toml`: which features are on and what backs them, and nothing else
//! (docs/MINIMAL-BRIDGE-PLAN.md §3.2). Unknown keys are refused. Reading and validating it is
//! `crate::config`'s.

use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::PathBuf;

use serde::Deserialize;

pub use vr_lobby_minimal_bridge_proto::{EndpointProtocol, ExecutableKind, Provides};

use super::SecretRef;

pub const CONFIG_SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_GRACE_TTL_S: u32 = 60;
pub const MAX_GRACE_TTL_S: u32 = 86_400;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub schema_version: u32,
    pub server: ServerConfig,
    #[serde(default)]
    pub features: FeaturesConfig,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServerConfig {
    pub bind: SocketAddr,
    /// The pages that may connect.
    pub origins: Vec<String>,
    /// Only on a machine that another minimal bridge dials through a `ws` endpoint.
    #[serde(default)]
    pub allow_no_origin: bool,
    #[serde(default)]
    pub tls_cert: Option<PathBuf>,
    #[serde(default)]
    pub tls_key: Option<PathBuf>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct FeaturesConfig {
    pub mcp_ingress: Toggle,
    pub executables: Vec<ExecutableConfig>,
    pub endpoints: Vec<EndpointConfig>,
    pub video: VideoConfig,
    pub web_fetch: Toggle,
    pub open_url: Toggle,
    pub file_read: FileReadConfig,
}

/// A feature that has nothing to say but whether it is on.
#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Toggle {
    pub enabled: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecutableConfig {
    pub id: String,
    pub kind: ExecutableKind,
    /// Split into arguments without a shell.
    pub command: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub extra_path: Vec<String>,
    /// Start with a minimal OS environment instead of inheriting the bridge's variables.
    #[serde(default)]
    pub clean_env: bool,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Folders resolved relative to the configuration's folder (and `~`), created if absent, and
    /// passed as environment variables (e.g. `HOME`, `CLAUDE_CONFIG_DIR`, `OPENCODE_CONFIG_DIR`).
    #[serde(default)]
    pub env_paths: BTreeMap<String, PathBuf>,
    #[serde(default)]
    pub env_secrets: BTreeMap<String, SecretRef>,
    /// The `{name}` places of `command` that the page may fill.
    #[serde(default)]
    pub allowed_placeholders: Vec<String>,
    /// The page may set this program's variables and folders when it starts it.
    #[serde(default)]
    pub page_env: bool,
    /// The configuration's folder, which the page's folders are below. Filled in on load.
    #[serde(skip)]
    pub page_env_root: PathBuf,
    /// The ending of the file that `{file}` names; `wav` when absent.
    #[serde(default)]
    pub file_ext: Option<String>,
    /// How long a `stdio-lines` process outlives the page's connection; see
    /// [`ExecutableConfig::grace_ttl_s`].
    #[serde(default)]
    pub grace_ttl_s: Option<u32>,
    /// What it is for (`stt`, `tts`, `mcp`); told to the page. An empty list: none of these.
    #[serde(default)]
    pub provides: Option<Vec<Provides>>,
}

impl ExecutableConfig {
    /// The configured grace time, or the default, never over the maximum.
    pub fn grace_ttl_s(&self) -> u32 {
        self.grace_ttl_s
            .unwrap_or(DEFAULT_GRACE_TTL_S)
            .min(MAX_GRACE_TTL_S)
    }
}

/// How an endpoint's secret is presented to it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EndpointAuth {
    #[default]
    None,
    /// `Authorization: Bearer …`
    Bearer,
    /// `Authorization: Token …` (Deepgram).
    Token,
    /// The subprotocols `token` and the secret, as `/minimal/v1` itself takes it.
    WsSubprotocol,
    /// The header that `auth_name` names, such as `x-api-key`: the secret alone.
    Header,
    /// The query parameter that `auth_name` names.
    Query,
    /// What `preamble` says, sent first on a `tcp` or `tls` connection.
    Preamble,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EndpointConfig {
    pub id: String,
    pub protocol: EndpointProtocol,
    pub url: String,
    #[serde(default)]
    pub secret_ref: Option<SecretRef>,
    #[serde(default)]
    pub auth: EndpointAuth,
    /// The header or query parameter of `auth = "header"` or `"query"`.
    #[serde(default)]
    pub auth_name: Option<String>,
    /// With `auth = "preamble"`: `{secret}` stands for the secret.
    #[serde(default)]
    pub preamble: Option<String>,
    /// What it is for (`stt`, `tts`, `mcp`); told to the page. An empty list: none of these.
    #[serde(default)]
    pub provides: Option<Vec<Provides>>,
}

impl EndpointConfig {
    /// The schemes its URL may have, by its protocol.
    pub fn schemes(&self) -> &'static [&'static str] {
        match self.protocol {
            EndpointProtocol::Http => &["http", "https"],
            EndpointProtocol::Ws => &["ws", "wss"],
            EndpointProtocol::Tcp => &["tcp", "tls"],
            EndpointProtocol::Udp => &["udp"],
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct VideoConfig {
    pub enabled: bool,
    /// The sidecar's program.
    pub executable: Option<String>,
    /// The folder of the Moonlight pairings, relative to the configuration's.
    pub identities_dir: Option<PathBuf>,
    pub sources: Vec<VideoSourceConfig>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VideoSourceConfig {
    pub id: String,
    pub host: String,
    /// Whether pointer and keyboard input reaches that computer.
    #[serde(default)]
    pub control: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct FileReadConfig {
    pub enabled: bool,
    pub roots: Vec<PathBuf>,
}
