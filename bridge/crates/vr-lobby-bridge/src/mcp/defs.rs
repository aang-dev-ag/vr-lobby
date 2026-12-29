//! The tools' names, descriptions and argument schemas (`assets/tools.json`). The descriptions are
//! the whole reference an agent is sure to see, and `rules_load` holds the script API in full.

use std::collections::HashMap;
use std::sync::LazyLock;

use rmcp::model::Tool;
use serde::Deserialize;
use serde_json::{Map, Value};

#[derive(Deserialize)]
struct Instructions {
    pulling: String,
    hosted: String,
}

#[derive(Deserialize)]
struct Asset {
    instructions: Instructions,
    room: Vec<Value>,
    /// Descriptions that read differently to the hosted agent.
    hosted_descriptions: HashMap<String, String>,
    ui: Vec<Value>,
}

struct Defs {
    instructions: Instructions,
    /// What any agent is offered.
    pulling: Vec<Tool>,
    /// What the hosted agent is offered.
    hosted: Vec<Tool>,
    validators: HashMap<String, jsonschema::Validator>,
}

/// The hosted agent is shown under the name it was started by.
const NOT_HOSTED: &str = "lobby_set_name";
/// Offered only where a puppet can have a voice of its own.
const NEEDS_VOICES: &str = "puppet_voice";

static DEFS: LazyLock<Defs> = LazyLock::new(|| {
    // The asset is compiled in and the tests read all of it.
    let asset: Asset =
        serde_json::from_str(include_str!("../../assets/tools.json")).expect("assets/tools.json");
    let tool = |value: &Value| -> Tool { serde_json::from_value(value.clone()).expect("a tool") };
    let pulling: Vec<Tool> = asset.room.iter().map(tool).collect();
    let mut hosted: Vec<Tool> = pulling
        .iter()
        .filter(|t| t.name != NOT_HOSTED)
        .cloned()
        .collect();
    for t in &mut hosted {
        if let Some(description) = asset.hosted_descriptions.get(t.name.as_ref()) {
            t.description = Some(description.clone().into());
        }
    }
    hosted.extend(asset.ui.iter().map(tool));
    let validators = asset
        .room
        .iter()
        .chain(&asset.ui)
        .map(|t| {
            let name = t["name"].as_str().expect("a name").to_owned();
            let validator = jsonschema::validator_for(&t["inputSchema"]).expect("a schema");
            (name, validator)
        })
        .collect();
    Defs {
        instructions: asset.instructions,
        pulling,
        hosted,
        validators,
    }
});

pub fn instructions(hosted: bool) -> &'static str {
    if hosted {
        &DEFS.instructions.hosted
    } else {
        &DEFS.instructions.pulling
    }
}

/// Whether any agent is offered a tool of this name.
pub fn exists(name: &str) -> bool {
    DEFS.validators.contains_key(name)
}

/// `voices`: what there is to say of the voices a puppet can be given, where it can be given one.
pub fn tools(hosted: bool, voices: Option<&str>) -> Vec<Tool> {
    let mut list = if hosted {
        DEFS.hosted.clone()
    } else {
        DEFS.pulling.clone()
    };
    match voices {
        Some(choice) => {
            for t in list.iter_mut().filter(|t| t.name == NEEDS_VOICES) {
                let description = t.description.as_deref().unwrap_or_default();
                t.description = Some(format!("{description}{choice}").into());
            }
        }
        None => list.retain(|t| t.name != NEEDS_VOICES),
    }
    list
}

pub fn has(name: &str, hosted: bool, voices: bool) -> bool {
    let list = if hosted { &DEFS.hosted } else { &DEFS.pulling };
    (voices || name != NEEDS_VOICES) && list.iter().any(|t| t.name == name)
}

/// What is wrong with `args`, at most three findings.
pub fn validate(name: &str, args: &Map<String, Value>) -> Result<(), String> {
    let Some(validator) = DEFS.validators.get(name) else {
        return Ok(());
    };
    let value = Value::Object(args.clone());
    let errors: Vec<String> = validator
        .iter_errors(&value)
        .take(3)
        .map(|e| {
            let path = e.instance_path().to_string();
            let mut what = e.to_string();
            // Not the whole of a 4 MiB argument back at the agent.
            if what.len() > 300 {
                let end = what.floor_char_boundary(300);
                what.truncate(end);
                what.push('…');
            }
            if path.is_empty() {
                what
            } else {
                format!("{path}: {what}")
            }
        })
        .collect();
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn names(hosted: bool) -> Vec<String> {
        let tools = tools(hosted, Some(""));
        tools.iter().map(|t| t.name.to_string()).collect()
    }

    #[test]
    fn all_room_tools_and_the_panel_ones_for_the_hosted_agent() {
        assert_eq!(names(false).len(), 39);
        assert_eq!(names(true).len(), 38 + 8);
        assert!(!names(true).contains(&NOT_HOSTED.to_owned()));
        assert!(!names(false).iter().any(|n| n.starts_with("ui_")));
        assert!(instructions(true).contains("ui_get_guide"));
        for name in names(true).iter().chain(&names(false)) {
            assert!(DEFS.validators.contains_key(name), "{name}");
        }
    }

    #[test]
    fn puppet_voice_is_offered_with_voices_only_and_names_them() {
        let voice = |choice| {
            tools(false, choice)
                .into_iter()
                .find(|t| t.name == NEEDS_VOICES)
        };
        assert!(voice(None).is_none());
        assert!(!has(NEEDS_VOICES, false, false) && has(NEEDS_VOICES, false, true));
        let described = voice(Some(" The voices: a, b.")).and_then(|t| t.description);
        assert!(described.unwrap().ends_with("as voice. The voices: a, b."));
    }

    #[test]
    fn arguments_are_held_to_the_schema() {
        let args = |v: Value| v.as_object().unwrap().clone();
        assert!(
            validate(
                "world_spawn",
                &args(json!({ "id": "ball", "pos": [0, 1, 0] }))
            )
            .is_ok()
        );
        for bad in [
            json!({ "colour": 1 }),
            json!({ "id": "Ball" }),
            json!({ "pos": [0, 1] }),
            json!({ "shape": { "kind": "cube", "size": [1] } }),
        ] {
            assert!(
                validate("world_spawn", &args(bad.clone())).is_err(),
                "{bad}"
            );
        }
        assert!(
            validate(
                "world_update",
                &args(json!({ "id": "a", "patch": { "label": null } }))
            )
            .is_ok()
        );
        assert!(validate("lobby_say", &args(json!({}))).is_err());
    }
}
