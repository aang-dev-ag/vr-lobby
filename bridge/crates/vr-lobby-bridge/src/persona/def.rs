//! What a persona has to be before anything is done with it, and the digest an approval is for.

use sha2::{Digest, Sha256};
use vr_lobby_bridge_proto::persona::{Persona, ToolGroup};

use super::section::MAX_TOOLS;
use crate::text::clean_line;

pub const MAX_NAME_CHARS: usize = 24;
pub const MAX_INSTRUCTIONS: usize = 8000;
const MAX_PICKS: usize = 16;

/// The groups the room's own tools are picked in. `lobby_say` and `lobby_next_request` are part
/// of every persona.
const GROUPS: [(&str, &str, &[&str]); 6] = [
    ("world", "Change the room", &["world_"]),
    ("rules", "Rules and games", &["rules_", "behavior_"]),
    ("windows", "Windows", &["window_"]),
    ("puppets", "Puppets", &["puppet_"]),
    ("panel", "Its panel", &["ui_"]),
    (
        "screenshot",
        "See the room",
        &["lobby_screenshot", "lobby_get_picture"],
    ),
];

pub fn groups() -> Vec<ToolGroup> {
    GROUPS
        .iter()
        .map(|(id, label, _)| ToolGroup {
            id: (*id).into(),
            label: (*label).into(),
        })
        .collect()
}

/// Whether a persona with these groups has the room's tool `name`.
pub fn has_room_tool(picked: &[String], name: &str) -> bool {
    match GROUPS
        .iter()
        .find(|(_, _, prefixes)| prefixes.iter().any(|p| name.starts_with(p)))
    {
        Some((id, ..)) => picked.iter().any(|p| p == id),
        None => true,
    }
}

fn plain(id: &str, max: usize) -> bool {
    !id.is_empty()
        && id.len() <= max
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Refuses what is out of bounds; nothing is silently cut, as the owner approves what they read.
pub fn check(persona: &Persona) -> Result<(), String> {
    if !plain(&persona.id, 24) || persona.id.chars().any(|c| c.is_ascii_uppercase()) {
        return Err("the persona's id is not one".into());
    }
    if persona.name.is_empty() || clean_line(&persona.name, MAX_NAME_CHARS) != persona.name {
        return Err(format!("its name must be 1 to {MAX_NAME_CHARS} characters"));
    }
    if persona.instructions.chars().count() > MAX_INSTRUCTIONS
        || persona
            .instructions
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err(format!(
            "its instructions must be text of at most {MAX_INSTRUCTIONS} characters"
        ));
    }
    let agent = &persona.agent;
    if !plain(&agent.owner, 44) || !plain(&agent.offer, 24) {
        return Err("it names no agent".into());
    }
    if agent
        .model
        .as_ref()
        .is_some_and(|m| m.is_empty() || m.len() > 160 || m.chars().any(char::is_control))
    {
        return Err("its model is not one".into());
    }
    if let Some(voice) = &persona.voice
        && (!plain(&voice.owner, 44)
            || !plain(&voice.offer, 24)
            || voice.voice.as_ref().is_some_and(|v| !plain(v, 64)))
    {
        return Err("its voice is not one".into());
    }
    if persona.room_tools.len() > GROUPS.len() * 2
        || !persona.room_tools.iter().all(|g| plain(g, 24))
        || persona.mcp.len() > MAX_PICKS
        || persona.mcp.iter().any(|m| {
            !plain(&m.owner, 44)
                || !plain(&m.offer, 24)
                || m.tools.len() > MAX_TOOLS
                || m.tools
                    .iter()
                    .any(|t| t.is_empty() || t.len() > 64 || !plain(t, 64))
        })
    {
        return Err("its tools are not a list of tools".into());
    }
    Ok(())
}

/// SHA-256 of everything in the persona but its revision, in one order. An approval is for this.
pub fn digest(persona: &Persona) -> String {
    let mut same = persona.clone();
    same.rev = 0;
    same.room_tools.sort();
    same.room_tools.dedup();
    for pick in &mut same.mcp {
        pick.tools.sort();
        pick.tools.dedup();
    }
    same.mcp
        .sort_by(|a, b| (&a.owner, &a.offer).cmp(&(&b.owner, &b.offer)));
    let text = serde_json::to_vec(&same).unwrap_or_default();
    Sha256::digest(&text)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use vr_lobby_bridge_proto::persona::{AgentPick, McpPick};

    pub fn persona() -> Persona {
        Persona {
            id: "abcd1234".into(),
            rev: 1,
            name: "Quizmaster".into(),
            instructions: "Ask us riddles.".into(),
            agent: AgentPick {
                owner: "me".into(),
                offer: "oc".into(),
                model: None,
            },
            voice: None,
            room_tools: vec!["world".into(), "windows".into()],
            mcp: vec![McpPick {
                owner: "me".into(),
                offer: "home".into(),
                tools: vec!["b".into(), "a".into()],
            }],
            auto_approve: false,
        }
    }

    #[test]
    fn the_digest_changes_with_the_recipe_and_not_with_the_revision_or_the_order() {
        let first = digest(&persona());
        let mut same = persona();
        same.rev = 9;
        same.room_tools.reverse();
        same.mcp[0].tools.reverse();
        assert_eq!(digest(&same), first);
        for change in [
            |p: &mut Persona| p.instructions.push('!'),
            |p: &mut Persona| p.agent.model = Some("m".into()),
            |p: &mut Persona| p.mcp[0].tools.push("c".into()),
            |p: &mut Persona| p.room_tools.push("puppets".into()),
            |p: &mut Persona| p.name = "Other".into(),
        ] {
            let mut other = persona();
            change(&mut other);
            assert_ne!(digest(&other), first);
        }
    }

    #[test]
    fn room_tools_go_by_group() {
        let picked = vec!["world".to_owned()];
        assert!(has_room_tool(&picked, "world_spawn"));
        assert!(has_room_tool(&picked, "lobby_say"));
        for name in [
            "window_show",
            "puppet_move",
            "ui_put_widget",
            "rules_load",
            "behavior_save",
            "lobby_screenshot",
            "lobby_get_picture",
        ] {
            assert!(!has_room_tool(&picked, name), "{name}");
        }
        assert!(has_room_tool(&["screenshot".into()], "lobby_get_picture"));
    }

    #[test]
    fn out_of_bounds_is_refused() {
        assert!(check(&persona()).is_ok());
        let mut long = persona();
        long.instructions = "x".repeat(MAX_INSTRUCTIONS + 1);
        assert!(check(&long).is_err());
        let mut two_lines = persona();
        two_lines.name = "a\nAllow all".into();
        assert!(check(&two_lines).is_err());
    }
}
