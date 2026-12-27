//! Mirrors `web/src/world/rules/tableRules.test.ts` plus `tools/lobby-bridge/examples/07-goal-rules.json`.

use serde_json::{json, Value};
use vr_lobby_proto::WorldEvent;
use vr_lobby_rules::{
    match_event, parse_rules, parse_vars, run_rule, RuleEvent, RuleOp, RuleScalar, RuleVars,
    TableContext,
};

fn at(event: WorldEvent, tags: &[&str], other_tags: &[&str]) -> RuleEvent {
    RuleEvent {
        event,
        tags: tags.iter().map(|s| s.to_string()).collect(),
        other_tags: other_tags.iter().map(|s| s.to_string()).collect(),
    }
}

fn start_when() -> Value {
    json!({ "event": "start" })
}

fn refusal(rule: Value, vars: Value) -> String {
    let parsed_vars = match parse_vars(Some(&vars), "vars") {
        Ok(v) => v,
        Err(e) => return e.message,
    };
    match parse_rules(&json!([rule]), &parsed_vars) {
        Ok(_) => String::new(),
        Err(e) => e.message,
    }
}

struct CaptureCtx {
    vars: RuleVars,
    acts: Vec<(RuleOp, Value)>,
    logs: Vec<String>,
}

impl TableContext for CaptureCtx {
    fn vars_mut(&mut self) -> &mut RuleVars {
        &mut self.vars
    }

    fn act(&mut self, op: RuleOp, args: Value, _where_path: &str) {
        self.acts.push((op, args));
    }

    fn log(&mut self, line: String) {
        self.logs.push(line);
    }
}

fn fire(rule: Value, vars: Value, event: Option<WorldEvent>) -> CaptureCtx {
    let map = parse_vars(Some(&vars), "vars").unwrap();
    let parsed = parse_rules(&json!([rule]), &map).unwrap();
    let mut ctx = CaptureCtx {
        vars: map,
        acts: Vec::new(),
        logs: Vec::new(),
    };
    run_rule(&parsed[0], 0, event.as_ref(), &mut ctx);
    ctx
}

#[test]
fn checking_refusals() {
    let cases: Vec<(&str, Value, &str)> = vec![
        ("no list of actions", json!({ "when": start_when() }), "rules[0].do: must be a list"),
        ("no actions", json!({ "when": start_when(), "do": [] }), "rules[0].do: is empty"),
        (
            "typo in rule",
            json!({ "when": start_when(), "then": [] }),
            "rules[0]: unknown field \"then\"; allowed: when, if, do",
        ),
        (
            "typo in when",
            json!({ "when": { "event": "enter", "ID": "a" }, "do": [{ "say": "x" }] }),
            "when: unknown field \"ID\"",
        ),
        ("no event", json!({ "when": {}, "do": [{ "say": "x" }] }), "when.event: must be"),
        (
            "fast timer",
            json!({ "when": { "event": "timer", "every_s": 0.05 }, "do": [{ "say": "x" }] }),
            "every_s: must be a number of seconds from 0.1",
        ),
        (
            "timer without time",
            json!({ "when": { "event": "timer" }, "do": [{ "say": "x" }] }),
            "every_s",
        ),
        (
            "time without timer",
            json!({ "when": { "event": "enter", "every_s": 1 }, "do": [{ "say": "x" }] }),
            "only goes with",
        ),
        (
            "entity at start",
            json!({ "when": { "event": "start", "id": "a" }, "do": [{ "say": "x" }] }),
            "has no entity",
        ),
        (
            "other in grab",
            json!({ "when": { "event": "grab", "other": "a" }, "do": [{ "say": "x" }] }),
            "no other entity",
        ),
        (
            "peer_id in contact",
            json!({ "when": { "event": "contact", "peer_id": 0 }, "do": [{ "say": "x" }] }),
            "has no player",
        ),
        (
            "third player",
            json!({ "when": { "event": "grab", "peer_id": 2 }, "do": [{ "say": "x" }] }),
            "0 (the host) or 1",
        ),
        (
            "tick event",
            json!({ "when": { "event": "tick" }, "do": [{ "say": "x" }] }),
            "for scripts",
        ),
        (
            "rules event",
            json!({ "when": { "event": "rules" }, "do": [{ "say": "x" }] }),
            "not passed to rule sets",
        ),
        (
            "unknown var in add",
            json!({ "when": start_when(), "do": [{ "add": { "points": 1 } }] }),
            "rules[0].do[0].add: no variable \"points\"; declare it",
        ),
        (
            "unknown var in template",
            json!({ "when": start_when(), "do": [{ "say": "Hi {name}" }] }),
            "do[0].say: no variable \"name\"",
        ),
        (
            "unknown op",
            json!({ "when": start_when(), "if": [{ "var": "score", "op": "=", "value": 1 }], "do": [{ "say": "x" }] }),
            "if[0].op: must be one of ==",
        ),
        (
            "order on text",
            json!({ "when": start_when(), "if": [{ "var": "score", "op": "<", "value": "a" }], "do": [{ "say": "x" }] }),
            "must be a number for \"<\"",
        ),
        (
            "two actions in one",
            json!({ "when": start_when(), "do": [{ "say": "x", "remove": "a" }] }),
            "exactly one of",
        ),
        (
            "unknown action",
            json!({ "when": start_when(), "do": [{ "teleport": "a" }] }),
            "got \"teleport\"",
        ),
        (
            "bad patch color",
            json!({ "when": start_when(), "do": [{ "update": { "id": "a", "patch": { "material": { "color": "red" } } } }] }),
            "patch.material.color: must be a lower-case",
        ),
        (
            "bad patch with template",
            json!({ "when": start_when(), "do": [{ "update": { "id": "a", "patch": { "label": { "text": "{score}", "size": 9 } } } }] }),
            "patch.label.size",
        ),
        (
            "number as template",
            json!({ "when": start_when(), "do": [{ "spawn": { "scale": "{score}" } }] }),
            "entity.scale: must be a number",
        ),
        (
            "body without shape",
            json!({ "when": start_when(), "do": [{ "spawn": { "body": { "type": "dynamic" } } }] }),
            "has a body but no shape",
        ),
        (
            "built-in emit",
            json!({ "when": start_when(), "do": [{ "emit": { "name": "grab", "id": "a" } }] }),
            "\"grab\" is a built-in",
        ),
        (
            "id in start",
            json!({ "when": start_when(), "do": [{ "remove": "{id}" }] }),
            "{id} is not there in a \"start\" event",
        ),
        (
            "other in release",
            json!({ "when": { "event": "release" }, "do": [{ "remove": "{other}" }] }),
            "{other} is not there",
        ),
        (
            "bad entity id",
            json!({ "when": start_when(), "do": [{ "remove": "The Ball" }] }),
            "remove: id: must be 1-48",
        ),
        (
            "long say text",
            json!({ "when": start_when(), "do": [{ "say": "x".repeat(501) }] }),
            "1 to 500",
        ),
    ];

    for (label, rule, needle) in cases {
        let msg = refusal(rule, json!({ "score": 0 }));
        assert!(
            msg.contains(needle),
            "case '{label}': expected '{needle}' in '{msg}'"
        );
    }
}

#[test]
fn checking_limits_and_vars() {
    let rule = json!({ "when": start_when(), "do": [{ "say": "x" }] });
    let none = parse_vars(Some(&json!({})), "vars").unwrap();

    let err = parse_rules(&Value::Array(vec![rule.clone(); 65]), &none).unwrap_err();
    assert!(err.message.contains("has 65 rules, at most 64"));

    assert!(parse_rules(&json!([]), &none).unwrap_err().message.contains("is empty"));
    assert!(parse_rules(&json!("x"), &none).unwrap_err().message.contains("must be a list"));

    let err = parse_rules(
        &json!([{ "when": start_when(), "do": vec![json!({ "say": "x" }); 17] }]),
        &none,
    )
    .unwrap_err();
    assert!(err.message.contains("at most 16"));

    let big_rules = Value::Array(vec![
        json!({ "when": start_when(), "do": vec![json!({ "say": "x".repeat(400) }); 16] });
        64
    ]);
    let err = parse_rules(&big_rules, &none).unwrap_err();
    assert_eq!(err.code, "limit");
    assert!(err.message.contains("bytes of JSON"));

    let mut too_many = serde_json::Map::new();
    for i in 0..65 {
        too_many.insert(format!("v{i}"), json!(0));
    }
    assert!(parse_vars(Some(&Value::Object(too_many)), "vars")
        .unwrap_err()
        .message
        .contains("at most 64"));

    assert!(parse_vars(Some(&json!({ "a": "x".repeat(201) })), "vars")
        .unwrap_err()
        .message
        .contains("vars.a"));
    assert!(parse_vars(Some(&json!({ "a": { "b": 1 } })), "vars")
        .unwrap_err()
        .message
        .contains("vars.a"));
    assert!(parse_vars(Some(&json!({ "id": 1 })), "vars")
        .unwrap_err()
        .message
        .contains("taken"));
    assert!(parse_vars(Some(&json!({ "a-b": 1 })), "vars")
        .unwrap_err()
        .message
        .contains("not a valid name"));
    assert!(parse_vars(Some(&json!({ "__proto__": 1 })), "vars")
        .unwrap_err()
        .message
        .contains("not a valid name"));
}

#[test]
fn accepts_templates_in_ids_colors_and_texts() {
    let msg = refusal(
        json!({
            "when": { "event": "enter", "id": "goal" },
            "do": [
                {
                    "update": {
                        "id": "light-{n}",
                        "patch": {
                            "material": { "color": "{color}" },
                            "label": { "text": "{note}" },
                            "tags": ["{note}"]
                        }
                    }
                },
                { "remove": "{other}" },
                { "emit": { "name": "scored-{n}", "id": "{id}" } }
            ]
        }),
        json!({ "n": 1, "color": "", "note": "" }),
    );
    assert_eq!(msg, "");
}

#[test]
fn matching_and_reversed_contacts() {
    let enter = at(
        WorldEvent {
            name: "enter".into(),
            id: Some("goal".into()),
            other: Some("ball".into()),
            peer_id: None,
            data: None,
        },
        &["goal"],
        &["ball", "red"],
    );
    let vars = RuleVars::new();
    let check = |when: Value| -> bool {
        let parsed = parse_rules(&json!([{ "when": when, "do": [{ "say": "ok" }] }]), &vars).unwrap();
        match_event(&parsed[0].when, &enter).is_some()
    };
    assert!(check(json!({ "event": "enter" })));
    assert!(!check(json!({ "event": "leave" })));
    assert!(check(json!({ "event": "enter", "id": "goal" })));
    assert!(!check(json!({ "event": "enter", "id": "ball" })));
    assert!(check(json!({ "event": "enter", "other": "ball" })));
    assert!(check(json!({ "event": "enter", "tag": "goal", "other_tag": "red" })));
    assert!(!check(json!({ "event": "enter", "other_tag": "blue" })));

    let touch = at(
        WorldEvent {
            name: "contact".into(),
            id: Some("block".into()),
            other: Some("ball".into()),
            peer_id: None,
            data: None,
        },
        &["block"],
        &["ball"],
    );
    let parsed_id = parse_rules(
        &json!([{ "when": { "event": "contact", "id": "ball" }, "do": [{ "say": "ok" }] }]),
        &vars,
    )
    .unwrap();
    let turned = match_event(&parsed_id[0].when, &touch).unwrap();
    assert_eq!(turned.event.id.as_deref(), Some("ball"));
    assert_eq!(turned.event.other.as_deref(), Some("block"));

    let parsed_tag = parse_rules(
        &json!([{ "when": { "event": "contact", "tag": "ball", "other_tag": "block" }, "do": [{ "say": "ok" }] }]),
        &vars,
    )
    .unwrap();
    assert_eq!(
        match_event(&parsed_tag[0].when, &touch).unwrap().event.id.as_deref(),
        Some("ball")
    );

    let parsed_any = parse_rules(
        &json!([{ "when": { "event": "contact" }, "do": [{ "say": "ok" }] }]),
        &vars,
    )
    .unwrap();
    assert_eq!(
        match_event(&parsed_any[0].when, &touch).unwrap().event.id.as_deref(),
        Some("block")
    );

    let parsed_miss = parse_rules(
        &json!([{ "when": { "event": "contact", "id": "wall" }, "do": [{ "say": "ok" }] }]),
        &vars,
    )
    .unwrap();
    assert!(match_event(&parsed_miss[0].when, &touch).is_none());

    let grab = at(
        WorldEvent {
            name: "grab".into(),
            id: Some("ball".into()),
            other: None,
            peer_id: Some(1),
            data: None,
        },
        &[],
        &[],
    );
    let p1 = parse_rules(
        &json!([{ "when": { "event": "grab", "peer_id": 1 }, "do": [{ "say": "ok" }] }]),
        &vars,
    )
    .unwrap();
    let p0 = parse_rules(
        &json!([{ "when": { "event": "grab", "peer_id": 0 }, "do": [{ "say": "ok" }] }]),
        &vars,
    )
    .unwrap();
    assert!(match_event(&p1[0].when, &grab).is_some());
    assert!(match_event(&p0[0].when, &grab).is_none());
}

#[test]
fn running_conditions_order_templates_and_errors() {
    let cond_cases = vec![
        ("==", json!(2), json!(2), true),
        ("==", json!(2), json!("2"), false),
        ("!=", json!(2), json!(3), true),
        ("<", json!(2), json!(3), true),
        ("<", json!(3), json!(3), false),
        ("<=", json!(3), json!(3), true),
        (">", json!(4), json!(3), true),
        (">=", json!(3), json!(3), true),
        ("==", json!(true), json!(true), true),
        ("==", json!("red"), json!("red"), true),
    ];
    for (op, have, val, yes) in cond_cases {
        let ctx = fire(
            json!({ "when": start_when(), "if": [{ "var": "v", "op": op, "value": val }], "do": [{ "say": "yes" }] }),
            json!({ "v": have }),
            None,
        );
        assert_eq!(ctx.acts.len() == 1, yes, "{have} {op} {val}");
    }

    assert!(fire(
        json!({ "when": start_when(), "if": [{ "var": "a", "op": "==", "value": 1 }, { "var": "b", "op": "==", "value": 1 }], "do": [{ "say": "x" }] }),
        json!({ "a": 1, "b": 2 }),
        None,
    )
    .acts
    .is_empty());

    assert!(fire(
        json!({ "when": start_when(), "if": [{ "var": "a", "op": ">", "value": 1 }], "do": [{ "say": "x" }] }),
        json!({ "a": "zzz" }),
        None,
    )
    .acts
    .is_empty());

    let ctx = fire(
        json!({
            "when": { "event": "enter" },
            "do": [
                { "add": { "score": 1 } },
                { "set": { "last": "{other}" } },
                { "update": { "id": "board", "patch": { "label": { "text": "{score} ({last})", "size": 0.2 } } } },
                { "remove": "{other}" },
                { "physics": { "engine": "none", "gravity": [0, 0, 0] } }
            ]
        }),
        json!({ "score": 1, "last": "" }),
        Some(WorldEvent {
            name: "enter".into(),
            id: Some("goal".into()),
            other: Some("ball".into()),
            peer_id: None,
            data: None,
        }),
    );
    assert_eq!(ctx.vars.get("score"), Some(&RuleScalar::Number(2.0)));
    assert_eq!(ctx.vars.get("last"), Some(&RuleScalar::String("ball".into())));
    assert_eq!(ctx.acts.len(), 3);
    assert_eq!(
        ctx.acts[0],
        (
            RuleOp::Update,
            json!({ "id": "board", "patch": { "label": { "text": "2 (ball)", "size": 0.2 } } })
        )
    );
    assert_eq!(ctx.acts[1], (RuleOp::Remove, json!("ball")));

    // Single-pass substitution: never re-scans or evaluates templates.
    let safe = fire(
        json!({ "when": start_when(), "do": [{ "say": "{a} ${1+1} {b}" }] }),
        json!({ "a": "{b}", "b": "$& ${alert(1)}" }),
        None,
    );
    assert_eq!(safe.acts, vec![(RuleOp::Say, json!("{b} ${1+1} $& ${alert(1)}"))]);
    assert!(refusal(
        json!({ "when": start_when(), "do": [{ "say": "{constructor}" }] }),
        json!({})
    )
    .contains("no variable \"constructor\""));

    // Rounding 0.1 + 0.2 -> "0.3".
    let dec = fire(
        json!({ "when": start_when(), "do": [{ "add": { "n": 0.2 } }, { "say": "{n}" }] }),
        json!({ "n": 0.1 }),
        None,
    );
    assert_eq!(dec.acts, vec![(RuleOp::Say, json!("0.3"))]);

    // Overflow & invalid var updates logged.
    let long = fire(
        json!({ "when": start_when(), "do": [{ "set": { "a": "{a}{a}" } }] }),
        json!({ "a": "x".repeat(150) }),
        None,
    );
    assert!(long.logs[0].contains("longer than 200"));

    let bad_add = fire(
        json!({ "when": start_when(), "do": [{ "set": { "n": "two" } }, { "add": { "n": 1 } }] }),
        json!({ "n": 1 }),
        None,
    );
    assert!(bad_add.logs[0].contains("rules[0].do[1].add: \"n\" is \"two\""));

    let huge = fire(
        json!({ "when": start_when(), "do": [{ "add": { "n": 1e308 } }] }),
        json!({ "n": 1.7e308 }),
        None,
    );
    assert_eq!(huge.vars.get("n"), Some(&RuleScalar::Number(1.7e308)));
}

#[test]
fn parses_and_runs_example_07_goal_rules() {
    let raw = include_str!("../../../../tools/lobby-bridge/examples/07-goal-rules.json");
    let doc: Value = serde_json::from_str(raw).unwrap();
    let load_step = doc["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["op"] == "rules_load")
        .unwrap();
    let args = &load_step["args"];
    let mut vars = parse_vars(args.get("vars"), "vars").unwrap();
    let rules = parse_rules(&args["rules"], &vars).unwrap();
    assert_eq!(rules.len(), 4);

    // Simulate entering hoop with hoop-ball while not held -> score reaches 1, updates board, resets, emits goal.
    let enter = at(
        WorldEvent {
            name: "enter".into(),
            id: Some("hoop".into()),
            other: Some("hoop-ball".into()),
            peer_id: None,
            data: None,
        },
        &[],
        &["hoop-ball"],
    );
    assert!(match_event(&rules[2].when, &enter).is_some());
    let mut ctx = CaptureCtx {
        vars: vars.clone(),
        acts: Vec::new(),
        logs: Vec::new(),
    };
    run_rule(&rules[2], 2, Some(&enter.event), &mut ctx);
    assert_eq!(ctx.vars.get("score"), Some(&RuleScalar::Number(1.0)));
    assert_eq!(ctx.acts.len(), 3);
    assert_eq!(ctx.acts[0].0, RuleOp::Update);
    assert_eq!(ctx.acts[0].1["patch"]["label"]["text"], "1");
    assert_eq!(ctx.acts[1], (RuleOp::Reset, json!("hoop-ball")));
    assert_eq!(ctx.acts[2], (RuleOp::Emit, json!({ "name": "goal", "id": "hoop-ball" })));

    // At score 5, goal rule announces and resets score to 0.
    vars.insert("score".into(), RuleScalar::Number(5.0));
    let mut ctx2 = CaptureCtx {
        vars,
        acts: Vec::new(),
        logs: Vec::new(),
    };
    run_rule(&rules[3], 3, None, &mut ctx2);
    assert_eq!(ctx2.vars.get("score"), Some(&RuleScalar::Number(0.0)));
    assert_eq!(ctx2.acts[0], (RuleOp::Say, json!("Five goals! Starting again from zero.")));
    assert_eq!(ctx2.acts[1].1["patch"]["label"]["text"], "0");
}
