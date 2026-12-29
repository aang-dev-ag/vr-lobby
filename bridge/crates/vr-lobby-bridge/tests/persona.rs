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
    idle_as(&mut page, "Riddler").await;

    // The friend's words arrive with who said them, after the persona's instructions.
    page.send(json!({ "type": "persona.say", "persona_id": "abcd1234", "text": "echo" }));
    let echoed = answer(&mut page).await;
    assert!(echoed.contains("Ask us riddles."), "{echoed}");
    assert!(echoed.contains("said by Ann, the other player"), "{echoed}");

    // It has a folder of its own.
    idle_as(&mut page, "Riddler").await;
    page.request("session");
    let session = answer(&mut page).await;
    assert!(session.contains("personas"), "{session}");

    page.send(json!({ "type": "persona.stop" }));
    idle_as(&mut page, "Usual").await;
    stage.close().await;
}
