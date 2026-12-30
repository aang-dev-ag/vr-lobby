//! M1: the VR node as its page, agents and scripts see it.

mod common;

use std::path::Path;

use common::*;
use serde_json::{Value, json};
use vr_lobby_bridge::paths::Paths;
use vr_lobby_bridge::ui::Panels;
use vr_lobby_bridge_proto::v2_page::ChangeAction;

#[tokio::test]
async fn the_page_handshake_and_its_refusals() {
    let node = start().await;
    for (token, origin) in [(TOKEN, None), (TOKEN, Some("https://evil.example"))] {
        let refused = connect_page(&node, token, origin).await.unwrap_err();
        assert!(refused.contains("403"), "{refused}");
    }
    let mut wrong = connect_page(&node, "wrong", Some(ORIGIN)).await.unwrap();
    assert_eq!(next(&mut wrong).await["closed"], 4401);
    let mut old = connect_page(&node, TOKEN, Some(ORIGIN)).await.unwrap();
    send(
        &mut old,
        json!({ "type": "sys.hello", "protocol_version": 1, "client_kind": "web" }),
    )
    .await;
    assert_eq!(next(&mut old).await["closed"], 4400);

    let mut first = connect_page(&node, TOKEN, Some(ORIGIN)).await.unwrap();
    send(&mut first, hello()).await;
    let welcome = next(&mut first).await;
    assert_eq!(welcome["type"], "sys.welcome");
    assert_eq!(welcome["protocol_version"], 2);
    assert_eq!(
        welcome["capabilities"],
        json!([
            "mcp_ui_tools",
            "request_picture",
            "request_pictures",
            "personas",
            "settings",
            "links",
            "convo_control",
            "script_approval",
            "agent_tasks",
            "puppet_voices"
        ])
    );
    assert_eq!(
        next(&mut first).await,
        json!({ "type": "acp.agents", "count": 0, "agents": [] })
    );
    assert_eq!(next(&mut first).await["type"], "acp.chat_history");

    send(&mut first, json!({ "type": "acp.restart" })).await;
    assert_eq!(next(&mut first).await["code"], "unavailable");

    let _second = FakePage::connect(&node).await;
    assert_eq!(next(&mut first).await["closed"], 4409);
    node.shutdown().await;
}

#[tokio::test]
async fn an_agent_builds_listens_and_speaks() {
    let node = start().await;
    let mut page = FakePage::connect(&node).await;
    let client = mcp_client(&mcp_url(&node)).await;

    let tools = client.list_all_tools().await.unwrap();
    // Every room tool but puppet_voice: no voice is configured.
    assert_eq!(tools.len(), 40);
    // Connected and told the tools, it is nobody to the player yet.
    assert!(node.hub.list_agents().is_empty());

    let spec = json!({ "id": "ball", "pos": [0, 1, 1] });
    assert_eq!(
        ok(&client, "world_spawn", spec.clone()).await,
        json!({ "entity": spec })
    );
    let joined = page.frame("acp.agents").await;
    let joined = if joined["count"] == 0 {
        page.frame("acp.agents").await
    } else {
        joined
    };
    assert_eq!(joined["agents"][0]["name"], "Agent 1");
    assert_eq!(joined["agents"][0]["client"], "run-example");
    assert_eq!(
        page.ops.lock().unwrap()[0],
        ("spawn".into(), json!({ "spec": spec }))
    );

    let bad = call(&client, "world_spawn", json!({ "colour": "red" })).await;
    assert_eq!(bad.is_error, Some(true));
    assert!(
        text(&bad).contains("Invalid arguments for tool world_spawn"),
        "{}",
        text(&bad)
    );
    let missing = call(&client, "world_remove", json!({ "id": "missing" })).await;
    assert_eq!(text(&missing), "not_found: no entity of that id");

    let shot = call(&client, "lobby_screenshot", json!({ "view": "top" })).await;
    assert!(shot.content[0].as_image().is_some());
    assert!(text(&shot).contains("straight down"));

    ok(&client, "lobby_set_name", json!({ "name": "Builder" })).await;
    ok(&client, "lobby_say", json!({ "text": " done " })).await;
    let (op, args) = page.ops.lock().unwrap().last().unwrap().clone();
    assert_eq!(op, "room_caption");
    assert_eq!(
        args,
        json!({ "text": "done", "agent": { "id": "a1", "name": "Builder" } })
    );
    assert_eq!(
        page.frame("acp.convo_message").await["message"]["from"],
        "agent"
    );

    // Waiting first, then the request.
    let waiting = tokio::spawn({
        let peer = client.peer().clone();
        async move {
            let params = rmcp::model::CallToolRequestParams::new("lobby_next_request")
                .with_arguments(json!({ "timeout_s": 30 }).as_object().unwrap().clone());
            peer.call_tool(params).await.unwrap()
        }
    });
    until(|| node.hub.list_agents()[0].listening).await;
    page.request("make it blue");
    let got: Value = serde_json::from_str(&text(&waiting.await.unwrap())).unwrap();
    assert_eq!(got["request"]["text"], "make it blue");
    let taken = loop {
        let line = page.frame("acp.convo_message").await;
        if line["message"]["taken_by"].is_object() {
            break line;
        }
    };
    assert_eq!(taken["message"]["taken_by"]["name"], "Builder");

    // The request first, then the call.
    page.request("and bigger");
    until(|| node.hub.has_requests()).await;
    let got = ok(&client, "lobby_next_request", json!({ "timeout_s": 0 })).await;
    assert_eq!(got["request"]["text"], "and bigger");

    // A picture sent with a request arrives as an image of its own.
    page.out
        .send(
            json!({ "type": "acp.request", "request": { "text": "what is this",
            "picture": { "mime": "image/jpeg", "data_b64": "aGVsbG8=" },
            "more_pictures": [{ "mime": "image/jpeg", "data_b64": "d29ybGQ=" }] } }),
        )
        .unwrap();
    until(|| node.hub.has_requests()).await;
    let params = rmcp::model::CallToolRequestParams::new("lobby_next_request")
        .with_arguments(json!({ "timeout_s": 0 }).as_object().unwrap().clone());
    let got = client.peer().call_tool(params).await.unwrap();
    let content = serde_json::to_value(&got.content).unwrap();
    assert_eq!(content[1]["type"], "image");
    assert_eq!(content[1]["data"], "aGVsbG8=");
    // Each with its own note after it.
    assert_eq!(content[3]["data"], "d29ybGQ=");
    let got: Value = serde_json::from_str(content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(got["request"]["text"], "what is this");
    assert!(got["request"].get("picture").is_none());
    assert!(got["request"].get("more_pictures").is_none());

    page.out
        .send(json!({ "type": "world.notice", "change": { "kind": "reset", "source": "local" } }))
        .unwrap();
    until(|| node.hub.has_events()).await;
    let events = ok(&client, "world_events", json!({})).await;
    assert_eq!(events["events"][0]["kind"], "reset");
    assert_eq!(events["dropped"], 0);

    client.cancel().await.unwrap();
    until(|| node.hub.list_agents().is_empty()).await;
    node.shutdown().await;
}

/// An MCP session by hand, so that its connections can be cut.
struct Raw {
    http: reqwest::Client,
    url: String,
    session: String,
}

impl Raw {
    async fn open(url: &str) -> Self {
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let initialize = json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "raw", "version": "0" } },
        });
        let response = Self::post(&http, url, None, &initialize).await;
        assert!(response.status().is_success());
        let session = response.headers()["mcp-session-id"]
            .to_str()
            .unwrap()
            .to_owned();
        response.text().await.unwrap();
        let raw = Self {
            http,
            url: url.to_owned(),
            session,
        };
        let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        Self::post(&raw.http, url, Some(&raw.session), &note).await;
        raw
    }

    async fn post(
        http: &reqwest::Client,
        url: &str,
        session: Option<&str>,
        body: &Value,
    ) -> reqwest::Response {
        let mut request = http
            .post(url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .body(body.to_string());
        if let Some(session) = session {
            request = request.header("mcp-session-id", session);
        }
        request.send().await.unwrap()
    }

    async fn call(&self, tool: &str, args: Value, meta: Value) -> reqwest::Response {
        let body = json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": tool, "arguments": args, "_meta": meta } });
        Self::post(&self.http, &self.url, Some(&self.session), &body).await
    }
}

#[tokio::test]
async fn a_task_started_in_another_session_is_one_agent_under_its_own_name() {
    let node = start().await;
    let mut page = FakePage::connect(&node).await;
    let orchestrator = mcp_client(&mcp_url(&node)).await;
    ok(&orchestrator, "lobby_set_name", json!({ "name": "Guppi" })).await;
    // The session of the task, and one more that has the lobby among its servers for nothing.
    let task = mcp_client(&mcp_url(&node)).await;
    let bystander = mcp_client(&mcp_url(&node)).await;
    bystander.list_all_tools().await.unwrap();
    task.list_all_tools().await.unwrap();
    let names = || -> Vec<String> {
        let agents = node.hub.list_agents();
        agents.into_iter().map(|a| a.name).collect()
    };
    assert_eq!(names(), ["Guppi"]);

    let named = ok(&task, "lobby_set_name", json!({ "name": "Voice picker" })).await;
    assert_eq!(names(), ["Guppi", "Voice picker"]);
    let said = ok(
        &task,
        "lobby_task",
        json!({ "status": "working", "thread": "thread 12", "note": "Reading the code." }),
    )
    .await;
    assert_eq!(said["id"], named["id"]);

    // The one that started it says the rest for it, by the name it took. Nothing is said aloud.
    let before = page.ops.lock().unwrap().len();
    let done = json!({ "agent": "Voice picker", "status": "finished", "note": "It is merged." });
    let said = ok(&orchestrator, "lobby_task", done).await;
    assert_eq!(said["status"], "finished");
    assert_eq!(page.ops.lock().unwrap().len(), before);
    let listed = loop {
        let frame = page.frame("acp.agents").await;
        if frame["agents"][1]["task"]["status"] == "finished" {
            break frame;
        }
    };
    assert_eq!(listed["count"], 2);
    assert_eq!(listed["agents"][1]["task"]["thread"], "thread 12");
    assert!(listed["agents"][0].get("task").is_none());
    let lines: Vec<String> = node
        .hub
        .chat_history()
        .into_iter()
        .map(|m| format!("{}: {}", m.agent.unwrap().id, m.text))
        .collect();
    assert_eq!(
        lines,
        [
            "a2: Thread: thread 12",
            "a2: Reading the code.",
            "a2: Guppi: It is merged."
        ]
    );

    let nothing = call(&task, "lobby_task", json!({})).await;
    assert_eq!(nothing.is_error, Some(true));
    // By its id, also one that has not shown itself.
    let by_id = json!({ "agent": "a3", "status": "finished" });
    assert_eq!(
        ok(&orchestrator, "lobby_task", by_id).await["name"],
        "Agent 3"
    );
    assert_eq!(names(), ["Guppi", "Voice picker", "Agent 3"]);

    // The task's session ends: its agent is gone at once.
    task.cancel().await.unwrap();
    until(|| names() == ["Guppi", "Agent 3"]).await;
}

#[tokio::test]
async fn a_task_answers_its_player_only_when_spoken_to() {
    let node = start().await;
    let page = FakePage::connect(&node).await;
    let lead = mcp_client(&mcp_url(&node)).await;
    ok(&lead, "lobby_set_name", json!({ "name": "Guppi" })).await;
    assert_eq!(ok(&lead, "lobby_lead", json!({})).await["lead"], true);
    let task = mcp_client(&mcp_url(&node)).await;
    ok(&task, "lobby_set_name", json!({ "name": "Voice picker" })).await;
    let captions = || {
        let ops = page.ops.lock().unwrap();
        ops.iter().filter(|(op, _)| op == "room_caption").count()
    };

    // Unasked: refused, and the page is asked for nothing.
    let unasked = call(&task, "lobby_say", json!({ "text": "I am done." })).await;
    assert_eq!(unasked.is_error, Some(true));
    assert!(
        text(&unasked).starts_with("not_allowed"),
        "{}",
        text(&unasked)
    );
    assert_eq!(captions(), 0);
    assert!(node.hub.chat_history().is_empty());
    // The one that leads speaks as ever.
    ok(&lead, "lobby_say", json!({ "text": "On it." })).await;
    assert_eq!(captions(), 1);

    // The player faces the task's puppet and speaks: the task is told with its next call.
    let quiet = call(&task, "lobby_task", json!({ "note": "Reading." })).await;
    assert!(!text(&quiet).contains("spoke to you"));
    let to_task = json!({ "text": "how far are you", "peer_id": 0, "at_ms": 1, "to": "a2", "source": "voice" });
    page.out
        .send(json!({ "type": "acp.request", "request": to_task }))
        .unwrap();
    until(|| node.hub.spoken_to("a2")).await;
    let told = call(&task, "lobby_task", json!({ "note": "Half way." })).await;
    assert!(text(&told).contains("spoke to you"), "{}", text(&told));
    let got = ok(&task, "lobby_next_request", json!({ "timeout_s": 0 })).await;
    assert_eq!(got["request"]["text"], "how far are you");
    ok(&task, "lobby_say", json!({ "text": "Half way." })).await;
    assert_eq!(captions(), 2);
    let (_, args) = page.ops.lock().unwrap().last().unwrap().clone();
    assert_eq!(args["agent"]["name"], "Voice picker");

    // What is said to nobody is the leading agent's, also when the task asks first.
    page.request("a new task");
    until(|| node.hub.has_requests()).await;
    let none = ok(&task, "lobby_next_request", json!({ "timeout_s": 0 })).await;
    assert_eq!(none["request"], Value::Null);
    let got = ok(&lead, "lobby_next_request", json!({ "timeout_s": 0 })).await;
    assert_eq!(got["request"]["text"], "a new task");

    // Said to the task, which ends before it takes it: the leading agent gets it, by name.
    let to_task = json!({ "text": "one more thing", "peer_id": 0, "at_ms": 2, "to": "a2" });
    page.out
        .send(json!({ "type": "acp.request", "request": to_task }))
        .unwrap();
    until(|| node.hub.spoken_to("a2")).await;
    task.cancel().await.unwrap();
    until(|| node.hub.list_agents().len() == 1).await;
    let got = ok(&lead, "lobby_next_request", json!({ "timeout_s": 0 })).await;
    assert_eq!(got["request"]["text"], "one more thing");
    assert_eq!(
        got["request"]["for_task"],
        json!({ "id": "a2", "name": "Voice picker" })
    );
}

#[tokio::test]
async fn two_sessions_lead_and_the_one_that_asks_gets_what_the_player_says() {
    let node = start().await;
    let page = FakePage::connect(&node).await;
    // The one that takes what the player says, and the one that only reports.
    let asking = mcp_client(&mcp_url(&node)).await;
    ok(&asking, "lobby_set_name", json!({ "name": "Assistant" })).await;
    ok(&asking, "lobby_lead", json!({})).await;
    let silent = mcp_client(&mcp_url(&node)).await;
    ok(&silent, "lobby_set_name", json!({ "name": "Orchestrator" })).await;
    let said = ok(&silent, "lobby_lead", json!({})).await;
    assert_eq!(said["lead"], true);
    assert_eq!(
        said["leads"],
        json!([{ "id": "a1", "name": "Assistant" }, { "id": "a2", "name": "Orchestrator" }])
    );
    let task = mcp_client(&mcp_url(&node)).await;
    ok(&task, "lobby_set_name", json!({ "name": "Voice picker" })).await;

    // Both that lead speak unasked; the task does not.
    ok(&asking, "lobby_say", json!({ "text": "Passed on." })).await;
    ok(&silent, "lobby_say", json!({ "text": "Started." })).await;
    let unasked = call(&task, "lobby_say", json!({ "text": "Done." })).await;
    assert!(text(&unasked).starts_with("not_allowed"));

    // Said to nobody: never the task's, and not held for the one that does not ask.
    page.request("a new task");
    until(|| node.hub.has_requests()).await;
    let none = ok(&task, "lobby_next_request", json!({ "timeout_s": 0 })).await;
    assert_eq!(none["request"], Value::Null);
    let got = ok(&asking, "lobby_next_request", json!({ "timeout_s": 0 })).await;
    assert_eq!(got["request"]["text"], "a new task");

    // One gives it up and is a task of the other; then it leads again.
    let off = ok(&silent, "lobby_lead", json!({ "on": false })).await;
    assert_eq!(off["leads"], json!([{ "id": "a1", "name": "Assistant" }]));
    let refused = call(&silent, "lobby_say", json!({ "text": "Still here." })).await;
    assert!(text(&refused).starts_with("not_allowed"));
    ok(&silent, "lobby_lead", json!({})).await;

    // Said to its puppet, and its session ends untaken: the other one gets it, by name.
    let to_lead = json!({ "text": "how far is it", "peer_id": 0, "at_ms": 2, "to": "a2" });
    page.out
        .send(json!({ "type": "acp.request", "request": to_lead }))
        .unwrap();
    until(|| node.hub.has_requests()).await;
    silent.cancel().await.unwrap();
    until(|| node.hub.list_agents().len() == 2).await;
    let got = ok(&asking, "lobby_next_request", json!({ "timeout_s": 0 })).await;
    assert_eq!(got["request"]["text"], "how far is it");
    assert_eq!(
        got["request"]["for_task"],
        json!({ "id": "a2", "name": "Orchestrator" })
    );
    // The one that is left still leads.
    ok(&asking, "lobby_say", json!({ "text": "It ended." })).await;
    let unasked = call(&task, "lobby_say", json!({ "text": "Done." })).await;
    assert!(text(&unasked).starts_with("not_allowed"));
    node.shutdown().await;
}

#[tokio::test]
async fn a_hung_up_caller_loses_no_request() {
    let node = start().await;
    let page = FakePage::connect(&node).await;
    let raw = Raw::open(&mcp_url(&node)).await;

    let waiting = raw
        .call("lobby_next_request", json!({ "timeout_s": 300 }), json!({}))
        .await;
    until(|| node.hub.list_agents()[0].listening).await;
    drop(waiting);
    until(|| !node.hub.list_agents()[0].listening).await;

    page.request("for whoever is still there");
    until(|| node.hub.has_requests()).await;
    let answer = raw
        .call("lobby_next_request", json!({ "timeout_s": 5 }), json!({}))
        .await
        .text()
        .await
        .unwrap();
    assert!(answer.contains("for whoever is still there"), "{answer}");
    node.shutdown().await;
}

#[tokio::test]
async fn only_programs_on_this_computer_reach_mcp_and_the_api() {
    let node = start().await;
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let base = format!("http://127.0.0.1:{}", node.addr.port());
    for path in ["/mcp", "/v2/world/op/get", "/v2/asset"] {
        let from_a_page = http
            .post(format!("{base}{path}"))
            .header("Origin", ORIGIN)
            .send()
            .await
            .unwrap();
        assert_eq!(from_a_page.status(), 403, "{path}");
        let rebound = http
            .post(format!("{base}{path}"))
            .header("Host", "evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(rebound.status(), 403, "{path}");
    }
    assert_eq!(
        http.get(format!("{base}/anything"))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );

    let post = |path: &str, token: &str, body: Vec<u8>| {
        http.post(format!("{base}{path}"))
            .bearer_auth(token)
            .body(body)
            .send()
    };
    let refused = post("/v2/world/op/get", "wrong", vec![]).await.unwrap();
    assert_eq!(refused.status(), 401);
    let no_page = post("/v2/world/op/get", TOKEN, vec![]).await.unwrap();
    assert_eq!(no_page.status(), 503);

    let mut page = FakePage::connect(&node).await;
    let got: Value = post("/v2/world/op/get", TOKEN, vec![])
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(got["result"]["local_peer_id"], 0);
    let unknown = post("/v2/world/op/ui_screenshot", TOKEN, vec![])
        .await
        .unwrap();
    assert_eq!(unknown.status(), 404);
    let said = post(
        "/v2/world/op/say",
        TOKEN,
        br#"{"text":"from a script"}"#.to_vec(),
    )
    .await
    .unwrap();
    assert_eq!(said.status(), 200);
    assert_eq!(
        page.frame("acp.convo_message").await["message"]["agent"]["id"],
        "api"
    );
    let uploaded: Value = post("/v2/asset", TOKEN, PNG.to_vec())
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(uploaded["result"]["size"], 1);
    let empty = post("/v2/asset", TOKEN, vec![]).await.unwrap();
    assert_eq!(empty.status(), 400);
    node.shutdown().await;
}

#[tokio::test]
async fn the_thirty_third_session_closes_the_longest_idle() {
    let node = start().await;
    let url = mcp_url(&node);
    // Each names itself: a session that only connected is not listed.
    let named = |name: &str| json!({ "name": name });
    let first = Raw::open(&url).await;
    assert!(node.hub.list_agents().is_empty());
    first
        .call("lobby_set_name", named("First"), json!({}))
        .await
        .bytes()
        .await
        .unwrap();
    let mut others = Vec::new();
    for _ in 0..31 {
        let other = Raw::open(&url).await;
        other
            .call("lobby_set_name", named("Other"), json!({}))
            .await
            .bytes()
            .await
            .unwrap();
        others.push(other);
    }
    assert_eq!(node.hub.list_agents().len(), 32);
    let last = Raw::open(&url).await;
    last.call("lobby_set_name", named("Last"), json!({}))
        .await
        .bytes()
        .await
        .unwrap();
    others.push(last);
    let agents = node.hub.list_agents();
    assert_eq!(agents.len(), 32);
    assert!(!agents.iter().any(|a| a.id == "a1"), "the first is gone");
    let gone = first.call("world_get", json!({}), json!({})).await;
    assert_eq!(gone.status(), 404);
    node.shutdown().await;
}

fn widget() -> Value {
    json!({
        "title": "kitchen timer",
        "defaults": { "score": 0 },
        "root": { "type": "column", "children": [
            { "type": "value", "bind": "score" },
            { "type": "button", "id": "more", "label": "more", "action": { "kind": "state.add", "key": "score", "value": 1 } },
            { "type": "button", "id": "start", "label": "start", "action": { "kind": "timer.start", "key": "timer", "seconds": 2 } },
            { "type": "button", "id": "say", "label": "say", "action": { "kind": "world.invoke", "op": "say", "args": { "text": "pressed" } } },
        ] },
    })
}

#[tokio::test]
async fn the_hosted_agent_writes_a_panel_and_the_player_uses_it() {
    let node = start().await;
    let mut page = FakePage::connect(&node).await;
    let dir = tempfile::tempdir().unwrap();
    node.hub
        .set_hosted(Some(vr_lobby_bridge_proto::v2_page::AgentInfo {
            id: "acp".into(),
            name: "Claude".into(),
            client: None,
            listening: true,
            silent: false,
            task: None,
        }));
    let panel = Panels::register(&node.hub, "secret-nonce", "c1", dir.path().join("c1"));
    Panels::bring(&node.hub, Some(panel.clone()));
    assert_eq!(page.frame("ui.panel").await["panel"], Value::Null);

    let outsider = mcp_client(&mcp_url(&node)).await;
    let refused = outsider
        .call_tool(rmcp::model::CallToolRequestParams::new("ui_get_panel"))
        .await;
    assert!(refused.is_err(), "ui_* is for the hosted agent");

    let agent = mcp_client(&format!("{}?acp=secret-nonce", mcp_url(&node))).await;
    let tools: Vec<String> = agent
        .list_all_tools()
        .await
        .unwrap()
        .iter()
        .map(|t| t.name.to_string())
        .collect();
    assert_eq!(tools.len(), 45);
    assert!(text(&call(&agent, "ui_get_guide", json!({})).await).contains("ui_put_widget"));
    assert!(
        text(&call(&agent, "ui_get_recipe", json!({ "name": "counter" })).await)
            .contains("Counter")
    );
    let waited = ok(&agent, "lobby_next_request", json!({})).await;
    assert_eq!(waited["request"], Value::Null);
    assert_eq!(
        node.hub.list_agents().len(),
        2,
        "the hosted agent is listed once"
    );

    panel.begin_turn();
    let bad = call(
        &agent,
        "ui_put_widget",
        json!({ "id": "timer", "doc": { "root": { "type": "nope" } } }),
    )
    .await;
    assert_eq!(bad.is_error, Some(true));
    assert!(text(&bad).contains("widgets/timer.json"), "{}", text(&bad));
    ok(
        &agent,
        "ui_put_widget",
        json!({ "id": "timer", "doc": widget() }),
    )
    .await;
    let frame = page.frame("ui.panel").await;
    assert_eq!(frame["panel"]["widgets"][0]["id"], "timer");
    assert_eq!(frame["state"]["score"], 0);
    ok(
        &agent,
        "ui_put_layout",
        json!({ "doc": { "title": "mine", "rows": [["timer"]] } }),
    )
    .await;
    let report = ok(&agent, "ui_get_panel", json!({})).await;
    assert_eq!(report["ok"], true);
    assert_eq!(report["panel"]["title"], "mine");
    assert_eq!(report["widgets"][0]["nodes"], 5);
    assert_eq!(report["limits"]["widgets"], 8);
    let change = panel.end_turn().unwrap();
    assert_eq!(change.label, "Added the timer widget, added the layout");
    assert_eq!(
        page.frame("ui.change").await["change"]["label"],
        change.label.as_str()
    );

    let revision = panel.revision();
    let press = |node: &str, revision: u64| json!({ "type": "ui.input", "revision": revision, "widget": "timer", "node": node });
    page.out.send(press("more", revision)).unwrap();
    until(|| panel.check()["state"]["score"] == 1).await;
    page.out.send(press("say", revision)).unwrap();
    until(|| page.op_names().contains(&"room_caption".to_owned())).await;
    let (_, args) = page.ops.lock().unwrap().last().unwrap().clone();
    assert_eq!(args["agent"]["name"], "Claude");
    assert_eq!(args["convo"], "c1");
    page.out.send(press("start", revision)).unwrap();
    until(|| panel.check()["state"]["timer.done"] == true).await;
    // A press on a panel that has changed since is answered with the panel.
    while page.frames.try_recv().is_ok() {}
    page.out.send(press("more", revision - 1)).unwrap();
    // The timer may still have a change of state on the way.
    while !page.frame("ui.panel").await["panel"].is_object() {}
    assert_eq!(panel.check()["state"]["score"], 1);

    let shot = call(&agent, "ui_screenshot", json!({})).await;
    assert!(shot.content[0].as_image().is_some(), "{}", text(&shot));
    assert!(text(&shot).contains("Widgets: timer. No errors."));
    let soon = call(&agent, "ui_screenshot", json!({})).await;
    assert!(text(&soon).contains("At most 2 pictures"));

    // Undo takes back what the turn did; the state stays.
    page.out
        .send(json!({ "type": "ui.change_action", "action": "undo" }))
        .unwrap();
    until(|| panel.check()["widgets"] == json!([])).await;
    assert_eq!(page.frame("ui.change").await["change"], Value::Null);
    assert!(panel.change_action(ChangeAction::Keep).is_err());

    panel.begin_turn();
    ok(
        &agent,
        "ui_put_widget",
        json!({ "id": "timer", "doc": widget() }),
    )
    .await;
    ok(&agent, "ui_delete_widget", json!({ "id": "timer" })).await;
    assert_eq!(panel.end_turn(), None);
    assert!(
        call(&agent, "ui_delete_widget", json!({ "id": "timer" }))
            .await
            .is_error
            == Some(true)
    );
    ok(
        &agent,
        "ui_put_widget",
        json!({ "id": "timer", "doc": widget() }),
    )
    .await;

    // Kept across a restart.
    node.hub.panels.unregister("secret-nonce");
    Panels::bring(&node.hub, None);
    drop((panel, agent));
    let again = Panels::register(&node.hub, "next", "c1", dir.path().join("c1"));
    until(|| again.check()["widgets"][0]["id"] == "timer").await;
    assert_eq!(again.check()["state"]["score"], 1);
    outsider.cancel().await.unwrap();
    node.shutdown().await;
}

#[tokio::test]
async fn every_example_runs() {
    let node = start().await;
    let page = FakePage::connect(&node).await;
    let examples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../protocol/examples");
    let mut files: Vec<_> = std::fs::read_dir(&examples)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "json"))
        .collect();
    files.sort();
    assert_eq!(files.len(), 9);
    let client = mcp_client(&mcp_url(&node)).await;
    for file in &files {
        vr_lobby_bridge::run_example::run(&client, file)
            .await
            .unwrap_or_else(|e| panic!("{}: {e:#}", file.display()));
    }
    let ops = page.op_names();
    for op in ["spawn", "set_physics", "asset_put", "rules_load"] {
        assert!(ops.contains(&op.to_owned()), "{op}");
    }
    client.cancel().await.unwrap();
    node.shutdown().await;
}

#[tokio::test]
async fn the_owners_files_change_what_agents_are_told_without_a_restart() {
    let node = start().await;
    let dir = tempfile::tempdir().unwrap();
    node.hub.ext.keep_in(Paths::new(dir.path()));
    let client = mcp_client(&mcp_url(&node)).await;
    let describe = async || {
        let tools = client.list_all_tools().await.unwrap();
        let tool = tools.into_iter().find(|t| t.name == "world_spawn");
        tool.and_then(|t| t.description).unwrap().into_owned()
    };
    let built_in = describe().await;

    std::fs::create_dir(dir.path().join("overrides")).unwrap();
    let file = dir.path().join("overrides/tools.toml");
    std::fs::write(&file, "[descriptions]\nworld_spawn = \"Make a thing.\"\n").unwrap();
    assert_eq!(describe().await, "Make a thing.");
    std::fs::remove_file(&file).unwrap();
    assert_eq!(describe().await, built_in);
    node.shutdown().await;
}

#[tokio::test]
async fn recent_pictures_can_be_listed_fetched_and_isolated() {
    let node = start().await;
    let page = FakePage::connect(&node).await;
    let client = mcp_client(&mcp_url(&node)).await;
    let outsider = mcp_client(&mcp_url(&node)).await;
    let dir = tempfile::tempdir().unwrap();
    let panel = Panels::register(&node.hub, "pic-nonce", "c1", dir.path().join("c1"));
    Panels::bring(&node.hub, Some(panel.clone()));
    let hosted = mcp_client(&format!("{}?acp=pic-nonce", mcp_url(&node))).await;

    // Player-attached picture arrives on lobby_next_request and is saved for lobby_get_picture.
    page.out
        .send(json!({
            "type": "acp.request",
            "request": {
                "text": "share this",
                "picture": { "mime": "image/jpeg", "data_b64": "aGVsbG8=" },
            },
        }))
        .unwrap();
    until(|| node.hub.has_requests()).await;
    let req_result = call(&client, "lobby_next_request", json!({ "timeout_s": 0 })).await;
    let content = serde_json::to_value(&req_result.content).unwrap();
    assert_eq!(content[1]["type"], "image");
    assert_eq!(content[1]["data"], "aGVsbG8=");
    assert!(
        content[2]["text"]
            .as_str()
            .unwrap()
            .contains("lobby_get_picture"),
        "{}",
        content[2]
    );
    let got_req: Value = serde_json::from_str(content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(got_req["request"]["text"], "share this");
    assert!(got_req["request"].get("picture").is_none());

    // A room screenshot becomes the newest picture for this agent.
    let shot = call(&client, "lobby_screenshot", json!({ "width": 640 })).await;
    assert!(text(&shot).contains("lobby_get_picture"), "{}", text(&shot));

    let latest = ok(&client, "lobby_get_picture", json!({})).await;
    assert_eq!(latest["source"], "room");
    assert_eq!(latest["width"], 640);
    assert_eq!(latest["height"], 576);
    assert_eq!(latest["size_bytes"], 2);
    assert!(latest.get("data_b64").is_none());

    let listed = ok(&client, "lobby_get_picture", json!({ "list": true })).await;
    let pics = listed["pictures"].as_array().unwrap();
    assert_eq!(pics.len(), 2);
    assert_eq!(pics[0]["source"], "room");
    assert_eq!(pics[1]["source"], "player");
    let player_id = pics[1]["id"].as_str().unwrap();

    let with_data = ok(
        &client,
        "lobby_get_picture",
        json!({ "id": player_id, "include_data": true }),
    )
    .await;
    assert_eq!(with_data["data_b64"], "aGVsbG8=");

    let url = with_data["url"].as_str().unwrap();
    let http = reqwest::Client::new();
    let res = http.get(url).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(
        res.headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("image/jpeg")
    );
    assert_eq!(
        res.headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(res.bytes().await.unwrap().as_ref(), b"hello");

    let base_url = url.split('?').next().unwrap();
    assert_eq!(
        http.get(format!("{base_url}?t=wrong"))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(http.get(base_url).send().await.unwrap().status(), 404);
    assert_eq!(
        http.get(url)
            .header("Origin", ORIGIN)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );

    // Hosted agent panel screenshot is stored under its conversation owner.
    let ui_shot = call(&hosted, "ui_screenshot", json!({ "width": 512 })).await;
    assert!(
        text(&ui_shot).contains("lobby_get_picture"),
        "{}",
        text(&ui_shot)
    );
    let panel_pic = ok(&hosted, "lobby_get_picture", json!({})).await;
    assert_eq!(panel_pic["source"], "panel");
    assert_eq!(panel_pic["mime"], "image/png");
    let panel_id = panel_pic["id"].as_str().unwrap();

    // Another MCP client cannot see either agent's pictures.
    assert_eq!(
        call(&outsider, "lobby_get_picture", json!({}))
            .await
            .is_error,
        Some(true)
    );
    assert_eq!(
        call(&outsider, "lobby_get_picture", json!({ "id": player_id }))
            .await
            .is_error,
        Some(true)
    );
    assert_eq!(
        call(&outsider, "lobby_get_picture", json!({ "id": panel_id }))
            .await
            .is_error,
        Some(true)
    );

    // Invalid combination: list with id or include_data.
    assert_eq!(
        call(
            &client,
            "lobby_get_picture",
            json!({ "list": true, "include_data": true })
        )
        .await
        .is_error,
        Some(true)
    );

    drop(panel);
    hosted.cancel().await.unwrap();
    outsider.cancel().await.unwrap();
    client.cancel().await.unwrap();
    node.shutdown().await;
}

#[tokio::test]
async fn link_fetch_round_trips_over_page_socket() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("note.md"), "# Note\n\nBody").unwrap();
    let node = start().await;
    node.hub.set_link_roots(vec![dir.path().to_path_buf()]);
    let mut page = FakePage::connect(&node).await;

    page.out
        .send(json!({ "type": "link.fetch", "id": 7, "url": "note.md", "allow_local": true }))
        .unwrap();
    let reply = page.frame("link.result").await;
    assert_eq!(reply["id"], 7);
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["kind"], "markdown");
    assert_eq!(reply["body"], "# Note\n\nBody");

    page.out
        .send(json!({ "type": "link.fetch", "id": 8, "url": "http://127.0.0.1:1/x", "allow_local": false }))
        .unwrap();
    let blocked = page.frame("link.result").await;
    assert_eq!(blocked["id"], 8);
    assert_eq!(blocked["ok"], false);
    node.shutdown().await;
}

#[tokio::test]
async fn a_tool_from_a_file_is_listed_and_carried_out_by_the_page_without_a_restart() {
    let node = start().await;
    let page = FakePage::connect(&node).await;
    let dir = tempfile::tempdir().unwrap();
    let write = |name: &str, text: &str| {
        let file = dir.path().join(name);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    };
    node.hub.ext.keep_in(Paths::new(dir.path()));
    let client = mcp_client(&mcp_url(&node)).await;
    let listed = async || {
        let tools = client.list_all_tools().await.unwrap();
        tools.iter().any(|t| t.name == "world_fog")
    };
    assert!(!listed().await);

    write("extensions/extensions.toml", "use = [\"weather\"]");
    write(
        "extensions/weather/extension.toml",
        "api = 1\nprovides = [\"tools\"]",
    );
    write(
        "extensions/weather/tools.toml",
        r#"
[[tool]]
name = "world_fog"
description = "Sets the fog."
run = { page = "set_fog", under = "fog", caller = "agent" }
[tool.schema]
type = "object"
properties = { density = { type = "number", minimum = 0 } }
required = ["density"]
"#,
    );
    assert!(listed().await);
    let refused = call(&client, "world_fog", json!({ "density": -1 })).await;
    assert!(text(&refused).contains("Input validation error"));
    ok(
        &client,
        "world_fog",
        json!({ "density": 0.5, "by": "someone" }),
    )
    .await;
    let ops = page.ops.lock().unwrap().clone();
    let (op, args) = ops.last().unwrap();
    assert_eq!(op, "set_fog");
    assert_eq!(args["fog"], json!({ "density": 0.5 }));
    assert!(
        args["by"].as_str().is_some_and(|by| by != "someone"),
        "{args}"
    );

    // Taken out again, it is gone at the next list, and a call of it is refused.
    write("extensions/extensions.toml", "use = []");
    assert!(!listed().await);
    let gone = client
        .call_tool(rmcp::model::CallToolRequestParams::new("world_fog"))
        .await;
    assert!(gone.is_err());
    node.shutdown().await;
}

/// The question about a script (`script.prompt`, `script.answer`) as a bridge of today meets it:
/// nothing is held back, because every runtime is sandboxed and every file is from this PC.
#[tokio::test]
async fn a_bridge_that_holds_no_script_back_asks_nothing_and_takes_no_answer() {
    let node = common::start().await;
    let dir = tempfile::tempdir().unwrap();
    node.hub.ext.keep_in(Paths::new(dir.path()));
    let mut socket = connect_page(&node, TOKEN, Some(ORIGIN)).await.unwrap();
    let mut hello = hello();
    hello["capabilities"] = json!(["script_approval"]);
    send(&mut socket, hello).await;
    let welcome = next(&mut socket).await;
    assert_eq!(welcome["type"], "sys.welcome");
    let said = welcome["capabilities"].as_array().unwrap();
    assert!(said.contains(&json!("script_approval")), "{said:?}");
    // An answer to a question that was never asked, however it is worded, does nothing.
    for answer in [
        json!({ "id": "", "hash": "", "runtime": "rhai", "run": true }),
        json!({ "id": "0".repeat(32), "hash": "0".repeat(64), "runtime": "rhai", "run": true }),
    ] {
        send(
            &mut socket,
            json!({ "type": "script.answer", "answer": answer }),
        )
        .await;
    }
    // Frames are taken in order: the first complaint is about the frame sent after them.
    send(&mut socket, json!({ "type": "no.such.frame" })).await;
    loop {
        let frame = next(&mut socket).await;
        assert_ne!(frame["type"], "script.prompt", "{frame}");
        if frame["type"] == "sys.error" {
            let message = frame["message"].as_str().unwrap_or_default();
            assert!(message.contains("unusable frame"), "{frame}");
            break;
        }
    }
    assert!(!dir.path().join("approved-scripts.toml").exists());
    assert_eq!(node.hub.script_asks.pending(), 0);
    // No tool an agent is offered is about it.
    let client = mcp_client(&common::mcp_url(&node)).await;
    let tools = client.list_all_tools().await.unwrap();
    assert!(!tools.is_empty());
    for tool in tools {
        let text = format!("{} {}", tool.name, tool.description.unwrap_or_default());
        assert!(!text.contains("approv"), "{text}");
    }
}
