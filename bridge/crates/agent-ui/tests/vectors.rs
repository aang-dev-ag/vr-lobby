//! The vectors of `protocol/agent-ui-vectors.json`, which `web/` loads too, and the cases that the
//! vectors cannot express.

use std::sync::LazyLock;

use serde_json::{Value, json};
use vr_lobby_agent_ui::*;

static VECTORS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../protocol/agent-ui-vectors.json"))
        .expect("the vectors are JSON")
});

fn list(name: &str) -> &'static [Value] {
    VECTORS[name].as_array().expect("a list of vectors")
}

/// JSON equality that, as JavaScript's, does not tell `1` from `1.0`.
fn same(a: &Value, b: &Value) -> bool {
    canonical(a) == canonical(b)
}

#[test]
fn every_vector_is_run() {
    let count: usize = ["widgets", "layouts", "compose", "formats", "sanitize"]
        .iter()
        .map(|name| list(name).len())
        .sum();
    assert!(count >= 284, "{count}");
}

#[test]
fn widgets_are_accepted_or_refused_as_the_contract_says() {
    for v in list("widgets") {
        let name = v["name"].as_str().unwrap();
        let id = v["id"].as_str().unwrap();
        let result = validate_widget(id, &v["file"]);
        assert_eq!(
            result.is_ok(),
            v["valid"] == true,
            "{name}: {:?}",
            result.as_ref().err()
        );
        match result {
            Err(errors) => {
                let wanted = v["error_contains"].as_str().unwrap();
                assert!(
                    errors.iter().any(|e| e.contains(wanted)),
                    "{name}: {errors:?}"
                );
                assert!(
                    errors.iter().all(|e| e.starts_with("widgets/")),
                    "{name}: {errors:?}"
                );
            }
            Ok(widget) if v.get("normalized").is_some() => {
                assert!(
                    same(&widget.widget, &v["normalized"]),
                    "{name}: {} != {}",
                    widget.widget,
                    v["normalized"]
                );
                assert!(
                    same(&json!(widget.defaults), &v["defaults"]),
                    "{name}: {:?}",
                    widget.defaults
                );
                // What was checked once stays valid and the same when checked again.
                let mut again = v["normalized"].as_object().unwrap().clone();
                again.remove("id");
                let again = validate_widget(id, &again.into()).expect(name);
                assert!(same(&again.widget, &v["normalized"]), "{name}");
            }
            Ok(_) => {}
        }
    }
}

#[test]
fn layouts() {
    for v in list("layouts") {
        let name = v["name"].as_str().unwrap();
        let result = validate_layout(&v["file"]);
        assert_eq!(result.is_ok(), v["valid"] == true, "{name}");
        match result {
            Ok(layout) => assert!(same(&layout.to_json(), &v["normalized"]), "{name}"),
            Err(errors) => {
                let wanted = v["error_contains"].as_str().unwrap();
                assert!(
                    errors.iter().any(|e| e.contains(wanted)),
                    "{name}: {errors:?}"
                );
            }
        }
    }
}

#[test]
fn composing_files_into_a_panel() {
    for v in list("compose") {
        let name = v["name"].as_str().unwrap();
        let files = files_from_json(v["files"].as_object().unwrap());
        let result = compose(&files, &ValidCache::new());
        let panel = result.panel.unwrap_or(Value::Null);
        assert!(
            same(&panel, &v["panel"]),
            "{name}: {panel} != {}",
            v["panel"]
        );
        assert_eq!(
            result.errors.len() as u64,
            v["error_count"].as_u64().unwrap(),
            "{name}: {:?}",
            result.errors
        );
        assert_eq!(
            result.warnings.len() as u64,
            v["warning_count"].as_u64().unwrap(),
            "{name}: {:?}",
            result.warnings
        );
    }
}

#[test]
fn formats_and_text_cleaning() {
    for v in list("formats") {
        let format = v["format"].as_str().unwrap_or("text");
        assert_eq!(
            format_value(v.get("value"), format),
            v["text"].as_str().unwrap(),
            "{v}"
        );
    }
    for v in list("sanitize") {
        let keep = v["keep_newlines"] == true;
        assert_eq!(
            sanitize_text(v["in"].as_str().unwrap(), keep),
            v["out"].as_str().unwrap(),
            "{v}"
        );
    }
    assert_eq!(format_value(Some(&json!({})), "text"), MISSING);
    assert_eq!(format_value(None, "integer"), MISSING);
}

fn column(children: Vec<Value>) -> Value {
    json!({ "type": "column", "children": children })
}

fn say(id: &str, bytes: usize) -> Value {
    json!({ "type": "button", "id": id, "label": id,
        "action": { "kind": "world.invoke", "op": "say", "args": { "text": "x".repeat(bytes) } } })
}

fn files(record: Value) -> UiFiles {
    files_from_json(record.as_object().unwrap())
}

#[test]
fn a_widget_file_and_the_composed_document_may_be_at_most_64_kib() {
    let ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    let big = json!({ "root": column(ids[..8].iter().map(|id| say(id, 8000)).collect()) });
    assert!(validate_widget("big", &big).is_ok());
    let too_big = json!({ "root": column(ids.iter().map(|id| say(id, 8000)).collect()) });
    let errors = validate_widget("big", &too_big).unwrap_err();
    assert!(errors[0].starts_with("widgets/big.json: is "), "{errors:?}");
    assert!(
        errors[0].ends_with("bytes; a widget file may be at most 65536"),
        "{errors:?}"
    );
    assert!(validate_layout(&json!({ "rows": [["a"]], "title": "x".repeat(70_000) })).is_err());

    // Two widgets that each fit, but not together: the later one is left out and named.
    let half = json!({ "root": column(ids[..5].iter().map(|id| say(id, 8000)).collect()) });
    let result = compose(
        &files(
            json!({ "widgets/a.json": half, "widgets/b.json": half, "widgets/c.json": { "root": { "type": "divider" } } }),
        ),
        &ValidCache::new(),
    );
    assert_eq!(
        result
            .widgets
            .iter()
            .map(|w| w.id.as_str())
            .collect::<Vec<_>>(),
        ["a"]
    );
    assert_eq!(result.errors.len(), 2);
    assert!(
        result.errors[0].starts_with(
            "widgets/c.json: left out: the panel as JSON would be more than 65536 bytes"
        )
    );
    assert_eq!(
        result.actions.keys().collect::<Vec<_>>(),
        ["a/a", "a/b", "a/c", "a/d", "a/e"]
    );
}

#[test]
fn the_validators_never_panic() {
    let mut nested = json!({ "type": "divider" });
    for _ in 0..400 {
        nested = column(vec![nested]);
    }
    let junk = [
        Value::Null,
        json!(0),
        json!(""),
        json!([[]]),
        json!({}),
        json!({ "root": null }),
        json!({ "root": [] }),
        json!({ "root": { "type": {} } }),
        json!({ "root": { "type": "column", "children": "x" } }),
        json!({ "defaults": { "toString": 1, "constructor": 2 }, "root": { "type": "divider" } }),
    ];
    for j in &junk {
        let _ = validate_widget("w", j);
        let _ = validate_layout(j);
        let record = files(json!({ "layout.json": j, "widgets/a.json": j }));
        let _ = compose(&record, &ValidCache::new());
    }
    let deep = json!({ "root": nested.clone() });
    assert!(validate_widget("w", &deep).is_err());
    let args = json!({ "root": { "type": "button", "id": "a", "label": "a",
        "action": { "kind": "world.invoke", "op": "say", "args": nested } } });
    assert!(validate_widget("w", &args).is_err());

    // Many errors are cut short.
    let wrong = || column((0..3).map(|_| json!({ "type": "x" })).collect());
    let many = json!({ "root": column((0..16).map(|_| wrong()).collect()) });
    let errors = validate_widget("w", &many).unwrap_err();
    assert!(
        errors.len() <= 25 && errors.last().unwrap().ends_with(" more"),
        "{errors:?}"
    );
}

#[test]
fn a_widget_reports_its_controls_keys_timers_and_counts() {
    let v = list("widgets").iter().find(|v| v["id"] == "all").unwrap();
    let result = validate_widget("all", &v["file"]).unwrap();
    assert_eq!((result.nodes, result.actions), (18, 3));
    assert_eq!(
        result
            .controls
            .iter()
            .map(|c| c["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["go", "on", "level"]
    );
    for key in ["all.goal", "all.touched", "all.name"] {
        assert!(result.keys.contains(key), "{key}");
    }
    let timer = validate_widget(
        "t",
        &json!({ "root": { "type": "button", "id": "a", "label": "a",
        "action": { "kind": "timer.start", "key": "egg" } } }),
    )
    .unwrap();
    assert_eq!(timer.timers.iter().collect::<Vec<_>>(), ["egg"]);
    assert_eq!(
        timer.keys.iter().collect::<Vec<_>>(),
        ["egg.running", "egg.remaining", "egg.total", "egg.done"]
    );
}

#[test]
fn an_invalid_file_keeps_its_last_valid_version_and_a_removed_one_goes() {
    let good = json!({ "title": "one", "root": { "type": "label", "text": "first" } });
    let first = compose(
        &files(
            json!({ "widgets/a.json": good, "layout.json": { "title": "mine", "rows": [["a"]] } }),
        ),
        &ValidCache::new(),
    );
    assert!(first.errors.is_empty());

    let mut broken_files =
        files(json!({ "layout.json": { "rows": 5 }, "widgets/b.json": { "root": 1 } }));
    broken_files.insert(
        "widgets/a.json".into(),
        UiFile::Unreadable("is not valid JSON".into()),
    );
    let broken = compose(&broken_files, &first.valid);
    assert_eq!(broken.panel, first.panel);
    assert_eq!(broken.errors.len(), 3);
    assert!(
        broken
            .errors
            .contains(&"widgets/a.json: is not valid JSON".to_string())
    );
    assert_eq!(
        broken
            .warnings
            .iter()
            .filter(|w| w.contains("last valid version"))
            .count(),
        2
    );

    // Still broken a second time: the memory is handed on.
    let mut only_a = UiFiles::new();
    only_a.insert(
        "widgets/a.json".into(),
        UiFile::Unreadable("is not valid JSON".into()),
    );
    let still = compose(&only_a, &broken.valid);
    assert_eq!(
        still.panel.as_ref().unwrap()["widgets"],
        first.panel.as_ref().unwrap()["widgets"]
    );
    assert_eq!(still.panel.as_ref().unwrap()["title"], "agent panel");

    let fixed = compose(
        &files(json!({ "widgets/a.json": { "root": { "type": "label", "text": "second" } } })),
        &still.valid,
    );
    assert!(fixed.errors.is_empty());
    assert_eq!(
        fixed.panel.as_ref().unwrap()["widgets"][0]["root"]["text"],
        "second"
    );

    let gone = compose(&UiFiles::new(), &fixed.valid);
    assert!(gone.panel.is_none());
    assert!(compose(&only_a, &gone.valid).panel.is_none());
}

#[test]
fn defaults_keys_and_actions_of_the_widgets_shown() {
    let result = compose(
        &files(json!({
            "widgets/a.json": { "defaults": { "shared": 1, "a.x": "a" }, "root": column(vec![json!({ "type": "toggle", "id": "t", "bind": "a.on" })]) },
            "widgets/b.json": { "defaults": { "shared": 2 }, "root": column(vec![json!({ "type": "button", "id": "go", "label": "go", "action": { "kind": "timer.start", "key": "b" } })]) },
            "widgets/c.json": { "defaults": { "c.x": 1 }, "root": { "type": "nope" } },
        })),
        &ValidCache::new(),
    );
    assert_eq!(json!(result.defaults), json!({ "shared": 1, "a.x": "a" }));
    assert_eq!(result.warnings.len(), 1);
    assert_eq!(result.actions.keys().collect::<Vec<_>>(), ["a/t", "b/go"]);
    assert!(result.actions["a/t"].action.is_none());
    assert_eq!(
        result.actions["b/go"].action.as_ref().unwrap()["kind"],
        "timer.start"
    );
    assert!(
        result.keys.contains("b.remaining")
            && result.keys.contains("a.on")
            && !result.keys.contains("c.x")
    );
    assert_eq!(result.node_count, 4);
}
