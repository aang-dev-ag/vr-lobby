//! Programs beyond lines of text: bytes as they are, a terminal, the input file's name, and giving
//! up on a command that runs.
#![cfg(unix)]

use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use vr_lobby_minimal_bridge::contracts::{
    BridgeState, Config, FeatureSeam, Secret, SecretRef, SecretResolver, StreamRegistry,
    VideoWsRegistry,
};
use vr_lobby_minimal_bridge::exec::ExecFeature;
use vr_lobby_minimal_bridge_proto::{BridgeFrame, PageFrame};

struct NoSecrets;

impl SecretResolver for NoSecrets {
    fn env_secret_names(&self) -> Vec<String> {
        Vec::new()
    }

    fn resolve(&self, _reference: &SecretRef) -> anyhow::Result<Secret> {
        anyhow::bail!("there are none")
    }
}

struct Page {
    feature: ExecFeature,
    frames: mpsc::Receiver<BridgeFrame>,
}

/// One executable that runs `script` in `sh`.
fn page(kind: &str, script: &str, extra: &str) -> Page {
    let text = format!(
        "schema_version = 1\n[server]\nbind = \"127.0.0.1:0\"\norigins = []\n\
         [[features.executables]]\nid = \"one\"\nkind = \"{kind}\"\n\
         command = '''sh -c '{script}' {{file}}'''\n{extra}\n"
    );
    let config: Config = toml::from_str(&text).expect("a configuration");
    let feature = ExecFeature::new(BridgeState {
        config: Arc::new(config),
        secrets: Arc::new(NoSecrets),
        streams: Arc::new(StreamRegistry::default()),
        video_sockets: Arc::new(VideoWsRegistry::default()),
    });
    let (sink, frames) = mpsc::channel(64);
    feature.page_connected(sink);
    Page { feature, frames }
}

impl Page {
    fn send(&self, frame: Value) {
        let frame: PageFrame = serde_json::from_value(frame).expect("a page frame");
        self.feature.page_frame(frame).expect("a frame of exec");
    }

    async fn next(&mut self) -> Value {
        let frame = tokio::time::timeout(Duration::from_secs(10), self.frames.recv()).await;
        let frame = frame.expect("a frame in time").expect("an open sink");
        serde_json::to_value(frame).expect("a frame")
    }

    async fn handle(&mut self, spawn: Value) -> String {
        self.send(spawn);
        let spawned = self.next().await;
        assert_eq!(spawned["type"], "exec.spawned", "{spawned}");
        spawned["handle_id"].as_str().expect("a handle").to_owned()
    }

    /// The bytes of `exec.output` until they hold `text`.
    async fn output(&mut self, text: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        while !bytes.windows(text.len()).any(|part| part == text) {
            let frame = self.next().await;
            assert_eq!(frame["type"], "exec.output", "{frame}");
            let data = frame["data_b64"].as_str().expect("data");
            bytes.extend(BASE64.decode(data).expect("base64"));
        }
        bytes
    }

    fn write(&self, handle: &str, bytes: &[u8]) {
        let data = BASE64.encode(bytes);
        self.send(json!({ "type": "exec.write_bytes", "handle_id": handle, "data_b64": data }));
    }
}

#[tokio::test]
async fn bytes_pass_as_they_are() {
    let mut page = page("stdio-bytes", "cat", "");
    let handle = page
        .handle(json!({ "type": "exec.spawn", "req_id": 1, "id": "one" }))
        .await;
    let sent = [0, 255, b'\n', 13, 27, b'x'];
    page.write(&handle, &sent);
    assert_eq!(page.output(b"x").await, sent);
    page.send(json!({ "type": "exec.close", "handle_id": handle }));
    assert_eq!(page.next().await["type"], "exec.exited");
}

#[tokio::test]
async fn a_terminal_has_the_size_the_page_gives() {
    let script = "stty size; read line; stty size; echo end";
    let mut page = page("pty", script, "");
    let spawn = json!({ "type": "exec.spawn", "req_id": 1, "id": "one",
                        "terminal": { "cols": 101, "rows": 31 } });
    let handle = page.handle(spawn).await;
    page.output(b"31 101").await;
    page.send(json!({ "type": "exec.resize", "handle_id": handle,
                      "size": { "cols": 62, "rows": 17 } }));
    page.write(&handle, b"\n");
    page.output(b"end").await;
}

#[tokio::test]
async fn the_input_file_is_named_as_configured() {
    for (extra, name) in [("", "file.wav"), ("file_ext = \"png\"", "file.png")] {
        let mut page = page("oneshot-file", "echo ${0##*/}", extra);
        page.send(json!({ "type": "exec.run", "req_id": 2, "id": "one",
                          "input_file_b64": "aGk=" }));
        let result = page.next().await;
        let out = result["stdout_b64"].as_str().expect("its output");
        let out = BASE64.decode(out).expect("base64");
        assert_eq!(String::from_utf8_lossy(&out).trim(), name, "{result}");
    }
}

#[tokio::test]
async fn a_run_given_up_ends_and_is_not_answered() {
    let folder = tempfile::tempdir().expect("a folder");
    let mark = folder.path().join("done");
    let script = format!("sleep 1; : > {}", mark.display());
    let mut page = page("oneshot-file", &script, "");
    page.send(json!({ "type": "exec.run", "req_id": 3, "id": "one", "input_file_b64": "aGk=" }));
    tokio::time::sleep(Duration::from_millis(200)).await;
    page.feature.cancel(3);
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(page.frames.try_recv().is_err(), "no answer");
    assert!(!mark.exists(), "it was ended");
}

#[tokio::test]
async fn a_run_ends_with_all_it_started_when_the_page_or_the_feature_goes() {
    let folder = tempfile::tempdir().expect("a folder");
    for page_leaves in [true, false] {
        let mark = folder.path().join(format!("done-{page_leaves}"));
        let begun = folder.path().join(format!("begun-{page_leaves}"));
        let script = format!(
            "(sleep 1; : > {}) & : > {}; wait",
            mark.display(),
            begun.display()
        );
        let page = page("oneshot-file", &script, "");
        page.send(json!({ "type": "exec.run", "req_id": 3, "id": "one" }));
        while !begun.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let Page { feature, .. } = page;
        if page_leaves {
            feature.page_disconnected();
        } else {
            drop(feature);
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(!mark.exists(), "it was ended");
    }
}
