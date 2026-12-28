//! What the player calls the hosted agent, when neither they nor the catalog say.

use serde_json::Value;
use vr_lobby_bridge_proto::MAX_AGENT_NAME_CHARS;

use crate::text::clean_line;

/// Programs that run another one: their own name says nothing about the agent.
const LAUNCHERS: [&str; 22] = [
    "node",
    "nodejs",
    "npx",
    "npm",
    "pnpm",
    "pnpx",
    "yarn",
    "bun",
    "bunx",
    "deno",
    "tsx",
    "ts-node",
    "py",
    "uv",
    "uvx",
    "pipx",
    "bash",
    "sh",
    "zsh",
    "cmd",
    "powershell",
    "pwsh",
];
const OTHER_LAUNCHERS: [&str; 6] = ["ruby", "perl", "php", "java", "dotnet", "env"];
/// `npm exec x`, `uv tool run x`, `deno run x`.
const SUBCOMMANDS: [&str; 5] = ["exec", "x", "dlx", "run", "tool"];
const ENDINGS: [&str; 12] = [
    ".exe", ".com", ".cmd", ".bat", ".js", ".cjs", ".mjs", ".ts", ".py", ".rb", ".sh", ".ps1",
];

fn is_launcher(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    LAUNCHERS.contains(&name.as_str())
        || OTHER_LAUNCHERS.contains(&name.as_str())
        || name.strip_prefix("python").is_some_and(|v| {
            v.trim_end_matches('w')
                .chars()
                .all(|c| c.is_ascii_digit() || c == '.')
        })
}

/// The last part of a path or package name, without ending or version.
pub fn short_name(text: &str) -> String {
    let last = text
        .split(['/', '\\'])
        .rfind(|part| !part.is_empty())
        .unwrap_or_default();
    // A version: `pkg@1.2.3`. A leading `@` is a scope.
    let name = match last.char_indices().skip(1).find(|(_, c)| *c == '@') {
        Some((at, _)) => &last[..at],
        None => last,
    };
    let lower = name.to_ascii_lowercase();
    for ending in ENDINGS.iter().chain([&".jar"]) {
        if lower.ends_with(ending) {
            return name[..name.len() - ending.len()].into();
        }
    }
    name.into()
}

/// The program that a launch command runs, past `npx` and its like.
pub fn name_of_command(argv: &[String]) -> String {
    let mut name = argv.first().map(|a| short_name(a)).unwrap_or_default();
    if is_launcher(&name) {
        let mut words: Vec<&str> = argv[1..]
            .iter()
            .map(String::as_str)
            .filter(|a| !a.is_empty() && !a.starts_with('-'))
            .collect();
        while words.len() > 1 && SUBCOMMANDS.contains(&words[0]) {
            words.remove(0);
        }
        name = words.first().map(|w| short_name(w)).unwrap_or_default();
    }
    let name = clean_line(&name, MAX_AGENT_NAME_CHARS);
    if name.is_empty() {
        "Agent".into()
    } else {
        name
    }
}

/// How the agent introduced itself in its `initialize` answer (`agentInfo`); empty when it did
/// not.
pub fn name_of_agent(info: &Value) -> String {
    let title = clean_line(
        info["title"].as_str().unwrap_or_default(),
        MAX_AGENT_NAME_CHARS,
    );
    if !title.is_empty() {
        return title;
    }
    // `name` is often that of the package: `@scope/claude-agent-acp`.
    let name = info["name"].as_str().unwrap_or_default();
    let name = match name.strip_prefix('@').and_then(|rest| rest.split_once('/')) {
        Some((_, rest)) => rest,
        None => name,
    };
    clean_line(name, MAX_AGENT_NAME_CHARS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_program_behind_the_launcher() {
        let name =
            |line: &str| name_of_command(&line.split(' ').map(String::from).collect::<Vec<_>>());
        assert_eq!(name("npx -y opencode-ai@1.2 acp"), "opencode-ai");
        assert_eq!(name("uv tool run my-agent"), "my-agent");
        assert_eq!(name(r"C:\x\qwen.cmd --acp"), "qwen");
        assert_eq!(name("python3 /a/b/agent.py"), "agent");
        assert_eq!(name("npx -y"), "Agent");
    }
}
