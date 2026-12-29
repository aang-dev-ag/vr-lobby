//! The guide and the recipes the hosted agent reads are held to the validators: what they show
//! has to work.

use serde_json::{Map, Value, json};
use vr_lobby_agent_ui::{compose, files_from_json, validate_layout, validate_widget};

const GUIDE: &str = include_str!("../assets/seed/AGENTS.md");
const DOCS: [(&str, &str); 7] = [
    ("AGENTS.md", GUIDE),
    (
        "README.md",
        include_str!("../assets/seed/recipes/README.md"),
    ),
    (
        "countdown.md",
        include_str!("../assets/seed/recipes/countdown.md"),
    ),
    (
        "counter.md",
        include_str!("../assets/seed/recipes/counter.md"),
    ),
    (
        "scoreboard.md",
        include_str!("../assets/seed/recipes/scoreboard.md"),
    ),
    (
        "soundboard.md",
        include_str!("../assets/seed/recipes/soundboard.md"),
    ),
    (
        "world-buttons.md",
        include_str!("../assets/seed/recipes/world-buttons.md"),
    ),
];

fn json_blocks(markdown: &str) -> Vec<Value> {
    markdown
        .split("```json\n")
        .skip(1)
        .map(|rest| {
            let block = rest.split("```").next().unwrap_or_default();
            serde_json::from_str(block).unwrap_or_else(|e| panic!("{e}: {block}"))
        })
        .collect()
}

/// The number after `before` in `text`, when " nodes" follows it.
fn promised_nodes(text: &str) -> Option<usize> {
    ["the widget has ", "lists the widget with "]
        .iter()
        .find_map(|before| {
            let rest = &text[text.find(before)? + before.len()..];
            rest.split_once(" nodes")?.0.parse().ok()
        })
}

#[test]
fn every_json_example_is_valid() {
    let mut widgets = 0;
    for (name, text) in DOCS {
        for block in json_blocks(text) {
            let errors = if block.get("root").is_some() {
                widgets += 1;
                validate_widget("example", &block).err()
            } else if block.get("rows").is_some() {
                validate_layout(&block).err()
            } else if block.get("type").is_some() {
                validate_widget("example", &json!({ "root": block })).err()
            } else {
                panic!("{name}: neither a widget, a layout nor a node: {block}")
            };
            assert_eq!(errors, None, "{name}");
        }
        if name.ends_with(".md") && !["AGENTS.md", "README.md"].contains(&name) {
            for word in ["## Acceptance checks", "ui_get_panel", "ui_screenshot"] {
                assert!(text.contains(word), "{name}: {word}");
            }
            let main = validate_widget("example", &json_blocks(text)[0]).unwrap();
            assert_eq!(Some(main.nodes), promised_nodes(text), "{name}");
        }
    }
    assert!(widgets >= 6);
}

#[test]
fn four_recipes_fit_on_one_panel() {
    let all: Map<String, Value> = ["countdown", "counter", "scoreboard", "soundboard"]
        .iter()
        .map(|name| {
            let (_, text) = DOCS.iter().find(|(n, _)| n.starts_with(name)).unwrap();
            (format!("widgets/{name}.json"), json_blocks(text)[0].clone())
        })
        .collect();
    let panel = compose(&files_from_json(&all), &Default::default());
    assert_eq!((panel.errors, panel.warnings), (vec![], vec![]));
    assert_eq!(panel.panel.unwrap()["widgets"].as_array().unwrap().len(), 4);
    assert_eq!(panel.actions.len(), 15);
}

#[test]
fn the_guide_states_the_limits_and_names_the_code_has() {
    for word in [
        "ui_get_panel",
        "ui_screenshot",
        "world.invoke",
        "timer.start",
        "state.add",
        "agent.cancel",
        "refused_actions",
        "lobby_say",
        "play_sound",
        "rules_unload",
        "64 KiB",
        "2 000",
        "256 keys",
        "16 KiB",
        "86400",
        "decimal1",
        "duration",
    ] {
        assert!(GUIDE.contains(word), "{word}");
    }
}
