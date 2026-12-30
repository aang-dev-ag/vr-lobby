//! The bridge as a program: `serve --stdio` and `mcp-stdio`, and the progress of a long call.

mod common;

use std::process::Stdio;
use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

const BINARY: &str = env!("CARGO_BIN_EXE_vr-lobby-bridge");

/// An MCP client on a child's stdin and stdout, one JSON message per line.
struct Child_ {
    child: Child,
    stdin: ChildStdin,
    stdout: Lines<BufReader<ChildStdout>>,
    next: u64,
}

impl Child_ {
    async fn start(args: &[&str], envs: &[(&str, &str)]) -> Self {
        let mut child = Command::new(BINARY)
            .args(args)
            .envs(envs.iter().copied())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut this = Self {
            child,
            stdin,
            stdout,
            next: 0,
        };
        let hello = json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "stdio-test", "version": "0" } });
        let answer = this.request("initialize", hello).await;
        assert_eq!(answer["result"]["serverInfo"]["name"], "vr-lobby");
        this.write(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
            .await;
        this
    }

    async fn write(&mut self, message: Value) {
        let line = format!("{message}\n");
        self.stdin.write_all(line.as_bytes()).await.unwrap();
        self.stdin.flush().await.unwrap();
    }

    async fn request(&mut self, method: &str, params: Value) -> Value {
        self.next += 1;
        let id = self.next;
        self.write(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await;
        loop {
            let line = tokio::time::timeout(Duration::from_secs(20), self.stdout.next_line())
                .await
                .expect("an answer")
                .unwrap()
                .expect("stdout is open");
            // Nothing but MCP may be written to stdout.
            let message: Value = serde_json::from_str(&line).expect(&line);
            if message["id"] == id {
                return message;
            }
        }
    }

    /// Closes stdin: the program has to end by itself.
    async fn end(mut self) {
        drop(self.stdin);
        let status = tokio::time::timeout(Duration::from_secs(20), self.child.wait())
            .await
            .expect("it ends")
            .unwrap();
        assert!(status.success());
    }
}

#[tokio::test]
async fn an_agent_can_start_the_bridge_itself() {
    let dir = tempfile::tempdir().unwrap();
    let dir_arg = dir.path().to_str().unwrap();
    let mut agent = Child_::start(
        &[
            "--config-dir",
            dir_arg,
            "serve",
            "--stdio",
            "--bind",
            "127.0.0.1:0",
        ],
        &[],
    )
    .await;
    let tools = agent.request("tools/list", json!({})).await;
    // Every room tool but puppet_voice: no voice is configured.
    assert_eq!(tools["result"]["tools"].as_array().unwrap().len(), 40);
    let answer = agent
        .request(
            "tools/call",
            json!({ "name": "world_get", "arguments": {} }),
        )
        .await;
    assert_eq!(answer["result"]["isError"], true);
    agent.end().await;
}

#[tokio::test]
async fn mcp_stdio_passes_on_to_a_running_bridge() {
    let node = start().await;
    let page = FakePage::connect(&node).await;
    let mut agent = Child_::start(&["mcp-stdio", "--url", &mcp_url(&node)], &[]).await;
    let answer = agent
        .request(
            "tools/call",
            json!({ "name": "world_get", "arguments": {} }),
        )
        .await;
    assert!(
        answer["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("local_peer_id"),
        "{answer}"
    );
    assert_eq!(page.op_names(), ["get"]);
    assert_eq!(
        node.hub.list_agents()[0].client.as_deref(),
        Some("stdio-test")
    );
    agent.end().await;
    // It says goodbye, so the agent is off the list at once.
    until(|| node.hub.list_agents().is_empty()).await;
    node.shutdown().await;
}

#[tokio::test]
async fn a_bridge_that_is_gone_is_reported_not_waited_for() {
    let mut command = Command::new(BINARY);
    let mut child = command
        .args(["mcp-stdio", "--url", "http://127.0.0.1:9/mcp"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let initialize = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "x", "version": "0" } } });
    stdin
        .write_all(format!("{initialize}\n").as_bytes())
        .await
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    // Either it answers with an error or it ends; it does not hang.
    let answer = tokio::time::timeout(Duration::from_secs(20), lines.next_line())
        .await
        .expect("no hang")
        .unwrap();
    if let Some(answer) = answer {
        let answer: Value = serde_json::from_str(&answer).unwrap();
        assert!(answer["error"].is_object(), "{answer}");
    }
}

#[tokio::test]
async fn a_long_wait_reports_progress() {
    let node = start().await;
    let _page = FakePage::connect(&node).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let post = |session: Option<String>, body: Value| {
        let mut request = client
            .post(mcp_url(&node))
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .body(body.to_string());
        if let Some(session) = session {
            request = request.header("mcp-session-id", session);
        }
        request.send()
    };
    let initialized = post(None, json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "p", "version": "0" } } })).await.unwrap();
    let session = initialized.headers()["mcp-session-id"]
        .to_str()
        .unwrap()
        .to_owned();
    initialized.text().await.unwrap();
    post(
        Some(session.clone()),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    )
    .await
    .unwrap();
    let answer = post(Some(session), json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "lobby_next_request", "arguments": { "timeout_s": 11 }, "_meta": { "progressToken": "t" } } }))
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(answer.contains("notifications/progress"), "{answer}");
    assert!(answer.contains("waiting for the player"), "{answer}");
    assert!(answer.contains("\\\"request\\\":null"), "{answer}");
    node.shutdown().await;
}

#[tokio::test]
async fn an_endpoint_without_a_token_does_not_start() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("config.toml"),
        "schema_version = 1\nrole = \"endpoint\"\n[endpoint]\nbind = \"127.0.0.1:0\"\nsecret_ref = \"file:missing\"\n",
    )
    .unwrap();
    let ran = Command::new(BINARY)
        .arg("--config-dir")
        .arg(dir.path())
        .arg("endpoint")
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(Duration::from_secs(10), ran)
        .await
        .unwrap()
        .unwrap();
    assert!(!out.status.success());
    let said = String::from_utf8_lossy(&out.stderr);
    assert!(said.contains("endpoint.secret_ref"), "{said}");
}

#[tokio::test]
async fn config_check_reads_the_owners_catalog_and_names_broken_overrides() {
    let dir = tempfile::tempdir().unwrap();
    let write = |name: &str, text: &str| {
        let file = dir.path().join(name);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    };
    // `[[agents]]` of an endpoint names a catalog entry that only the owner's file has.
    write(
        "config.toml",
        "schema_version = 1\n[[agents]]\nid = \"a\"\ncatalog = \"mine\"\n",
    );
    write(
        "overrides/agents.json",
        r#"{"agents":[{"name":"mine","label":"Mine","launchCommand":"mine acp","installHint":"-"}]}"#,
    );
    let check = async || {
        Command::new(BINARY)
            .args(["config", "check"])
            .env("VR_LOBBY_BRIDGE_CONFIG_DIR", dir.path())
            .output()
            .await
            .unwrap()
    };
    let good = check().await;
    let said = String::from_utf8_lossy(&good.stdout);
    assert!(good.status.success(), "{good:?}");
    assert!(said.contains("in use: overrides/agents.json"), "{said}");
    // A build that is not a release has no key for packs, and says so.
    assert!(said.contains("shared pack: none (this build"), "{said}");

    // An extension's tool is in use, and one made for a later bridge is named and left out.
    write("extensions/extensions.toml", "use = [\"weather\"]");
    write(
        "extensions/weather/extension.toml",
        "api = 1\nprovides = [\"tools\"]",
    );
    write(
        "extensions/weather/tools.toml",
        "[[tool]]\nname = \"world_fog\"\ndescription = \"Fog.\"\nrun = { page = \"set_fog\" }\n",
    );
    write("overrides/tools.toml", "unasked = [\"world_fog\"]");
    let good = check().await;
    let said = String::from_utf8_lossy(&good.stdout);
    assert!(good.status.success(), "{good:?}");
    assert!(
        said.contains("in use: extensions/weather: 1 tools"),
        "{said}"
    );
    assert!(said.contains("in use: overrides/tools.toml"), "{said}");
    write(
        "extensions/weather/extension.toml",
        "api = 9\nprovides = []",
    );
    let bad = check().await;
    let said = String::from_utf8_lossy(&bad.stderr);
    assert!(
        !bad.status.success() && said.contains("extensions/weather: skipped"),
        "{said}"
    );
    std::fs::remove_dir_all(dir.path().join("extensions")).unwrap();

    write("overrides/tools.toml", "ask = [\"no_such_tool\"]");
    let bad = check().await;
    let said = String::from_utf8_lossy(&bad.stderr);
    assert!(
        !bad.status.success() && said.contains("no_such_tool"),
        "{said}"
    );
}

#[tokio::test]
async fn pack_check_says_whether_a_folder_is_a_pack_the_bridge_would_use() {
    let check = async |dir: &std::path::Path| {
        let args = [
            std::ffi::OsStr::new("pack"),
            "check".as_ref(),
            dir.as_os_str(),
        ];
        Command::new(BINARY).args(args).output().await.unwrap()
    };
    // The one in the repository, which is published with the page.
    let repository = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../pack");
    let good = check(&repository).await;
    let said = String::from_utf8_lossy(&good.stdout);
    assert!(good.status.success(), "{good:?}");
    assert!(said.contains("in use: pack/conversations:"), "{said}");

    // One with a file that no extension reads, and a tool that is not a page's.
    let dir = tempfile::tempdir().unwrap();
    let write = |name: &str, text: &str| {
        let file = dir.path().join(name);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    };
    write("extensions.toml", "use = [\"x\"]");
    write("x/extension.toml", "api = 2\nprovides = [\"tools\"]");
    write(
        "x/tools.toml",
        "[[tool]]\nname = \"world_fog\"\ndescription = \"Fog.\"\nrun = { builtin = \"lobby_say\" }\n",
    );
    write("x/agents.json", "{}");
    let bad = check(dir.path()).await;
    let said = String::from_utf8_lossy(&bad.stderr);
    assert!(!bad.status.success(), "{bad:?}");
    assert!(said.contains("run.builtin is not for a file"), "{said}");
    assert!(
        said.contains("pack/x/agents.json: no extension reads it"),
        "{said}"
    );
}
