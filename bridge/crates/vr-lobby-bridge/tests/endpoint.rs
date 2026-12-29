//! An endpoint and a node on this computer: the tunnel, the room's tools back through it, what is
//! refused, and the endpoint's other routes.

mod common;

use std::path::PathBuf;
use std::sync::Arc;

use common::{FakePage, TOKEN};
use serde_json::Value;
#[cfg(unix)]
use serde_json::json;
use vr_lobby_bridge::config::Config;
use vr_lobby_bridge::config_store::write_atomic;
use vr_lobby_bridge::endpoint::{self, Endpoint, EndpointOptions, agents::Agents};
use vr_lobby_bridge::hosted::{self, Hosted, HostedSetup};
use vr_lobby_bridge::http::Node;
use vr_lobby_bridge::paths::Paths;
use vr_lobby_bridge::secrets::{OsKeyStore, Secret};
use vr_lobby_bridge::stt::SttRouter;

const AGENT: &str = env!("CARGO_BIN_EXE_acp_mock_agent");
const BRIDGE: &str = env!("CARGO_BIN_EXE_vr-lobby-bridge");
const ENDPOINT_TOKEN: &str = "endpoint-token-0123456789-0123456789";

/// The two computers, each with a configuration directory of its own.
struct Rig {
    node_dir: tempfile::TempDir,
    endpoint_dir: tempfile::TempDir,
}

impl Rig {
    fn new() -> Self {
        let rig = Self {
            node_dir: tempfile::tempdir().unwrap(),
            endpoint_dir: tempfile::tempdir().unwrap(),
        };
        write_atomic(&rig.node_paths().dir.join("key"), ENDPOINT_TOKEN.as_bytes()).unwrap();
        rig
    }

    fn node_paths(&self) -> Paths {
        Paths::new(std::fs::canonicalize(self.node_dir.path()).unwrap())
    }

    fn endpoint_paths(&self) -> Paths {
        Paths::new(std::fs::canonicalize(self.endpoint_dir.path()).unwrap())
    }

    async fn endpoint(&self, flags: &str, stt: &str) -> Endpoint {
        self.secured(flags, stt, None).await
    }

    async fn secured(
        &self,
        flags: &str,
        stt: &str,
        tls: Option<tokio_rustls::TlsAcceptor>,
    ) -> Endpoint {
        let paths = self.endpoint_paths();
        let sessions = paths.dir.join("sessions.json");
        let text = format!(
            "schema_version = 1\nrole = \"endpoint\"\n{stt}\n[[agents]]\nid = \"mock\"\nname = \"Stand-in\"\ncommand = '''\"{AGENT}\" --sessions \"{}\" {flags}'''\n[[agents.extra_mcp]]\nname = \"own\"\nurl = \"http://127.0.0.1:9/mcp\"\n[[agents]]\nid = \"gone\"\ncommand = \"no-such-program-here\"\n",
            sessions.display()
        );
        let config = Config::parse(&text).unwrap();
        let stt = config
            .stt
            .as_ref()
            .map(|s| SttRouter::new(s, &paths, &OsKeyStore).unwrap());
        endpoint::start(EndpointOptions {
            bind: "127.0.0.1:0".parse().unwrap(),
            token: Secret::new(ENDPOINT_TOKEN),
            name: "Test box".into(),
            agents: Agents {
                list: config.agents,
                paths,
                extra_path: Vec::new(),
                strip_env: Vec::new(),
            },
            stt,
            tts: None,
            tls,
            shim: BRIDGE.into(),
        })
        .await
        .unwrap()
    }

    /// A node's hosted setup with one provider, described by the lines after its id and name.
    fn setup(&self, node: &Node, provider: &str) -> HostedSetup {
        let key = self.node_paths().dir.join("key");
        let text = format!(
            "schema_version = 1\n[[providers]]\nid = \"far\"\nname = \"Far\"\n{provider}\nsecret_ref = '''file:{}'''\n",
            key.display()
        );
        let config = Config::parse(&text).unwrap();
        let mut setup = hosted::setup(&config, &self.node_paths(), node.addr.port())
            .unwrap()
            .unwrap();
        setup.tools = Some(node.tunnelled_tools());
        // What `current_exe` is in the bridge; here it is the test.
        setup.shim = BRIDGE.into();
        setup
    }

    async fn world(&self, provider: &str) -> World {
        let node = common::start().await;
        let hosted = Hosted::start(node.hub.clone(), self.setup(&node, provider));
        let mut page = FakePage::connect(&node).await;
        status(&mut page, "idle").await;
        World { node, hosted, page }
    }
}

fn tunnel(to: &Endpoint, agent: &str) -> String {
    format!(
        "endpoint = \"ws://127.0.0.1:{}\"\nagent = \"{agent}\"",
        to.addr.port()
    )
}

struct World {
    node: Node,
    hosted: Arc<Hosted>,
    page: FakePage,
}

impl World {
    async fn answer(&mut self) -> String {
        loop {
            let frame = self.page.frame("acp.reply").await;
            if frame["done"] == true && frame["stop"].is_string() {
                return frame["text"].as_str().unwrap().to_owned();
            }
        }
    }

    async fn ask(&mut self, text: &str) -> String {
        self.page.request(text);
        let answer = self.answer().await;
        status(&mut self.page, "idle").await;
        answer
    }

    async fn end(self) {
        self.hosted.close().await;
        self.node.shutdown().await;
    }
}

async fn status(page: &mut FakePage, wanted: &str) -> Value {
    loop {
        let frame = page.frame("acp.agent").await;
        if frame["agent"]["status"] == wanted {
            return frame["agent"].clone();
        }
    }
}

const WIDGET: &str = r#"{"id":"w","doc":{"root":{"type":"text","text":"From afar"}}}"#;

#[tokio::test]
async fn the_conversations_of_an_endpoints_agent_are_listed() {
    let rig = Rig::new();
    let endpoint = rig.endpoint("--http", "").await;
    let mut world = rig.world(&tunnel(&endpoint, "mock")).await;
    assert_eq!(world.ask("say:one").await, "one");
    // The agent has them in its own folder: asked about the node's, it would have none.
    world
        .page
        .out
        .send(serde_json::json!({ "type": "acp.session_browse" }))
        .unwrap();
    loop {
        let frame = world.page.frame("acp.sessions").await;
        if frame["sessions"].as_array().is_some_and(|s| s.len() == 1) {
            break;
        }
    }
    world.end().await;
    endpoint.shutdown().await;
}

#[tokio::test]
async fn an_agent_of_an_endpoint_answers_and_builds_the_nodes_panel() {
    // With MCP over HTTP, and through the stdio shim of the endpoint's computer.
    for flags in ["--http", ""] {
        let rig = Rig::new();
        let endpoint = rig.endpoint(flags, "").await;
        let mut world = rig.world(&tunnel(&endpoint, "mock")).await;
        // The mock prefixes its introduction only to what it echoes.
        assert_eq!(world.ask("say:over there").await, "over there", "{flags}");

        let tools = world.ask("mcptools").await;
        assert!(tools.contains("ui_put_widget"), "{flags}: {tools}");
        world.page.request(&format!("mcp:ui_put_widget:{WIDGET}"));
        let panel = loop {
            let frame = world.page.frame("ui.panel").await;
            if frame.to_string().contains("From afar") {
                break frame;
            }
        };
        assert!(panel["panel"].is_object(), "{flags}: {panel}");
        world.answer().await;
        status(&mut world.page, "idle").await;

        // A large result crosses the tunnel whole.
        let guide = world.ask("mcp:ui_get_guide:{}").await;
        assert!(guide.len() > 2000, "{flags}: {guide}");

        // It may not name a file of the VR computer.
        let refused = world
            .ask(r#"mcp:world_upload_asset:{"path":"/etc/hosts"}"#)
            .await;
        assert!(refused.contains("another computer"), "{flags}: {refused}");

        // Its workspace and the address of its tools are its own computer's.
        let session: Value = serde_json::from_str(&world.ask("session").await).unwrap();
        let cwd = PathBuf::from(session["cwd"].as_str().unwrap());
        assert!(
            cwd.starts_with(rig.endpoint_paths().dir),
            "{}",
            cwd.display()
        );
        let servers = session["mcpServers"].as_array().unwrap();
        let tools_at = servers[0].to_string();
        assert!(
            !tools_at.contains(&format!("127.0.0.1:{}/", world.node.addr.port())),
            "{tools_at}"
        );
        assert_eq!(servers[0]["type"] == "http", flags == "--http");
        // The endpoint's own server, which this agent only takes when it does HTTP.
        assert_eq!(servers.len(), if flags == "--http" { 2 } else { 1 });

        #[cfg(unix)]
        let pid: i32 = world.ask("pid").await.trim().parse().unwrap();
        world.end().await;
        endpoint.shutdown().await;
        // The agent on the endpoint ended with the node's conversation.
        #[cfg(unix)]
        common::until(|| {
            // SAFETY: signal 0 only asks whether the process is there.
            unsafe { libc::kill(pid, 0) != 0 }
        })
        .await;
    }
}

#[tokio::test]
async fn why_a_far_agent_ended_is_told() {
    let rig = Rig::new();
    let endpoint = rig.endpoint("--http", "").await;
    let mut world = rig.world(&tunnel(&endpoint, "mock")).await;
    world.page.request("crash");
    let said = loop {
        let frame = world.page.frames.recv().await.unwrap();
        let text = frame.to_string();
        if text.contains("exit code 3") {
            break text;
        }
    };
    assert!(said.contains("something went badly wrong"), "{said}");
    world.end().await;
    endpoint.shutdown().await;
}

#[tokio::test]
async fn what_an_endpoint_refuses_is_said_plainly() {
    let rig = Rig::new();
    let endpoint = rig.endpoint("", "").await;
    let node = common::start().await;
    let test = async |provider: String| {
        hosted::test_provider(rig.setup(&node, &provider), "far")
            .await
            .unwrap_err()
    };

    let unknown = test(tunnel(&endpoint, "other")).await;
    assert!(unknown.message.contains("has no agent"), "{unknown:?}");
    let missing = test(tunnel(&endpoint, "gone")).await;
    assert_eq!(missing.code, "spawn_failed");
    assert!(missing.message.contains("was not found"), "{missing:?}");

    write_atomic(&rig.node_paths().dir.join("key"), b"wrong-token").unwrap();
    let refused = test(tunnel(&endpoint, "mock")).await;
    assert_eq!(refused.code, "auth_required", "{refused:?}");

    let port = endpoint.addr.port();
    endpoint.shutdown().await;
    let gone = test(format!(
        "endpoint = \"ws://127.0.0.1:{port}\"\nagent = \"mock\""
    ))
    .await;
    assert!(gone.message.contains("cannot be reached"), "{gone:?}");
    node.shutdown().await;
}

#[tokio::test]
async fn every_route_wants_the_token_and_no_web_page() {
    let rig = Rig::new();
    let endpoint = rig.endpoint("", "").await;
    let base = format!("http://127.0.0.1:{}", endpoint.addr.port());
    vr_lobby_bridge::init_tls();
    let http = reqwest::Client::new();
    for path in ["/info", "/bridge", "/agents/mock/acp", "/v1/listen"] {
        let none = http.get(format!("{base}{path}")).send().await.unwrap();
        assert_eq!(none.status(), 401, "{path}");
        let page = http
            .get(format!("{base}{path}"))
            .bearer_auth(ENDPOINT_TOKEN)
            .header("Origin", common::ORIGIN)
            .send()
            .await
            .unwrap();
        assert_eq!(page.status(), 403, "{path}");
        // The node's pairing token is not the endpoint's.
        let other = http
            .get(format!("{base}{path}"))
            .bearer_auth(TOKEN)
            .send()
            .await
            .unwrap();
        assert_eq!(other.status(), 401, "{path}");
    }
    let info: Value = http
        .get(format!("{base}/info"))
        .bearer_auth(ENDPOINT_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["name"], "Test box");
    assert_eq!(info["protocol_version"], 2);
    assert_eq!(info["agents"][0]["id"], "mock");
    assert_eq!(info["agents"][0]["name"], "Stand-in");
    assert!(info.get("stt").is_none());
    endpoint.shutdown().await;
}

#[tokio::test]
async fn another_acp_client_reaches_an_agent_over_http_and_websocket() {
    let rig = Rig::new();
    let endpoint = rig.endpoint("", "").await;
    for scheme in ["http", "ws"] {
        let url = format!(
            "url = \"{scheme}://127.0.0.1:{}/agents/mock/acp\"",
            endpoint.addr.port()
        );
        let mut world = rig.world(&url).await;
        assert_eq!(
            world.ask("say:by the front door").await,
            "by the front door"
        );
        // On this computer, so the room's tools are within its reach.
        let tools = world.ask("mcptools").await;
        assert!(tools.contains("world_spawn"), "{scheme}: {tools}");
        world.end().await;
    }
    endpoint.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn an_endpoint_writes_down_speech() {
    let rig = Rig::new();
    let endpoint = rig
        .endpoint(
            "",
            "[stt]\nprotocol = \"cmd\"\ncmd = \"sh -c 'echo spoken words' {file}\"",
        )
        .await;
    let base = format!("127.0.0.1:{}", endpoint.addr.port());
    // A node's deepgram adapter against the endpoint, as a node uses it.
    let node_stt = Config::parse(&format!(
        "schema_version = 1\n[stt]\nprotocol = \"deepgram\"\nurl = \"ws://{base}/v1/listen\"\nsecret_ref = '''file:{}'''\n",
        rig.node_paths().dir.join("key").display()
    ))
    .unwrap()
    .stt
    .unwrap();
    let router = SttRouter::new(&node_stt, &rig.node_paths(), &OsKeyStore).unwrap();
    let node = common::start_with(Some(router)).await;
    // One second of a tone.
    let pcm: Vec<u8> = (0..16_000i32)
        .flat_map(|i| (((i % 40) * 500 - 10_000) as i16).to_le_bytes())
        .collect();
    let mut wav =
        b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data"
            .to_vec();
    wav.extend((pcm.len() as u32).to_le_bytes());
    wav.extend(&pcm);
    vr_lobby_bridge::init_tls();
    let form = reqwest::multipart::Form::new().part(
        "file",
        reqwest::multipart::Part::bytes(wav).file_name("a.wav"),
    );
    let said: Value = reqwest::Client::new()
        .post(format!(
            "http://127.0.0.1:{}/v1/audio/transcriptions",
            node.addr.port()
        ))
        .bearer_auth(TOKEN)
        .multipart(form)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(said, json!({ "text": "spoken words" }));
    node.shutdown().await;
    endpoint.shutdown().await;
}

#[tokio::test]
async fn with_a_certificate_it_speaks_tls_and_still_answers_this_computer_plainly() {
    let rig = Rig::new();
    let made = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
    let paths = rig.endpoint_paths();
    write_atomic(&paths.dir.join("cert.pem"), made.cert.pem().as_bytes()).unwrap();
    write_atomic(
        &paths.dir.join("key.pem"),
        made.signing_key.serialize_pem().as_bytes(),
    )
    .unwrap();
    let tls =
        vr_lobby_bridge::tls::acceptor(&paths.dir.join("cert.pem"), &paths.dir.join("key.pem"))
            .unwrap();
    let endpoint = rig.secured("", "", Some(tls)).await;
    let root = reqwest::Certificate::from_pem(made.cert.pem().as_bytes()).unwrap();
    let http = reqwest::Client::builder()
        .tls_certs_only([root])
        .build()
        .unwrap();
    for scheme in ["https://localhost", "http://127.0.0.1"] {
        let info = http
            .get(format!("{scheme}:{}/info", endpoint.addr.port()))
            .bearer_auth(ENDPOINT_TOKEN)
            .send()
            .await
            .unwrap();
        assert_eq!(info.status(), 200, "{scheme}");
    }
    endpoint.shutdown().await;
}

#[tokio::test]
async fn an_agent_of_an_endpoint_fetches_a_shared_picture_through_the_tunnel() {
    for flags in ["--http", ""] {
        let rig = Rig::new();
        let endpoint = rig.endpoint(flags, "").await;
        let mut world = rig.world(&tunnel(&endpoint, "mock")).await;
        world
            .page
            .out
            .send(serde_json::json!({
                "type": "acp.request",
                "request": {
                    "text": "mcp:lobby_get_picture:{}",
                    "picture": { "mime": "image/jpeg", "data_b64": "aGVsbG8=" },
                },
            }))
            .unwrap();
        let reply = world.answer().await;
        status(&mut world.page, "idle").await;
        let payload = reply
            .lines()
            .find_map(|line| {
                line.split_once("lobby_get_picture -> ")
                    .map(|(_, rest)| rest)
            })
            .unwrap_or_else(|| panic!("{flags}: unexpected reply: {reply}"));
        let info: Value = serde_json::from_str(payload).unwrap();
        assert_eq!(info["source"], "player", "{flags}: {info}");
        assert_eq!(info["size_bytes"], 5, "{flags}: {info}");
        assert!(info.get("data_b64").is_none(), "{flags}: {info}");

        let url = info["url"].as_str().unwrap();
        let parsed = url::Url::parse(url).unwrap();
        assert_eq!(parsed.host_str(), Some("127.0.0.1"), "{flags}: {url}");
        assert_ne!(
            parsed.port(),
            Some(world.node.addr.port()),
            "{flags}: expected the endpoint tunnel port, got node port in {url}"
        );

        let response = reqwest::Client::new().get(url).send().await.unwrap();
        assert_eq!(response.status(), 200, "{flags}: {url}");
        assert_eq!(
            response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("image/jpeg")
        );
        assert_eq!(
            response
                .headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"hello");

        world.end().await;
        endpoint.shutdown().await;
    }
}
