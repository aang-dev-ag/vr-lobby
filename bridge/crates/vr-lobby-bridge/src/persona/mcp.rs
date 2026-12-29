//! The bridge as a client of an offered MCP server. The agent never gets the server itself: the
//! bridge lists the picked tools among its own and passes their calls on, so what was not picked
//! cannot be called, and the server's address and secrets stay with the bridge.

use std::process::Stdio;
use std::time::Duration;

use rmcp::model::{CallToolRequestParams, CallToolResult};
use rmcp::service::RunningService;
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::{RoleClient, ServiceExt};
use serde_json::{Map, Value};
use tokio::process::{Child, Command};
use vr_lobby_bridge_proto::persona::ToolOffer;

use super::section::{MAX_TOOLS, McpOfferSection};
use crate::acp::argv::split_command_line;
use crate::acp::isolation::{inherited, plain_env};
use crate::paths::Paths;
use crate::process;
use crate::secrets::{OsKeyStore, SecretRef, resolve};
use crate::text::clip;

const START_TIMEOUT: Duration = Duration::from_secs(20);
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_DESCRIPTION: usize = 1000;
const MAX_SCHEMA_BYTES: usize = 8 * 1024;

struct Connection {
    service: RunningService<RoleClient, ()>,
    /// The server's program and all it started end with the connection.
    _program: Option<(Child, process::Tree)>,
}

pub struct McpServer {
    pub section: McpOfferSection,
    paths: Paths,
    strip_env: Vec<String>,
    connection: tokio::sync::Mutex<Option<Connection>>,
}

impl McpServer {
    pub fn new(section: McpOfferSection, paths: Paths, strip_env: Vec<String>) -> Self {
        Self {
            section,
            paths,
            strip_env,
            connection: tokio::sync::Mutex::new(None),
        }
    }

    async fn connect(&self) -> Result<Connection, String> {
        if let Some(url) = &self.section.url {
            let mut config = StreamableHttpClientTransportConfig::with_uri(url.clone());
            if let Some(reference) = &self.section.secret_ref {
                let reference: SecretRef = reference.parse()?;
                let secret =
                    resolve(&reference, &self.paths, &OsKeyStore).map_err(|e| e.to_string())?;
                config.auth_header = Some(secret.expose().to_owned());
            }
            let service =
                ().serve(StreamableHttpClientTransport::from_config(config))
                    .await
                    .map_err(|e| clip(&e.to_string(), 200))?;
            return Ok(Connection {
                service,
                _program: None,
            });
        }
        let line = self.section.command.as_deref().unwrap_or_default();
        let argv = split_command_line(line).map_err(|e| e.to_string())?;
        let env = plain_env(&inherited(), &self.strip_env, &self.section.env);
        let program = argv.first().ok_or("the command is empty")?;
        let mut command = Command::new(program);
        command
            .args(&argv[1..])
            .args(&self.section.args)
            .env_clear()
            .envs(&env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        process::prepare(&mut command);
        let mut child = command
            .spawn()
            .map_err(|e| format!("{program} could not be started: {e}"))?;
        let tree = process::Tree::of(&child);
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            return Err("no pipes".into());
        };
        let service = ().serve((stdout, stdin)).await.map_err(|e| clip(&e.to_string(), 200))?;
        Ok(Connection {
            service,
            _program: Some((child, tree)),
        })
    }

    async fn connected<'a>(
        &self,
        slot: &'a mut Option<Connection>,
    ) -> Result<&'a Connection, String> {
        if slot.as_ref().is_some_and(|c| c.service.is_closed()) {
            *slot = None;
        }
        if slot.is_none() {
            let new = tokio::time::timeout(START_TIMEOUT, self.connect())
                .await
                .map_err(|_| "it did not answer in time".to_owned())??;
            *slot = Some(new);
        }
        slot.as_ref().ok_or_else(|| "not connected".into())
    }

    /// The tools on offer: those of the server, cut down to the configured names.
    pub async fn tools(&self) -> Result<Vec<ToolOffer>, String> {
        let mut slot = self.connection.lock().await;
        let connection = self.connected(&mut slot).await?;
        let all = tokio::time::timeout(START_TIMEOUT, connection.service.list_all_tools())
            .await
            .map_err(|_| "it did not list its tools in time".to_owned())?
            .map_err(|e| clip(&e.to_string(), 200))?;
        Ok(all
            .into_iter()
            .filter(|t| {
                self.section
                    .tools
                    .as_ref()
                    .is_none_or(|wanted| wanted.iter().any(|w| w == t.name.as_ref()))
            })
            .take(MAX_TOOLS)
            .map(|t| {
                let schema = Value::Object((*t.input_schema).clone());
                let small =
                    serde_json::to_string(&schema).is_ok_and(|s| s.len() <= MAX_SCHEMA_BYTES);
                ToolOffer {
                    name: t.name.to_string(),
                    description: clip(
                        t.description.as_deref().unwrap_or_default(),
                        MAX_DESCRIPTION,
                    ),
                    input_schema: if small {
                        schema
                    } else {
                        serde_json::json!({ "type": "object" })
                    },
                }
            })
            .collect())
    }

    /// The caller has checked that the tool is one of those on offer.
    pub async fn call(
        &self,
        tool: &str,
        args: Map<String, Value>,
    ) -> Result<CallToolResult, String> {
        let mut slot = self.connection.lock().await;
        let connection = self.connected(&mut slot).await?;
        let request = CallToolRequestParams::new(tool.to_owned()).with_arguments(args);
        tokio::time::timeout(CALL_TIMEOUT, connection.service.call_tool(request))
            .await
            .map_err(|_| "the tool did not answer in time".to_owned())?
            .map_err(|e| clip(&e.to_string(), 300))
    }
}
