//! The agents of an endpoint, from `[[agents]]`: what is started when a node asks for one.

use std::path::PathBuf;

use indexmap::IndexMap;
use serde_json::{Value, json};
use vr_lobby_bridge_proto::discovery::EndpointAgent;

use super::resolver;
use crate::acp::argv::split_command_line;
use crate::acp::catalog::{Isolation, catalog_agent};
use crate::acp::isolation::{inherited, opencode_env, plain_env, with_extra_mcp};
use crate::acp::restrict::restrict;
use crate::acp::transport::{KILL_GRACE, Launch, Transport, TransportError, start};
use crate::config::{AgentSection, ExtraMcp};
use crate::config_store::create_private_dir;
use crate::paths::Paths;
use crate::text::clean_line;

const CONTENT: &str = "OPENCODE_CONFIG_CONTENT";

pub struct Agents {
    pub list: Vec<AgentSection>,
    pub paths: Paths,
    pub extra_path: Vec<PathBuf>,
    /// Variables of this process that hold secrets, which no agent is given.
    pub strip_env: Vec<String>,
}

/// An agent that runs now.
pub struct Started {
    pub transport: Transport,
    pub cwd: PathBuf,
    /// MCP servers the node is to add to the session.
    pub extra_mcp: Vec<Value>,
}

/// An entry of `session/new` for a server of the endpoint's own.
fn server(mcp: &ExtraMcp) -> Value {
    match &mcp.url {
        Some(url) => json!({ "type": "http", "name": mcp.name, "url": url, "headers": [] }),
        None => json!({
            "name": mcp.name,
            "command": mcp.command,
            "args": mcp.args,
            "env": [],
        }),
    }
}

impl Agents {
    pub fn get(&self, id: &str) -> Option<&AgentSection> {
        self.list.iter().find(|a| a.id == id)
    }

    /// What `GET /info` says of them.
    pub fn described(&self) -> Vec<EndpointAgent> {
        self.list
            .iter()
            .map(|a| {
                let known = a.catalog.as_deref().and_then(catalog_agent);
                let name = a
                    .name
                    .clone()
                    .or_else(|| known.map(|k| k.label.clone()))
                    .unwrap_or_else(|| a.id.clone());
                EndpointAgent {
                    id: a.id.clone(),
                    name: clean_line(&name, 60),
                    catalog: a.catalog.clone(),
                    ask_mode: self.ask_mode(a),
                    auto_modes: self.auto_modes(a),
                }
            })
            .collect()
    }

    pub fn ask_mode(&self, agent: &AgentSection) -> Option<String> {
        agent.ask_mode.clone().or_else(|| {
            agent
                .catalog
                .as_deref()
                .and_then(catalog_agent)
                .and_then(|a| a.ask_mode.clone())
        })
    }

    pub fn auto_modes(&self, agent: &AgentSection) -> Vec<String> {
        let mut modes = agent
            .catalog
            .as_deref()
            .and_then(catalog_agent)
            .map(|a| a.auto_modes.clone())
            .unwrap_or_default();
        for mode in &agent.auto_modes {
            if !modes.contains(mode) {
                modes.push(mode.clone());
            }
        }
        modes
    }

    /// Starts it. `allow_auto` leaves out what makes it ask, as `allow_auto_mode` of the node's
    /// provider wants.
    pub fn start(&self, agent: &AgentSection, allow_auto: bool) -> Result<Started, TransportError> {
        let known = agent.catalog.as_deref().and_then(catalog_agent);
        let argv = match (&agent.command_glob, &agent.command) {
            (Some(pattern), _) => {
                resolver::newest_match(pattern, &self.paths).map_err(TransportError::spawn)?
            }
            (None, command) => {
                let command = command
                    .as_deref()
                    .or(known.map(|k| k.launch_command.as_str()))
                    .ok_or_else(|| TransportError::spawn("the agent has no command"))?;
                split_command_line(command).map_err(|e| TransportError::spawn(e.to_string()))?
            }
        };
        let cwd = self
            .paths
            .dir
            .join("agents")
            .join(&agent.id)
            .join("workspace");
        create_private_dir(&cwd)
            .map_err(|e| TransportError::spawn(format!("its workspace could not be made: {e}")))?;
        let mut add = IndexMap::new();
        if !allow_auto && let Some(known) = known {
            add.extend(known.ask_env.clone());
        }
        add.extend(agent.env.clone());
        let mut base = inherited();
        resolver::with_path(&mut base, &self.extra_path);
        let mut extra_mcp = Vec::new();
        let isolation = agent.isolation();
        let mut env = match isolation {
            Some(Isolation::Opencode) => {
                let mut env =
                    opencode_env(&self.paths.opencode_isolated(), &base, &add, cfg!(windows))
                        .map_err(|e| {
                            TransportError::spawn(format!(
                                "OpenCode's own environment could not be made: {e}"
                            ))
                        })?;
                if !agent.extra_mcp.is_empty() {
                    let content = env.get(CONTENT).map(String::as_str);
                    let merged =
                        with_extra_mcp(content, &agent.extra_mcp).map_err(TransportError::spawn)?;
                    env.insert(CONTENT.into(), merged);
                }
                env
            }
            None => {
                extra_mcp = agent.extra_mcp.iter().map(server).collect();
                plain_env(&base, &self.strip_env, &add)
            }
        };
        if !agent.unrestricted_tools {
            restrict(&argv, isolation, &mut env).map_err(TransportError::spawn)?;
        }
        let cwd = std::fs::canonicalize(&cwd)
            .ok()
            .filter(|_| !cfg!(windows))
            .unwrap_or(cwd);
        let transport = start(&Launch {
            argv: &argv,
            cwd: &cwd,
            env: &env,
            install_hint: known.map(|k| k.install_hint.as_str()),
            kill_grace: KILL_GRACE,
        })?;
        Ok(Started {
            transport,
            cwd,
            extra_mcp,
        })
    }
}
