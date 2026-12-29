//! The environment an agent is started in, and the isolated one for agents that otherwise load the
//! player's own setup.
//!
//! OpenCode reads `~/.config/opencode`, `~/.claude`, `~/.agents`, project config files, auth files
//! and environment variables. A hosted OpenCode must see only what the bridge gives it (its
//! workspace, the session's MCP servers, and the permissions of the catalog), never the player's
//! own OpenCode setup. Putting HOME, the XDG folders and `OPENCODE_CONFIG_DIR` in a folder of the
//! bridge's and dropping every other inherited variable does that; the disable flags also turn off
//! project and Claude Code discovery.

use std::path::{Path, PathBuf};

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::config::ExtraMcp;
use crate::config_store::create_private_dir;

/// What an isolated agent is never given from anywhere but here.
const ISOLATED: [&str; 22] = [
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "NPM_CONFIG_CACHE",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_TEST_HOME",
    "OPENCODE_CONFIG_PROJECT_DISABLE",
    "OPENCODE_DISABLE_PROJECT_CONFIG",
    "OPENCODE_DISABLE_CLAUDE_CODE",
    "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS",
    "OPENCODE_DISABLE_AUTOUPDATE",
    "NODE_OPTIONS",
    "NODE_PATH",
];

/// Inherited even by an isolated agent: what a program needs to run at all.
const KEPT_UNIX: [&str; 4] = ["PATH", "LANG", "LC_ALL", "LC_CTYPE"];
const KEPT_WINDOWS: [&str; 9] = [
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMDATA",
    "LANG",
];

/// Variables of the bridge's own, which no agent is given.
fn is_the_bridges(name: &str) -> bool {
    let name = name.to_ascii_uppercase();
    name.starts_with("LOBBY_") || name.starts_with("VR_LOBBY_")
}

/// This process's environment, without what cannot be passed on as text.
pub fn inherited() -> IndexMap<String, String> {
    std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect()
}

/// The environment of an agent that is not isolated: the bridge's, without the bridge's own
/// variables and `strip` (those that hold its secrets), with `add` on top.
pub fn plain_env(
    base: &IndexMap<String, String>,
    strip: &[String],
    add: &IndexMap<String, String>,
) -> IndexMap<String, String> {
    let mut env: IndexMap<String, String> = base
        .iter()
        .filter(|(k, _)| !is_the_bridges(k) && !strip.contains(k))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    env.extend(add.iter().map(|(k, v)| (k.clone(), v.clone())));
    env
}

fn read<'a>(env: &'a IndexMap<String, String>, name: &str) -> Option<&'a str> {
    env.get(name)
        .or_else(|| {
            env.iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v)
        })
        .map(String::as_str)
        .filter(|v| !v.is_empty())
}

/// Shares OpenCode's `auth.json`, and nothing else, with the isolated environment: a link to the
/// player's own, made at each start. On Windows a hard link, as a symbolic one needs developer
/// mode; across volumes a copy.
fn share_auth(data: &Path, base: &IndexMap<String, String>) {
    let home = read(base, "HOME")
        .or_else(|| read(base, "USERPROFILE"))
        .map(PathBuf::from)
        .or_else(crate::paths::home_dir);
    let Some(home) = home else { return };
    let real = home.join(".local/share/opencode/auth.json");
    let link = data.join("auth.json");
    let existing = std::fs::symlink_metadata(&link).ok();
    if existing.as_ref().is_some_and(std::fs::Metadata::is_dir) {
        return;
    }
    let Ok(real_info) = std::fs::metadata(&real) else {
        // The player signed out: so has the isolated one.
        if existing.is_some() {
            let _ = std::fs::remove_file(&link);
        }
        return;
    };
    if let Some(existing) = &existing {
        if existing.is_symlink() {
            if std::fs::read_link(&link).is_ok_and(|to| to == real) {
                return;
            }
        } else if let (Ok(ours), Ok(theirs)) = (existing.modified(), real_info.modified())
            && ours > theirs
        {
            // Refreshed by the isolated agent since: its own is the good one.
            return;
        }
        if std::fs::remove_file(&link).is_err() {
            return;
        }
    }
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&real, &link);
    #[cfg(not(unix))]
    let linked = std::fs::hard_link(&real, &link).or_else(|_| {
        let bytes = std::fs::read(&real)?;
        crate::config_store::write_atomic(&link, &bytes)
    });
    if let Err(error) = linked {
        tracing::warn!(%error, "OpenCode's sign-in could not be shared with the isolated agent");
    }
}

/// A clean environment for an isolated OpenCode, and the folders it names. Only what a program
/// needs survives from `base`; `add` is what the bridge's configuration gives the agent, which
/// cannot redirect the folders or turn discovery back on.
pub fn opencode_env(
    root: &Path,
    base: &IndexMap<String, String>,
    add: &IndexMap<String, String>,
    windows: bool,
) -> std::io::Result<IndexMap<String, String>> {
    let home = root.join("home");
    let config = root.join("config");
    let data = root.join("xdg").join("data");
    let cache = root.join("xdg").join("cache");
    let state = root.join("xdg").join("state");
    let xdg_config = root.join("xdg").join("config");
    let temp = root.join("tmp");
    let app_data = root.join("appdata");
    let local_app_data = root.join("local-appdata");
    let npm_cache = root.join("npm-cache");
    for dir in [
        &home,
        &config,
        &data.join("opencode"),
        &cache,
        &state,
        &xdg_config,
        &temp,
        &app_data,
        &local_app_data,
        &npm_cache,
    ] {
        create_private_dir(dir)?;
    }
    share_auth(&data.join("opencode"), base);

    let kept: &[&str] = if windows { &KEPT_WINDOWS } else { &KEPT_UNIX };
    let mut env = IndexMap::new();
    for name in kept {
        if let Some(value) = read(base, name) {
            env.insert((*name).to_owned(), value.to_owned());
        }
    }
    for (key, value) in add {
        if !ISOLATED.contains(&key.to_ascii_uppercase().as_str()) && !is_the_bridges(key) {
            env.insert(key.clone(), value.clone());
        }
    }
    let folders = [
        ("HOME", &home),
        ("USERPROFILE", &home),
        ("APPDATA", &app_data),
        ("LOCALAPPDATA", &local_app_data),
        ("XDG_CONFIG_HOME", &xdg_config),
        ("XDG_DATA_HOME", &data),
        ("XDG_CACHE_HOME", &cache),
        ("XDG_STATE_HOME", &state),
        ("TMPDIR", &temp),
        ("TMP", &temp),
        ("TEMP", &temp),
        ("npm_config_cache", &npm_cache),
        ("OPENCODE_CONFIG_DIR", &config),
    ];
    for (name, path) in folders {
        env.insert(name.into(), path.to_string_lossy().into_owned());
    }
    for flag in [
        "OPENCODE_CONFIG_PROJECT_DISABLE",
        "OPENCODE_DISABLE_PROJECT_CONFIG",
        "OPENCODE_DISABLE_CLAUDE_CODE",
        "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS",
        "OPENCODE_DISABLE_AUTOUPDATE",
    ] {
        env.insert(flag.into(), "1".into());
    }
    Ok(env)
}

/// Adds the MCP servers of `agents[].extra_mcp` to OpenCode's inline configuration
/// (`OPENCODE_CONFIG_CONTENT`), beside what is in it: the permissions that make it ask.
pub fn with_extra_mcp(content: Option<&str>, extra: &[ExtraMcp]) -> Result<String, String> {
    let mut config: Value = match content.map(str::trim).filter(|c| !c.is_empty()) {
        Some(content) => serde_json::from_str(content)
            .map_err(|e| format!("OPENCODE_CONFIG_CONTENT is not JSON: {e}"))?,
        None => json!({}),
    };
    let Some(object) = config.as_object_mut() else {
        return Err("OPENCODE_CONFIG_CONTENT is not a JSON object".into());
    };
    if !extra.is_empty() {
        let servers = object
            .entry("mcp")
            .or_insert_with(|| Value::Object(Map::new()));
        let Some(servers) = servers.as_object_mut() else {
            return Err("\"mcp\" in OPENCODE_CONFIG_CONTENT is not a JSON object".into());
        };
        for mcp in extra {
            let entry = match (&mcp.url, &mcp.command) {
                (Some(url), _) => json!({ "type": "remote", "url": url, "enabled": true }),
                (None, Some(command)) => {
                    let mut line = vec![command.clone()];
                    line.extend(mcp.args.iter().cloned());
                    json!({ "type": "local", "command": line, "enabled": true })
                }
                (None, None) => continue,
            };
            servers.insert(mcp.name.clone(), entry);
        }
    }
    Ok(config.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map(pairs: &[(&str, &str)]) -> IndexMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect()
    }

    #[test]
    fn a_plain_agent_gets_the_bridges_environment_without_its_secrets() {
        let base = map(&[
            ("PATH", "/bin"),
            ("LOBBY_MCP_QUERY", "x"),
            ("VR_LOBBY_BRIDGE_CONFIG_DIR", "y"),
            ("DEEPGRAM_KEY", "secret"),
        ]);
        let env = plain_env(&base, &["DEEPGRAM_KEY".into()], &map(&[("A", "1")]));
        assert_eq!(env, map(&[("PATH", "/bin"), ("A", "1")]));
    }

    #[test]
    fn opencode_sees_only_what_the_bridge_gives_it() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("player");
        std::fs::create_dir_all(home.join(".local/share/opencode")).unwrap();
        let real = home.join(".local/share/opencode/auth.json");
        std::fs::write(&real, "{\"token\":1}").unwrap();
        let base = map(&[
            ("PATH", "/bin"),
            ("HOME", home.to_str().unwrap()),
            ("ANTHROPIC_API_KEY", "secret"),
            ("OPENCODE_CONFIG", "/mine.json"),
            ("NODE_OPTIONS", "--require x"),
        ]);
        let add = map(&[
            ("OPENCODE_PERMISSION", "{}"),
            ("HOME", "/elsewhere"),
            ("LOBBY_TOKEN", "t"),
        ]);
        let root = dir.path().join("isolated");
        let env = opencode_env(&root, &base, &add, false).unwrap();
        assert_eq!(env["PATH"], "/bin");
        assert_eq!(env["HOME"], root.join("home").to_str().unwrap());
        assert_eq!(env["OPENCODE_PERMISSION"], "{}");
        assert_eq!(env["OPENCODE_DISABLE_CLAUDE_CODE"], "1");
        for gone in [
            "ANTHROPIC_API_KEY",
            "OPENCODE_CONFIG",
            "NODE_OPTIONS",
            "LOBBY_TOKEN",
        ] {
            assert!(!env.contains_key(gone), "{gone}");
        }
        let shared = root.join("xdg/data/opencode/auth.json");
        assert_eq!(std::fs::read_to_string(&shared).unwrap(), "{\"token\":1}");
        // Signed out again: the isolated one is too.
        std::fs::remove_file(&real).unwrap();
        opencode_env(&root, &base, &add, false).unwrap();
        assert!(std::fs::symlink_metadata(&shared).is_err());
    }

    #[test]
    fn extra_servers_join_the_inline_configuration() {
        let extra = [
            ExtraMcp {
                name: "t3".into(),
                url: Some("http://127.0.0.1:9/mcp".into()),
                command: None,
                args: Vec::new(),
            },
            ExtraMcp {
                name: "local".into(),
                url: None,
                command: Some("tool".into()),
                args: vec!["--mcp".into()],
            },
        ];
        let out = with_extra_mcp(Some("{\"agent\":{\"build\":1}}"), &extra).unwrap();
        let out: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(out["agent"]["build"], 1);
        assert_eq!(out["mcp"]["t3"]["type"], "remote");
        assert_eq!(out["mcp"]["local"]["command"], json!(["tool", "--mcp"]));
        assert!(with_extra_mcp(Some("nope"), &[]).is_err());
    }
}
