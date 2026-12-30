use super::*;
use serde_json::json;

fn names(hosted: bool) -> Vec<String> {
    let tools = ToolSet::as_built().tools(hosted, Some(""));
    tools.iter().map(|t| t.name.to_string()).collect()
}

fn args(v: Value) -> Map<String, Value> {
    v.as_object().unwrap().clone()
}

fn file_tool(toml: &str) -> Result<FileTool, String> {
    let spec: FileToolSpec = toml::from_str(toml).map_err(|e| e.message().to_owned())?;
    spec.checked()
}

#[test]
fn all_room_tools_and_the_panel_ones_for_the_hosted_agent() {
    let set = ToolSet::as_built();
    assert_eq!(names(false).len(), 41);
    assert_eq!(names(true).len(), 38 + 8);
    for name in NOT_HOSTED {
        assert!(names(false).contains(&name.to_owned()), "{name}");
        assert!(!names(true).contains(&name.to_owned()), "{name}");
    }
    assert!(!names(false).iter().any(|n| n.starts_with("ui_")));
    assert!(set.instructions(true).contains("ui_get_guide"));
    for name in names(true).iter().chain(&names(false)) {
        assert!(set.exists(name), "{name}");
    }
    assert!(set.from_files().is_empty());
    let unasked = set.unasked();
    assert_eq!(unasked.len(), crate::hosted::UNASKED_ROOM_TOOLS.len());
    for (unasked, built_in) in unasked.iter().zip(crate::hosted::UNASKED_ROOM_TOOLS) {
        assert_eq!(unasked, built_in);
    }
}

#[test]
fn puppet_voice_is_offered_with_voices_only_and_names_them() {
    let set = ToolSet::as_built();
    let voice = |choice| {
        let tools = set.tools(false, choice);
        tools.into_iter().find(|t| t.name == NEEDS_VOICES)
    };
    assert!(voice(None).is_none());
    assert!(!set.has(NEEDS_VOICES, false, false) && set.has(NEEDS_VOICES, false, true));
    let described = voice(Some(" The voices: a, b.")).and_then(|t| t.description);
    assert!(described.unwrap().ends_with("as voice. The voices: a, b."));
}

#[test]
fn arguments_are_held_to_the_schema() {
    let set = ToolSet::as_built();
    let spawn = args(json!({ "id": "ball", "pos": [0, 1, 0] }));
    assert!(set.validate("world_spawn", &spawn).is_ok());
    for bad in [
        json!({ "colour": 1 }),
        json!({ "id": "Ball" }),
        json!({ "pos": [0, 1] }),
        json!({ "shape": { "kind": "cube", "size": [1] } }),
    ] {
        assert!(
            set.validate("world_spawn", &args(bad.clone())).is_err(),
            "{bad}"
        );
    }
    let patch = args(json!({ "id": "a", "patch": { "label": null } }));
    assert!(set.validate("world_update", &patch).is_ok());
    assert!(set.validate("lobby_say", &args(json!({}))).is_err());
}

/// What each tool sent the page when its arm was written out in `room.rs` and `puppets.rs`: the
/// op, the arguments around `{"id": "a", "at": [0, 1, 2]}` from the agent `agent-1` in the
/// conversation `c2`, and the seconds the page has. `None`: the bridge does the work itself.
#[test]
fn every_tool_sends_the_page_what_it_always_did() {
    let given = json!({ "id": "a", "at": [0, 1, 2] });
    let own = json!({ "id": "a", "at": [0, 1, 2], "by": "agent-1", "convo": "c2" });
    type Sent = Option<(&'static str, Value, u64)>;
    let golden: [(&str, Sent); 41] = [
        ("world_spawn", Some(("spawn", json!({ "spec": given }), 5))),
        ("world_update", Some(("update", given.clone(), 5))),
        ("world_remove", Some(("remove", given.clone(), 5))),
        ("world_clear", Some(("clear", json!({}), 5))),
        ("world_get", Some(("get", json!({}), 5))),
        (
            "world_set_physics",
            Some(("set_physics", json!({ "physics": given }), 5)),
        ),
        ("world_events", None),
        ("lobby_next_request", None),
        ("lobby_say", None),
        ("lobby_set_name", None),
        ("lobby_lead", None),
        ("lobby_task", None),
        ("world_upload_asset", None),
        ("world_assets", Some(("asset_list", json!({}), 5))),
        ("world_play_sound", Some(("play_sound", given.clone(), 5))),
        ("lobby_screenshot", None),
        ("lobby_get_picture", None),
        ("puppet_list", None),
        ("puppet_voice", None),
        ("puppet_spawn", Some(("puppet_spawn", given.clone(), 5))),
        ("puppet_move_to", Some(("puppet_move", own.clone(), 15))),
        ("puppet_look_at", Some(("puppet_look", own.clone(), 5))),
        ("puppet_remove", Some(("puppet_remove", given.clone(), 5))),
        ("puppet_grab", Some(("puppet_grab", own.clone(), 15))),
        ("puppet_release", Some(("puppet_release", own.clone(), 15))),
        ("puppet_throw", Some(("puppet_throw", own.clone(), 5))),
        ("puppet_reach", Some(("puppet_reach", own.clone(), 5))),
        ("puppet_catch", Some(("puppet_catch", own.clone(), 5))),
        ("puppet_sense", Some(("puppet_sense", own.clone(), 5))),
        ("rules_load", None),
        ("behavior_list", None),
        ("behavior_save", None),
        ("behavior_remove", None),
        ("rules_unload", Some(("rules_unload", given.clone(), 5))),
        ("rules_list", Some(("rules_list", json!({}), 5))),
        ("window_help", Some(("window_help", given.clone(), 5))),
        (
            "window_show",
            Some((
                "window_show",
                json!({ "id": "a", "at": [0, 1, 2], "by": "agent-1" }),
                5,
            )),
        ),
        ("window_patch", Some(("window_patch", given.clone(), 5))),
        ("window_close", Some(("window_close", given.clone(), 5))),
        ("window_list", Some(("window_list", given.clone(), 5))),
        ("world_build", Some(("world_build", given.clone(), 5))),
    ];
    let set = ToolSet::as_built();
    assert_eq!(names(false), golden.each_ref().map(|(name, _)| *name));
    for (name, sent) in golden {
        let got = match set.run(name).unwrap() {
            Run::Page(page) => {
                let (op, sent, timeout) = page
                    .request(&args(given.clone()), "agent-1", Some("c2"))
                    .unwrap();
                Some((op, sent, timeout.as_secs()))
            }
            Run::Builtin(builtin) => {
                assert_eq!(
                    BUILTINS.iter().find(|(n, _)| *n == name).unwrap().1,
                    *builtin
                );
                None
            }
        };
        assert_eq!(got, sent, "{name}");
    }
    for name in names(true).iter().filter(|n| n.starts_with("ui_")) {
        assert_eq!(set.run(name), Some(&Run::Builtin(Builtin::Ui)), "{name}");
    }
}

#[test]
fn who_calls_and_which_target_are_as_they_were() {
    let set = ToolSet::as_built();
    let page = |name: &str| match set.run(name).unwrap() {
        Run::Page(page) => page.clone(),
        Run::Builtin(_) => panic!("{name}"),
    };
    // An agent that is not hosted has no conversation, and what it gives as `by` is not kept.
    let (_, sent, _) = page("puppet_reach")
        .request(&args(json!({ "by": "someone" })), "agent-1", None)
        .unwrap();
    assert_eq!(sent, json!({ "by": "agent-1" }));
    for name in ["puppet_look_at", "puppet_throw"] {
        for bad in [json!({}), json!({ "at": [0, 0, 0], "player": "local" })] {
            let refused = page(name).request(&args(bad), "a", None).unwrap_err();
            assert_eq!(refused.message, "give exactly one of at, entity and player");
        }
    }
}

#[test]
fn a_file_adds_a_tool_that_the_page_carries_out_and_it_is_asked_about() {
    let fog = file_tool(
        r#"
        name = "world_fog"
        description = "Sets the fog."
        run = { page = "set_fog", under = "fog", caller = "agent" }
        [schema]
        type = "object"
        properties = { density = { type = "number" } }
        additionalProperties = false
        "#,
    )
    .unwrap();
    let get = file_tool("name = \"world_get\"\ndescription = \"Mine.\"\nrun = { page = \"get\" }");
    let own = ToolOverrides {
        unasked: vec!["world_fog".into()],
        ..ToolOverrides::default()
    };
    let set = ToolSet::build(vec![fog, get.unwrap()], Ok(own));
    assert_eq!(set.tools(false, None).len(), 41);
    assert_eq!(set.tools(true, None).len(), 38 + 8);
    assert_eq!(set.from_files(), ["world_fog", "world_get"]);
    let Some(Run::Page(page)) = set.run("world_fog") else {
        panic!()
    };
    let given = args(json!({ "density": 0.5, "by": "x", "convo": "c9" }));
    let (op, sent, _) = page.request(&given, "agent-1", Some("c2")).unwrap();
    assert_eq!(
        (op, sent),
        (
            "set_fog",
            json!({ "fog": { "density": 0.5 }, "by": "agent-1" })
        )
    );
    assert!(
        set.validate("world_fog", &args(json!({ "density": "thick" })))
            .is_err()
    );
    // The one the owner listed is used without asking; the changed built-in one no longer is.
    let unasked = set.unasked();
    assert!(unasked.contains(&"world_fog".to_owned()));
    assert!(!unasked.contains(&"world_get".to_owned()));
    assert!(unasked.contains(&"world_spawn".to_owned()));
    let described = set
        .tools(true, None)
        .into_iter()
        .find(|t| t.name == "world_get");
    assert_eq!(described.unwrap().description.as_deref(), Some("Mine."));
    assert!(
        ToolSet::build(Vec::new(), Err("broken".into()))
            .unasked()
            .is_empty()
    );
}

#[test]
fn a_file_cannot_reach_what_the_bridge_keeps_to_itself() {
    for (toml, why) in [
        (
            "name = \"lobby_say\"\ndescription = \"x\"\nrun = { page = \"get\" }",
            "itself",
        ),
        (
            "name = \"ui_more\"\ndescription = \"x\"\nrun = { page = \"get\" }",
            "panel",
        ),
        (
            "name = \"my_tool\"\ndescription = \"x\"\nrun = { builtin = \"lobby_say\" }",
            "builtin",
        ),
        (
            "name = \"my_tool\"\ndescription = \"x\"\nrun = { page = \"room_caption\" }",
            "keeps",
        ),
        (
            "name = \"my_tool\"\ndescription = \"x\"\nrun = { page = \"get\", under = \"by\" }",
            "set by",
        ),
        (
            "name = \"my_tool\"\ndescription = \"x\"\nrun = { page = \"Get It\" }",
            "op",
        ),
        (
            "name = \"my_tool\"\ndescription = \" \"\nrun = { page = \"get\" }",
            "description",
        ),
        (
            "name = \"my_tool\"\ndescription = \"x\"\nrun = { page = \"get\" }\nschema = { type = \"array\" }",
            "object",
        ),
        (
            "name = \"my_tool\"\ndescription = \"x\"\nrun = { page = \"get\", unasked = true }",
            "unknown field",
        ),
        (
            "name = \"my_tool\"\ndescription = \"x\"\nunasked = true\nrun = { page = \"get\" }",
            "unknown field",
        ),
    ] {
        let refused = file_tool(toml).err().unwrap_or_else(|| panic!("{toml}"));
        assert!(refused.contains(why), "{refused}");
    }
}
