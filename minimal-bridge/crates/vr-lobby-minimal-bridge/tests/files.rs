//! Files and pages read piece by piece, folders listed, and what an older page is told.

use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;
use vr_lobby_minimal_bridge::contracts::{
    BridgeState, Config, FeatureSeam, Secret, SecretRef, SecretResolver,
};
use vr_lobby_minimal_bridge::optional::OptionalFeature;
use vr_lobby_minimal_bridge::optional::web_fetch::fetch_part;
use vr_lobby_minimal_bridge::tls::ensure_crypto_provider;
use vr_lobby_minimal_bridge_proto::{
    BridgeFrame, EndpointManifest, EndpointProtocol, ExecutableKind, ExecutableManifest, Manifest,
    PageFrame,
};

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
    feature: OptionalFeature,
    frames: mpsc::Receiver<BridgeFrame>,
}

fn page(root: &std::path::Path) -> Page {
    let text = format!(
        "schema_version = 1\n[server]\nbind = \"127.0.0.1:0\"\norigins = []\n\
         [features.file_read]\nenabled = true\nroots = ['{}']\n",
        root.display()
    );
    let config: Config = toml::from_str(&text).expect("a configuration");
    let feature = OptionalFeature::new(BridgeState {
        config: Arc::new(config),
        secrets: Arc::new(NoSecrets),
        streams: Arc::default(),
        video_sockets: Arc::default(),
    });
    let (sink, frames) = mpsc::channel(8);
    feature.page_connected(sink);
    Page { feature, frames }
}

impl Page {
    async fn ask(&mut self, frame: Value) -> Value {
        let frame: PageFrame = serde_json::from_value(frame).expect("a page frame");
        self.feature.page_frame(frame).expect("taken");
        let answer = tokio::time::timeout(Duration::from_secs(10), self.frames.recv()).await;
        let answer = answer.expect("an answer in time").expect("an open sink");
        serde_json::to_value(answer).expect("a frame")
    }
}

fn body(frame: &Value) -> Vec<u8> {
    let body = frame["body_b64"].as_str().expect("a body");
    BASE64.decode(body).expect("base64")
}

#[tokio::test]
async fn a_file_is_read_piece_by_piece() {
    let root = tempfile::tempdir().expect("a folder");
    std::fs::write(root.path().join("ten"), "0123456789").expect("written");
    let mut page = page(root.path());
    for (offset, length, part) in [(0, 4, "0123"), (4, 4, "4567"), (8, 4, "89"), (20, 4, "")] {
        let read = page
            .ask(json!({ "type": "fs.read", "req_id": 1, "path": "ten",
                         "offset": offset, "length": length }))
            .await;
        assert_eq!(body(&read), part.as_bytes(), "{offset}");
        assert_eq!(read["size_bytes"], 10);
    }
}

#[tokio::test]
async fn folders_are_listed_inside_the_roots_only() {
    let folder = tempfile::tempdir().expect("a folder");
    let root = folder.path().join("root");
    std::fs::create_dir_all(root.join("sub")).expect("made");
    std::fs::write(root.join("b.txt"), "hi").expect("written");
    std::fs::write(folder.path().join("secret"), "no").expect("written");
    #[cfg(unix)]
    std::os::unix::fs::symlink(folder.path().join("secret"), root.join("out")).expect("linked");
    let mut page = page(&root);
    let list = |path: &str| json!({ "type": "fs.list", "req_id": 2, "path": path });

    let roots = page.ask(list("")).await;
    assert_eq!(roots["entries"][0]["name"], root.to_str().expect("text"));
    let listed = page.ask(list(root.to_str().expect("text"))).await;
    let names: Vec<_> = listed["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .map(|entry| (&entry["name"], &entry["dir"], &entry["size_bytes"]))
        .collect();
    assert_eq!(
        names,
        [
            (&json!("b.txt"), &json!(false), &json!(2)),
            (&json!("sub"), &json!(true), &json!(0)),
        ]
    );
    for outside in ["..", "/", "b.txt"] {
        let refused = page.ask(list(outside)).await;
        assert_eq!(refused["ok"], false, "{outside}");
    }
}

#[tokio::test]
async fn a_web_page_is_fetched_piece_by_piece() {
    ensure_crypto_provider();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("a port");
    let url = format!("http://{}/", listener.local_addr().expect("its address"));
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let _ = socket.read(&mut [0; 1024]).await;
            let answer = "HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n\
                          0123456789";
            let _ = socket.write_all(answer.as_bytes()).await;
        }
    });
    let here = |_: IpAddr| true;
    for (offset, length, part, more) in [(0, 4, "0123", true), (6, 4, "6789", false)] {
        let fetched = fetch_part(&url, here, offset, length)
            .await
            .expect("fetched");
        assert_eq!(fetched.body, part.as_bytes());
        assert_eq!(fetched.truncated, more, "{offset}");
    }
}

#[test]
fn an_older_page_is_told_only_what_it_reads() {
    let program = |kind| ExecutableManifest {
        id: "one".into(),
        kind,
        cwd: None,
        page_env: false,
        provides: None,
    };
    let endpoint = |protocol| EndpointManifest {
        id: "one".into(),
        protocol,
        provides: None,
    };
    let manifest = Manifest {
        executables: [
            ExecutableKind::StdioLines,
            ExecutableKind::StdioBytes,
            ExecutableKind::Pty,
            ExecutableKind::OneshotFile,
        ]
        .map(program)
        .into(),
        endpoints: [EndpointProtocol::Udp, EndpointProtocol::Tcp]
            .map(endpoint)
            .into(),
        ..Manifest::default()
    };
    let old = manifest.clone().for_version(2);
    assert_eq!(old.executables.len(), 2);
    assert_eq!(old.endpoints, [endpoint(EndpointProtocol::Tcp)]);
    assert_eq!(manifest.clone().for_version(3), manifest);
}
