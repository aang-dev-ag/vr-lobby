//! The capability manifest of `welcome`: which features are enabled, by opaque id. It never carries
//! secrets, endpoint URLs, commands or video hosts.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// How an allowlisted executable is driven.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ExecutableKind {
    /// Long-running, newline-delimited input and output (`exec.spawn`).
    StdioLines,
    /// Runs once, with files for input or output (`exec.run`).
    OneshotFile,
    /// As `stdio-lines`, the bytes passed as they are (`exec.write_bytes`, `exec.output`).
    /// Protocol 3: a page of protocol 2 is not told of these, nor of `pty` and `udp`.
    StdioBytes,
    /// As `stdio-bytes`, in a terminal that `exec.resize` sizes. Protocol 3.
    Pty,
}

/// What a program or an endpoint is for, where its configuration says. The page sorts its choices by it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "lowercase")]
pub enum Provides {
    /// Writes down speech.
    Stt,
    /// Speaks text.
    Tts,
    /// An MCP server.
    Mcp,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ExecutableManifest {
    pub id: String,
    pub kind: ExecutableKind,
    /// The folder it runs in, where one is configured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<String>,
    /// `exec.spawn` may set its variables and folders (protocol 2).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub page_env: bool,
    /// What it is for, if the configuration says. An added field: an older page ignores it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provides: Option<Vec<Provides>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "lowercase")]
pub enum EndpointProtocol {
    /// `http.request`, and `stream.open` for an answer that comes piece by piece.
    Http,
    /// `stream.open`, message for message.
    Ws,
    /// `stream.open`, a byte stream.
    Tcp,
    /// `stream.open`, a datagram for each message. Protocol 3.
    Udp,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct EndpointManifest {
    pub id: String,
    pub protocol: EndpointProtocol,
    /// What it is for, if the configuration says. An added field: an older page ignores it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provides: Option<Vec<Provides>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct VideoSourceManifest {
    pub id: String,
    /// Whether the bridge lets `video.pointer` and `video.keyboard` through to that computer.
    pub control: bool,
}

/// Where an agent started through `exec` reaches the page's MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct McpIngressManifest {
    /// Loopback Streamable HTTP URL of `/mcp`.
    pub url: String,
    /// Path of the bridge's program, for agents that only speak stdio:
    /// `<mcp_stdio> mcp-stdio --url <url>`.
    pub mcp_stdio: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct OptionalFeaturesManifest {
    pub web_fetch: bool,
    pub open_url: bool,
    pub file_read: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct Manifest {
    pub executables: Vec<ExecutableManifest>,
    pub endpoints: Vec<EndpointManifest>,
    pub video: Vec<VideoSourceManifest>,
    /// Absent when `mcp_ingress` is off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mcp_ingress: Option<McpIngressManifest>,
    pub features: OptionalFeaturesManifest,
}

impl Manifest {
    /// What a connection of this version is told: a page of protocol 2 reads none of the kinds and
    /// protocols that came after it.
    pub fn for_version(mut self, version: u32) -> Self {
        if version < 3 {
            self.executables.retain(|listed| {
                matches!(
                    listed.kind,
                    ExecutableKind::StdioLines | ExecutableKind::OneshotFile
                )
            });
            self.endpoints
                .retain(|listed| listed.protocol != EndpointProtocol::Udp);
        }
        self
    }
}
