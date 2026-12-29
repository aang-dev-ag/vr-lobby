//! What a hosted agent may use: the tools of its MCP servers (the room's, and those the player
//! configured for it, such as T3's) and none of its own. No shell, no files, no web.
//!
//! A permission question is not enough, as one answer of the player's (or auto-approve) lets the
//! call through: the tools are taken away from the agent. Each program has its own way to do that,
//! so an agent for which the bridge knows none is not started, unless its configuration says
//! `unrestricted_tools = true`.

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use super::catalog::Isolation;
use super::naming::short_name;

const CONTENT: &str = "OPENCODE_CONFIG_CONTENT";
/// Read by OpenCode 1, not by 2.
const PERMISSION: &str = "OPENCODE_PERMISSION";
const ROOM: &str = "vr-lobby";

/// The `_meta` of `session/new` and `session/load`. The Claude adapter leaves out its built-in
/// tools and the MCP servers of the player's own settings; other programs ignore it.
pub fn session_meta() -> Value {
    json!({
        "disableBuiltInTools": true,
        "claudeCode": { "options": { "tools": [], "strictMcpConfig": true } },
    })
}

fn is_claude(argv: &[String]) -> bool {
    argv.iter().any(|word| {
        matches!(
            short_name(word).to_ascii_lowercase().as_str(),
            "claude-agent-acp" | "claude-code-acp"
        )
    })
}

/// Makes the program about to be started one without tools of its own, or says why it cannot be.
pub fn restrict(
    argv: &[String],
    isolation: Option<Isolation>,
    env: &mut IndexMap<String, String>,
) -> Result<(), String> {
    match isolation {
        Some(Isolation::Opencode) => restrict_opencode(env),
        // By `session_meta`.
        None if is_claude(argv) => Ok(()),
        None => Err(
            "the bridge cannot limit this agent to the room's tools, so it is not started. \
             Use OpenCode or Claude Code, or set unrestricted_tools = true for it in config.toml \
             to let it run commands and change files."
                .into(),
        ),
    }
}

/// OpenCode names the tools of a server `<server>_<tool>`.
fn tools_of(server: &str) -> String {
    let server: String = server
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("{server}_*")
}

/// Denies every tool but those of the servers in the inline configuration and of the room, and
/// takes out whatever else in it says what is permitted: an agent's own rules come after the
/// common ones and would win.
fn restrict_opencode(env: &mut IndexMap<String, String>) -> Result<(), String> {
    let mut config: Value = match env.get(CONTENT).map(|c| c.trim()) {
        Some(content) if !content.is_empty() => {
            serde_json::from_str(content).map_err(|e| format!("{CONTENT} is not JSON: {e}"))?
        }
        _ => json!({}),
    };
    let Some(object) = config.as_object_mut() else {
        return Err(format!("{CONTENT} is not a JSON object"));
    };
    for key in ["permissions", "tools"] {
        object.remove(key);
    }
    for key in ["agent", "agents", "mode"] {
        let Some(agents) = object.get_mut(key).and_then(Value::as_object_mut) else {
            continue;
        };
        for agent in agents.values_mut().filter_map(Value::as_object_mut) {
            for own in ["permission", "permissions", "tools"] {
                agent.remove(own);
            }
        }
    }
    let mut servers = vec![ROOM.to_owned()];
    if let Some(mcp) = object.get("mcp").and_then(Value::as_object) {
        // OpenCode 1 lists the servers in `mcp`, OpenCode 2 in `mcp.servers`.
        let nested = mcp.get("servers").and_then(Value::as_object);
        servers.extend(mcp.keys().filter(|k| *k != "servers").cloned());
        servers.extend(nested.into_iter().flat_map(|s| s.keys().cloned()));
    }
    // The last rule that matches counts, so the catch-all comes first.
    let mut rules = Map::new();
    rules.insert("*".into(), "deny".into());
    for server in &servers {
        rules.insert(tools_of(server), "ask".into());
    }
    let rules = Value::Object(rules);
    object.insert("permission".into(), rules.clone());
    env.insert(PERMISSION.into(), rules.to_string());
    env.insert(CONTENT.into(), config.to_string());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opencode_is_left_the_tools_of_its_servers() {
        let mut env = IndexMap::from([(
            CONTENT.to_owned(),
            json!({
                "model": "m",
                "tools": { "bash": true },
                "agent": { "build": { "permission": { "*": "ask" }, "model": "n" } },
                "mcp": { "t3-code": { "type": "remote", "url": "u" } },
            })
            .to_string(),
        )]);
        restrict(&[], Some(Isolation::Opencode), &mut env).unwrap();
        let config: Value = serde_json::from_str(&env[CONTENT]).unwrap();
        let rules = json!({ "*": "deny", "vr-lobby_*": "ask", "t3-code_*": "ask" });
        assert_eq!(config["permission"], rules);
        assert_eq!(config["agent"]["build"], json!({ "model": "n" }));
        assert_eq!(config["model"], "m");
        assert!(config.get("tools").is_none());
        assert_eq!(env[PERMISSION], rules.to_string());
        assert!(env[PERMISSION].starts_with("{\"*\""));
    }

    #[test]
    fn an_agent_that_cannot_be_limited_is_refused() {
        let argv = |line: &str| line.split(' ').map(str::to_owned).collect::<Vec<_>>();
        let mut env = IndexMap::new();
        let claude = argv("npx -y @agentclientprotocol/claude-agent-acp@1.2.3");
        restrict(&claude, None, &mut env).unwrap();
        let refused = restrict(&argv("npx -y pi-acp"), None, &mut env).unwrap_err();
        assert!(refused.contains("unrestricted_tools"));
        assert!(env.is_empty());
    }
}
