//! A persona from end to end: a whole node, a stand-in page and the stand-in agent.

mod common;

use std::time::Duration;

use common::FakePage;
use serde_json::{Value, json};
use vr_lobby_bridge::config::Config;
use vr_lobby_bridge::hosted::{self, Stage};
use vr_lobby_bridge::paths::Paths;
use vr_lobby_bridge::persona::Personas;

const AGENT: &str = env!("CARGO_BIN_EXE_acp_mock_agent");

/// The text of the next whole answer of the agent in front.
async fn answer(page: &mut FakePage) -> String {
    loop {
        let frame = page.frame("acp.reply").await;
        let text = frame["text"].as_str().unwrap_or_default();
        if frame["done"] == true && !text.is_empty() {
            return text.to_owned();
        }
    }
}

/// Waits until the hosted agent in front is called `name` and idle.
async fn idle_as(page: &mut FakePage, name: &str) {
    loop {
        let frame = page.frame("acp.agent").await;
        if frame["agent"]["name"] == name && frame["agent"]["status"] == "idle" {
            return;
        }
    }
}

/// The open conversations as `(title, key)`, once they are exactly those titled `titles`.
async fn open_are(page: &mut FakePage, titles: &[&str]) -> Vec<(String, String)> {
    loop {
        let frame = page.frame("acp.sessions").await;
        let open: Vec<(String, String)> = frame["open"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| {
                (
                    c["title"].as_str().unwrap().to_owned(),
                    c["key"].as_str().unwrap().to_owned(),
                )
            })
            .collect();
        let mut have: Vec<&str> = open.iter().map(|o| o.0.as_str()).collect();
        have.sort_unstable();
        if have == titles {
            return open;
        }
    }
}

#[tokio::test]
async fn a_persona_runs_once_allowed_and_hears_the_friend() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(std::fs::canonicalize(dir.path()).unwrap());
    let kept = paths.dir.join("sessions.json");
    let config = Config::parse(&format!(
        "schema_version = 1\n[[providers]]\nid = \"a\"\nname = \"Usual\"\ncommand = '''\"{AGENT}\" --sessions \"{}\"'''\n[[offers.agents]]\nid = \"oc\"\nname = \"The stand-in\"\nprovider = \"a\"\n",
        kept.display()
    ))
    .unwrap();
    let node = common::start().await;
    let stage = Stage::new(node.hub.clone(), node.tunnelled_tools());
    Personas::configure(&node.hub, &config, &paths);
    let mut setup = hosted::setup(&config, &paths, node.addr.port())
        .unwrap()
        .unwrap();
    setup.timeouts.cancel_grace = Duration::from_millis(500);
    stage.set_base(Some(setup), false).await;
    let mut page = FakePage::connect(&node).await;
    idle_as(&mut page, "Usual").await;

    let persona: Value = json!({
        "id": "abcd1234", "rev": 1, "name": "Riddler", "instructions": "Ask us riddles.",
        "agent": { "owner": "me", "offer": "oc" }, "room_tools": ["world"], "mcp": [],
    });
    page.send(
        json!({ "type": "persona.people", "self": "me", "peer": { "key": "k", "name": "Ann" } }),
    );
    page.send(json!({ "type": "persona.ask", "persona": persona, "for_friend": true }));
    let prompt = loop {
        let frame = page.frame("persona.prompt").await;
        if !frame["prompt"].is_null() {
            break frame["prompt"].clone();
        }
    };
    page.send(
        json!({ "type": "persona.answer", "id": prompt["id"], "allow": true, "session": false }),
    );
    // Allowed for the friend: it stands there, and the player stays with their own agent.
    let open = open_are(&mut page, &["Riddler", "Usual"]).await;
    let riddler = open.iter().find(|o| o.0 == "Riddler").unwrap().1.clone();

    // It has a folder of its own.
    page.send(json!({ "type": "acp.session_open", "key": riddler }));
    idle_as(&mut page, "Riddler").await;
    page.request("echo");
    let echoed = answer(&mut page).await;
    assert!(echoed.contains("Ask us riddles."), "{echoed}");
    idle_as(&mut page, "Riddler").await;
    page.request("session");
    let session = answer(&mut page).await;
    assert!(session.contains("personas"), "{session}");

    // The friend's words arrive with who said them, after the persona's instructions.
    idle_as(&mut page, "Riddler").await;
    page.send(json!({ "type": "persona.say", "persona_id": "abcd1234", "text": "echo" }));
    let echoed = answer(&mut page).await;
    assert!(echoed.contains("said by Ann, the other player"), "{echoed}");

    // A second one stands beside it, and the usual agent is still there.
    let poet: Value = json!({
        "id": "ef567890", "rev": 1, "name": "Poet", "instructions": "Answer in verse.",
        "agent": { "owner": "me", "offer": "oc" }, "room_tools": [], "mcp": [],
    });
    idle_as(&mut page, "Riddler").await;
    page.send(json!({ "type": "persona.start", "persona": poet }));
    let prompt = loop {
        let frame = page.frame("persona.prompt").await;
        if !frame["prompt"].is_null() {
            break frame["prompt"].clone();
        }
    };
    page.send(
        json!({ "type": "persona.answer", "id": prompt["id"], "allow": true, "session": false }),
    );
    open_are(&mut page, &["Poet", "Riddler", "Usual"]).await;
    idle_as(&mut page, "Poet").await;
    page.request("echo");
    let echoed = answer(&mut page).await;
    assert!(echoed.contains("Answer in verse."), "{echoed}");
    assert!(!echoed.contains("Ask us riddles."), "{echoed}");

    // The friend's words still reach the one they were allowed to talk to, although the player
    // is with the other.
    page.send(json!({ "type": "persona.say", "persona_id": "abcd1234", "text": "echo" }));
    let said = loop {
        let frame = page.frame("acp.convo_reply").await;
        if frame["agent"]["name"] == "Riddler" {
            break frame;
        }
    };
    assert_eq!(said["convo"], json!(riddler));

    // One set up to approve by itself does so once its owner has allowed it, and says so first.
    let builder: Value = json!({
        "id": "0123cdef", "rev": 1, "name": "Builder", "instructions": "Build.", "auto_approve": true,
        "agent": { "owner": "me", "offer": "oc" }, "room_tools": [], "mcp": [],
    });
    page.send(json!({ "type": "persona.start", "persona": builder }));
    let prompt = loop {
        let frame = page.frame("persona.prompt").await;
        if !frame["prompt"].is_null() {
            break frame["prompt"].clone();
        }
    };
    let warnings = prompt["warnings"].to_string();
    assert!(warnings.contains("approves by itself"), "{warnings}");
    page.send(
        json!({ "type": "persona.answer", "id": prompt["id"], "allow": true, "session": false }),
    );
    idle_as(&mut page, "Builder").await;
    page.request("permission:execute");
    assert_eq!(answer(&mut page).await, "outcome:yes");
    page.send(json!({ "type": "persona.stop", "persona_id": "0123cdef" }));
    // With the one in front gone, the player is back with their own agent.
    idle_as(&mut page, "Usual").await;

    page.send(json!({ "type": "persona.stop", "persona_id": "abcd1234" }));
    open_are(&mut page, &["Poet", "Usual"]).await;
    page.send(json!({ "type": "persona.stop", "persona_id": "ef567890" }));
    // With no persona left, an untitled conversation needs no name of its own.
    open_are(&mut page, &[""]).await;
    stage.close().await;
}
