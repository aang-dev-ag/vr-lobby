//! Puppets, saved behaviors and rule-set wakes, over MCP with a stand-in for the page.

mod common;

use common::*;
use serde_json::{Value, json};

fn last_op(page: &FakePage) -> (String, Value) {
    page.ops.lock().unwrap().last().unwrap().clone()
}

#[tokio::test]
async fn puppet_tools_become_page_ops() {
    let node = start().await;
    let page = FakePage::connect(&node).await;
    let client = mcp_client(&mcp_url(&node)).await;

    for (tool, args, op) in [
        (
            "puppet_spawn",
            json!({ "pos": [0, 1.2, 0] }),
            "puppet_spawn",
        ),
        (
            "puppet_move_to",
            json!({ "pos": [1, 1.2, 0] }),
            "puppet_move",
        ),
        ("puppet_look_at", json!({ "player": "mine" }), "puppet_look"),
        ("puppet_grab", json!({ "entity": "ball" }), "puppet_grab"),
        ("puppet_release", json!({}), "puppet_release"),
        ("puppet_throw", json!({ "entity": "goal" }), "puppet_throw"),
        ("puppet_reach", json!({ "at": null }), "puppet_reach"),
        ("puppet_catch", json!({ "tag": "ball" }), "puppet_catch"),
        ("puppet_sense", json!({ "id": "p1" }), "puppet_sense"),
        ("puppet_remove", json!({ "id": "p1" }), "puppet_remove"),
    ] {
        ok(&client, tool, args.clone()).await;
        // An agent that is not hosted names no conversation. The ops that can mean its own body
        // say who calls; the others go as they are.
        let mut sent = args;
        if !matches!(tool, "puppet_spawn" | "puppet_remove") {
            sent["by"] = json!("a1");
        }
        assert_eq!(last_op(&page), (op.to_owned(), sent), "{tool}");
    }

    let sent = page.ops.lock().unwrap().len();
    for tool in ["puppet_look_at", "puppet_throw"] {
        let both = call(&client, tool, json!({ "entity": "a", "player": "mine" })).await;
        assert!(text(&both).contains("exactly one of"), "{}", text(&both));
    }
    assert_eq!(page.ops.lock().unwrap().len(), sent);

    let args = json!({ "view": "puppet", "puppet": "p1" });
    let shot = call(&client, "lobby_screenshot", args).await;
    assert!(text(&shot).contains("from the eyes of the puppet"));
    assert_eq!(
        last_op(&page).1,
        json!({ "view": "puppet", "puppet": "p1", "width": 768, "by": "a1" })
    );
    // The body's voice is looked up for the agent that speaks.
    ok(&client, "puppet_list", json!({})).await;
    assert_eq!(
        last_op(&page),
        ("puppet_list".to_owned(), json!({ "by": "a1" }))
    );
    node.shutdown().await;
}

#[tokio::test]
async fn a_behavior_stands_for_its_script_and_variables() {
    let node = start().await;
    let dir = tempfile::tempdir().unwrap();
    node.hub.behaviors.keep_in(dir.path().join("behaviors"));
    let page = FakePage::connect(&node).await;
    let client = mcp_client(&mcp_url(&node)).await;

    let list = ok(&client, "behavior_list", json!({})).await;
    assert_eq!(list["behaviors"][0]["name"], "follow");
    ok(
        &client,
        "rules_load",
        json!({ "name": "tail", "behavior": "follow", "vars": { "puppet": "p1" } }),
    )
    .await;
    let (op, args) = last_op(&page);
    assert_eq!(op, "rules_load");
    assert_eq!(args["name"], "tail");
    assert_eq!(args.get("behavior"), None);
    assert!(args["script"].as_str().unwrap().contains("world.puppet"));
    assert_eq!(args["vars"]["puppet"], "p1");
    assert_eq!(args["vars"]["player"], "mine");

    let both = call(
        &client,
        "rules_load",
        json!({ "name": "x", "behavior": "follow", "script": "1" }),
    )
    .await;
    assert!(text(&both).contains("not several"), "{}", text(&both));

    let circle = json!({ "name": "circle", "about": "Goes round.", "script": "// round", "vars": { "radius": 1 } });
    ok(&client, "behavior_save", circle).await;
    let one = ok(&client, "behavior_list", json!({ "name": "circle" })).await;
    assert_eq!(one["behavior"]["script"], "// round");
    let gone = ok(&client, "behavior_remove", json!({ "name": "circle" })).await;
    assert_eq!(gone["removed"], "circle");
    node.shutdown().await;
}

#[tokio::test]
async fn a_rule_set_wakes_an_agent_and_is_not_taken_for_the_player() {
    let node = start().await;
    let mut page = FakePage::connect(&node).await;
    let client = mcp_client(&mcp_url(&node)).await;

    let wake = |rules: &str| json!({ "type": "acp.wake", "wake": { "text": "your turn", "rules": rules, "peer_id": 0, "at_ms": 7 } });
    // Not the name of a rule set: ignored.
    page.out.send(wake("No good")).unwrap();
    page.out.send(wake("oxo")).unwrap();
    let line = page.frame("acp.convo_message").await;
    assert_eq!(line["message"]["rules"], "oxo");
    assert_eq!(line["message"]["from"], "player");
    let got = ok(&client, "lobby_next_request", json!({ "timeout_s": 5 })).await;
    assert_eq!(
        got["request"],
        json!({ "text": "your turn", "rules": "oxo", "peer_id": 0, "at_ms": 7 })
    );
    node.shutdown().await;
}
