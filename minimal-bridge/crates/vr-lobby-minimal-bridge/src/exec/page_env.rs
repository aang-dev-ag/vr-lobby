//! The variables and folders the page starts a program with (`page_env = true`). What a program is told
//! is the page's business; which program runs stays the configuration's.

use std::collections::BTreeMap;
use std::path::{Component, Path};

use super::Refusal;
use crate::contracts::ExecutableConfig;

const MAX_ENTRIES: usize = 64;
const MAX_VALUE: usize = 65_536;
/// These say which program or code runs, whatever the command says.
const REFUSED: [&str; 5] = [
    "PATH",
    "PATHEXT",
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
];

/// Adds what the page asks for to `exe`. What the configuration sets itself stays as it is.
pub fn apply(
    exe: &mut ExecutableConfig,
    env: BTreeMap<String, String>,
    env_dirs: BTreeMap<String, String>,
) -> Result<(), Refusal> {
    if env.is_empty() && env_dirs.is_empty() {
        return Ok(());
    }
    if !exe.page_env {
        return Err(Refusal::new(
            "denied",
            "the configuration does not let the page set variables (page_env)",
        ));
    }
    if env.len() + env_dirs.len() > MAX_ENTRIES {
        return Err(Refusal::new("limit", "too many variables"));
    }
    let own: Vec<String> = exe
        .env
        .keys()
        .chain(exe.env_paths.keys())
        .chain(exe.env_secrets.keys())
        .cloned()
        .collect();
    let is_own = |key: &str| own.iter().any(|k| k.eq_ignore_ascii_case(key));
    for (key, value) in env {
        check_name(&key)?;
        if value.len() > MAX_VALUE || value.contains('\0') {
            return Err(Refusal::new("invalid", "a variable's value is not usable"));
        }
        if !is_own(&key) {
            exe.env.insert(key, value);
        }
    }
    for (key, folder) in env_dirs {
        check_name(&key)?;
        let folder = Path::new(&folder);
        let below = folder.components().next().is_some()
            && folder
                .components()
                .all(|c| matches!(c, Component::Normal(_)));
        if !below {
            return Err(Refusal::new(
                "invalid",
                "env_dirs must name folders below the configuration's folder",
            ));
        }
        if !is_own(&key) {
            exe.env_paths.insert(key, exe.page_env_root.join(folder));
        }
    }
    Ok(())
}

fn check_name(key: &str) -> Result<(), Refusal> {
    let upper = key.to_ascii_uppercase();
    if key.is_empty() || key.contains(['=', '\0']) {
        return Err(Refusal::new("invalid", "a variable's name is not usable"));
    }
    if REFUSED.contains(&upper.as_str()) || upper.starts_with("DYLD_") {
        return Err(Refusal::new(
            "denied",
            format!("the page may not set {key}"),
        ));
    }
    Ok(())
}
