//! The agents the bridge knows how to start, from the embedded `agents.json`. It is a list of
//! conveniences, not of what is allowed: any launch command can be given in its place.

use std::sync::LazyLock;

use indexmap::IndexMap;
use serde::Deserialize;

use super::argv::{ArgvError, split_command_line};
use super::naming::{name_of_command, short_name};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Isolation {
    Opencode,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogAgent {
    /// What names it in `config.toml`.
    pub name: String,
    pub label: String,
    /// Split by the bridge and started without a shell.
    pub launch_command: String,
    /// What to do when it is missing or not signed in.
    pub install_hint: String,
    /// Its mode in which it asks the player, where the bridge does not know it by itself.
    pub ask_mode: Option<String>,
    /// Modes in which it decides itself, where their ids do not say so.
    #[serde(default)]
    pub auto_modes: Vec<String>,
    /// Environment variables that make it ask. Not given when auto mode is allowed.
    #[serde(default)]
    pub ask_env: IndexMap<String, String>,
    /// Run it in an environment of the bridge's own.
    pub isolate: Option<Isolation>,
    /// The day the command last answered `initialize`.
    pub verified: Option<String>,
}

#[derive(Deserialize)]
struct Catalog {
    agents: Vec<CatalogAgent>,
}

static CATALOG: LazyLock<Vec<CatalogAgent>> = LazyLock::new(|| {
    serde_json::from_str::<Catalog>(include_str!("../../assets/agents.json"))
        .expect("the embedded agents.json is valid")
        .agents
});

pub fn catalog() -> &'static [CatalogAgent] {
    &CATALOG
}

pub fn catalog_agent(name: &str) -> Option<&'static CatalogAgent> {
    catalog()
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(name.trim()))
}

/// What a `command` of the configuration means: a name from the catalog, or a launch command.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedAgent {
    pub name: String,
    pub label: String,
    pub command: String,
    pub install_hint: Option<String>,
    pub ask_mode: Option<String>,
    pub auto_modes: Vec<String>,
    pub ask_env: IndexMap<String, String>,
    pub isolate: Option<Isolation>,
    pub catalog: bool,
}

/// OpenCode is isolated however it is started.
fn detect_isolation(argv: &[String]) -> Option<Isolation> {
    argv.iter()
        .any(|word| {
            matches!(
                short_name(word).to_ascii_lowercase().as_str(),
                "opencode" | "opencode-ai"
            )
        })
        .then_some(Isolation::Opencode)
}

impl From<&CatalogAgent> for ResolvedAgent {
    fn from(a: &CatalogAgent) -> Self {
        Self {
            name: a.name.clone(),
            label: a.label.clone(),
            command: a.launch_command.clone(),
            install_hint: Some(a.install_hint.clone()),
            ask_mode: a.ask_mode.clone(),
            auto_modes: a.auto_modes.clone(),
            ask_env: a.ask_env.clone(),
            isolate: a.isolate,
            catalog: true,
        }
    }
}

pub fn resolve_agent(value: &str) -> Result<ResolvedAgent, String> {
    let wanted = value.trim();
    if let Some(known) = catalog_agent(wanted) {
        return Ok(known.into());
    }
    let argv = split_command_line(wanted).map_err(|error: ArgvError| {
        let names: Vec<&str> = catalog().iter().map(|a| a.name.as_str()).collect();
        format!(
            "{error} Give a launch command, or one of: {}.",
            names.join(", ")
        )
    })?;
    let label = name_of_command(&argv);
    let mut name = String::new();
    for c in label.to_ascii_lowercase().chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            name.push(c);
        } else if !name.ends_with('-') {
            name.push('-');
        }
    }
    name.truncate(32);
    Ok(ResolvedAgent {
        name: if name.is_empty() {
            "agent".into()
        } else {
            name
        },
        label,
        command: wanted.into(),
        install_hint: None,
        ask_mode: None,
        auto_modes: Vec::new(),
        ask_env: IndexMap::new(),
        isolate: detect_isolation(&argv),
        catalog: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_embedded_catalog_has_its_eight_agents() {
        let names: Vec<&str> = catalog().iter().map(|a| a.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "opencode",
                "claude",
                "codex",
                "pi",
                "cursor",
                "copilot",
                "qwen",
                "antigravity"
            ]
        );
        for agent in catalog() {
            split_command_line(&agent.launch_command).unwrap();
        }
        let opencode = catalog_agent("OpenCode").unwrap();
        assert_eq!(opencode.isolate, Some(Isolation::Opencode));
        assert!(opencode.ask_env.contains_key("OPENCODE_PERMISSION"));
    }

    #[test]
    fn a_command_of_ones_own_is_resolved() {
        let own = resolve_agent("/opt/bin/opencode acp").unwrap();
        assert_eq!(
            (own.name.as_str(), own.catalog, own.isolate),
            ("opencode", false, Some(Isolation::Opencode))
        );
        assert_eq!(resolve_agent("claude").unwrap().label, "Claude Code");
        assert!(resolve_agent("").unwrap_err().contains("claude"));
    }
}
