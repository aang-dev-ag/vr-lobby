//! The agents the bridge knows how to start, from the embedded `agents.json` and the owner's
//! `overrides/agents.json`. It is a list of conveniences, not of what is allowed: any launch
//! command can be given in its place.

use std::path::Path;
use std::sync::{Arc, LazyLock, RwLock};

use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::{Map, Value};

use super::argv::{ArgvError, split_command_line};
use super::naming::{name_of_command, short_name};
use crate::overrides;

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

static BUILT_IN: &str = include_str!("../../assets/agents.json");

static CATALOG: LazyLock<RwLock<Arc<Vec<CatalogAgent>>>> = LazyLock::new(|| {
    let built_in = serde_json::from_str::<Catalog>(BUILT_IN).expect("the embedded agents.json");
    RwLock::new(Arc::new(built_in.agents))
});

pub fn catalog() -> Arc<Vec<CatalogAgent>> {
    CATALOG.read().unwrap_or_else(|e| e.into_inner()).clone()
}

pub fn catalog_agent(name: &str) -> Option<CatalogAgent> {
    catalog()
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(name.trim()))
        .cloned()
}

/// The built-in catalog with the owner's `agents.json` over it: an entry of a known name changes
/// the fields it gives, any other one is a new agent.
pub fn merged(own: &str) -> Result<Vec<CatalogAgent>, String> {
    let entries = |text: &str| -> Result<Vec<Map<String, Value>>, String> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct File {
            agents: Vec<Map<String, Value>>,
        }
        serde_json::from_str::<File>(text)
            .map(|f| f.agents)
            .map_err(|e| e.to_string())
    };
    let name_of = |a: &Map<String, Value>| {
        a.get("name")
            .and_then(Value::as_str)
            .map(|n| n.trim().to_ascii_lowercase())
    };
    let mut all = entries(BUILT_IN)?;
    for entry in entries(own)? {
        let name = name_of(&entry)
            .filter(|n| !n.is_empty())
            .ok_or("an agent needs a name")?;
        match all.iter_mut().find(|a| name_of(a).as_ref() == Some(&name)) {
            Some(known) => known.extend(entry.into_iter().filter(|(k, _)| k != "name")),
            None => all.push(entry),
        }
    }
    all.into_iter()
        .map(|entry| {
            let name = name_of(&entry).unwrap_or_default();
            let agent: CatalogAgent =
                serde_json::from_value(Value::Object(entry)).map_err(|e| format!("{name}: {e}"))?;
            split_command_line(&agent.launch_command).map_err(|e| format!("{name}: {e}"))?;
            Ok(agent)
        })
        .collect()
}

/// Makes the catalog the built-in one with `file` over it, where there is one. A file that cannot
/// be used is reported and left out.
pub fn load_overrides(file: &Path) {
    let agents = overrides::read(file)
        .and_then(|text| merged(text.as_deref().unwrap_or(r#"{"agents":[]}"#)))
        .or_else(|why| {
            tracing::warn!("{}: {why}; the built-in catalog is used", file.display());
            merged(r#"{"agents":[]}"#)
        });
    if let Ok(agents) = agents {
        *CATALOG.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(agents);
    }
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

impl From<CatalogAgent> for ResolvedAgent {
    fn from(a: CatalogAgent) -> Self {
        Self {
            name: a.name,
            label: a.label,
            command: a.launch_command,
            install_hint: Some(a.install_hint),
            ask_mode: a.ask_mode,
            auto_modes: a.auto_modes,
            ask_env: a.ask_env,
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
        let known = catalog();
        let names: Vec<&str> = known.iter().map(|a| a.name.as_str()).collect();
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
        let known = catalog();
        let names: Vec<&str> = known.iter().map(|a| a.name.as_str()).collect();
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
        for agent in known.iter() {
            split_command_line(&agent.launch_command).unwrap();
        }
        let opencode = catalog_agent("OpenCode").unwrap();
        assert_eq!(opencode.isolate, Some(Isolation::Opencode));
        assert!(opencode.ask_env.contains_key("OPENCODE_PERMISSION"));
    }

    #[test]
    fn an_own_catalog_changes_and_adds_entries() {
        let all = merged(
            r#"{"agents":[{"name":"Codex","launchCommand":"codex-next --acp"},
                {"name":"mine","label":"Mine","launchCommand":"mine acp","installHint":"none"}]}"#,
        )
        .unwrap();
        let codex = all.iter().find(|a| a.name == "codex").unwrap();
        assert_eq!(codex.launch_command, "codex-next --acp");
        assert_eq!(codex.ask_mode.as_deref(), Some("read-only"), "kept");
        assert_eq!(all.last().unwrap().name, "mine");
        for bad in [
            r#"{"agents":[{"label":"x"}]}"#,
            r#"{"agents":[{"name":"new"}]}"#,
            r#"{"agents":[{"name":"codex","lable":"x"}]}"#,
            r#"{"agents":[{"name":"codex","launchCommand":""}]}"#,
        ] {
            assert!(merged(bad).is_err(), "{bad}");
        }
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
