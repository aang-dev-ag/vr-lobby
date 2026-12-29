//! Conversation actions that scripts of an extension carry out, as the lobby page sees them: a
//! whole node, a stand-in page and the stand-in agent.

mod common;

use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{FakePage, until};
use serde_json::{Value, json};
use vr_lobby_bridge::config::Config;
use vr_lobby_bridge::ext::script::{CALL_LIMIT, WAIT_LIMIT};
use vr_lobby_bridge::hosted::{self, Hosted};
use vr_lobby_bridge::http::Node;
use vr_lobby_bridge::paths::Paths;

const AGENT: &str = env!("CARGO_BIN_EXE_acp_mock_agent");
const BRIDGE: &str = env!("CARGO_BIN_EXE_vr-lobby-bridge");

/// The example extension of docs/extensions, as an owner would copy it.
const EXAMPLE: [(&str, &str); 5] = [
    (
        "extensions.toml",
        include_str!("../../../../docs/extensions/extensions.toml"),
    ),
    (
        "conversations/extension.toml",
        include_str!("../../../../docs/extensions/conversations/extension.toml"),
    ),
    (
        "conversations/commands.toml",
        include_str!("../../../../docs/extensions/conversations/commands.toml"),
    ),
    (
        "conversations/builtin.rhai",
        include_str!("../../../../docs/extensions/conversations/builtin.rhai"),
    ),
    (
        "conversations/more.rhai",
        include_str!("../../../../docs/extensions/conversations/more.rhai"),
    ),
];

struct World {
    dir: tempfile::TempDir,
    node: Node,
    hosted: Arc<Hosted>,
    page: FakePage,
}

/// Writes a file of the owner's into a configuration directory.
fn write(dir: &tempfile::TempDir, name: &str, text: &str) {
    let file = dir.path().join(name);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

impl World {
    /// A node with a hosted agent, and these files under `extensions/`.
    async fn start(files: &[(&str, &str)]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        for (name, text) in files {
            write(&dir, &format!("extensions/{name}"), text);
        }
        let paths = Paths::new(std::fs::canonicalize(dir.path()).unwrap());
        let node = common::start().await;
        node.hub.ext.keep_in(paths.clone());
        let wrong = &node.hub.ext.current().wrong;
        assert!(wrong.is_empty(), "{wrong:?}");
        let kept = paths.dir.join("a.json");
        let config = Config::parse(&format!(
            "schema_version = 1\n[[providers]]\nid = \"a\"\nname = \"Mock a\"\n\
             command = '''\"{AGENT}\" --sessions \"{}\" --http'''\n",
            kept.display()
        ))
        .unwrap();
        let mut setup = hosted::setup(&config, &paths, node.addr.port())
            .unwrap()
            .unwrap();
        setup.shim = BRIDGE.into();
        let hosted = Hosted::start(node.hub.clone(), setup);
        let mut page = FakePage::connect(&node).await;
        idle(&mut page).await;
        Self {
            dir,
            node,
            hosted,
            page,
        }
    }

    fn say(&self, text: &str) {
        self.page
            .send(json!({ "type": "acp.request", "request": { "text": text, "source": "voice" } }));
    }

    /// Asks the agent, and waits until it has answered and is idle again.
    async fn ask(&mut self, text: &str) {
        self.page.request(text);
        loop {
            let frame = self.page.frame("acp.reply").await;
            if frame["done"] == true && frame["stop"].is_string() {
                break;
            }
        }
        idle(&mut self.page).await;
    }

    async fn caption(&self, part: &str) {
        let said = || {
            let ops = self.page.ops.lock().unwrap();
            ops.iter().any(|(op, args)| {
                op == "room_caption" && args["text"].as_str().is_some_and(|t| t.contains(part))
            })
        };
        until(said).await;
    }

    async fn sessions(&mut self, wanted: impl Fn(&Value) -> bool) -> Value {
        loop {
            let frame = self.page.frame("acp.sessions").await;
            if wanted(&frame) {
                return frame;
            }
        }
    }

    /// The line of what the player said to the lobby, with the lobby's answer `host`.
    async fn answered(&mut self, host: &str) -> Value {
        loop {
            let frame = self.page.frame("acp.convo_message").await;
            if frame["message"]["host"] == host {
                return frame["message"].clone();
            }
        }
    }

    async fn end(self) {
        self.hosted.close().await;
        self.node.shutdown().await;
    }
}

async fn idle(page: &mut FakePage) {
    loop {
        let frame = page.frame("acp.agent").await;
        if frame["agent"]["status"] == "idle" {
            return;
        }
    }
}

#[tokio::test]
async fn the_bridges_own_commands_written_as_scripts_do_the_same() {
    let mut world = World::start(&EXAMPLE).await;
    world.ask("say:one").await;

    world.say("New conversation.");
    let line = world.answered("starting a new conversation").await;
    assert_eq!(line["text"], "New conversation.");
    assert_eq!(line["convo"], "c1");
    world.caption("A new conversation has started.").await;
    world.sessions(|s| s["front"] == "c2").await;
    world.ask("say:two").await;

    world.say("list conversations");
    world.answered("listing your conversations").await;
    world.caption("Say \"conversation\" and its number").await;
    let listed = {
        let ops = world.page.ops.lock().unwrap();
        let texts = ops.iter().filter(|(op, _)| op == "room_caption");
        let mut texts = texts.filter_map(|(_, args)| args["text"].as_str().map(str::to_owned));
        texts.find(|t| t.starts_with("Conversations: ")).unwrap()
    };
    assert!(
        listed.contains("1. ") && listed.contains("(open now)"),
        "{listed}"
    );
    let other = listed
        .split(" · ")
        .position(|row| !row.contains("open now"))
        .unwrap_or_else(|| panic!("{listed}"))
        + 1;

    world.say(&format!("conversation {other}"));
    world
        .answered(&format!("opening conversation {other}"))
        .await;
    world.sessions(|s| s["front"] == "c1").await;
    world.caption("Now in: ").await;
    world.say("conversation 9");
    world.caption("There is no conversation 9.").await;
    world.end().await;
}

#[tokio::test]
async fn actions_the_bridge_does_not_have_are_added_by_a_script_alone() {
    let mut world = World::start(&EXAMPLE).await;
    world.ask("say:one").await;
    world.page.send(json!({ "type": "acp.session_browse" }));
    let listed = world
        .sessions(|s| !s["sessions"].as_array().unwrap().is_empty())
        .await;
    let id = listed["sessions"][0]["id"].as_str().unwrap().to_owned();

    // A name of the player's own, kept beside the conversations.
    world.say("Call this boats.");
    world
        .answered("this conversation is now called boats")
        .await;
    let named = world
        .sessions(|s| s["sessions"][0]["title"] == "boats")
        .await;
    assert_eq!(named["open"][0]["title"], "boats");

    // A second one, left idle, is parked from the first.
    world.page.send(json!({ "type": "acp.session_open" }));
    world.sessions(|s| s["front"] == "c2").await;
    idle(&mut world.page).await;
    world.ask("say:two").await;
    world
        .page
        .send(json!({ "type": "acp.session_open", "key": "c1" }));
    world.sessions(|s| s["front"] == "c1").await;
    world.say("park the others");
    world.answered("parking 1").await;

    // Put away: it leaves the list, and a new conversation takes its place in front.
    world.say("Archive this.");
    world.answered("archiving boats").await;
    let after = world
        .sessions(|s| !s["archived"].as_array().is_none_or(Vec::is_empty))
        .await;
    assert_eq!(after["archived"][0]["id"], id.as_str());
    assert_eq!(after["archived"][0]["title"], "boats");
    world.sessions(|s| s["front"] == "c3").await;
    world.end().await;
}

/// An extension whose script for "new conversation" never ends, and two more for commands of
/// its own that never end either. They are two files: each may be stopped three times.
const STUCK: [(&str, &str); 5] = [
    ("extensions.toml", "use = [\"stuck\"]"),
    (
        "stuck/extension.toml",
        "api = 2\nprovides = [\"commands\", \"scripts\"]\n[[script]]\nfile = \"stuck.rhai\"\n\
         actions = [\"conversation.new\", \"test.spin\"]\n\
         [[script]]\nfile = \"whirl.rhai\"\nactions = [\"test.whirl\"]\n",
    ),
    (
        "stuck/commands.toml",
        "[[command]]\naction = \"test.spin\"\nsay = [\"spin\"]\n\
         [[command]]\naction = \"test.whirl\"\nsay = [\"whirl\"]\n",
    ),
    ("stuck/whirl.rhai", "fn test_whirl(ctx) { loop { } }\n"),
    (
        "stuck/stuck.rhai",
        "fn conversation_new(ctx) { loop { } }\nfn test_spin(ctx) { loop { } }\n",
    ),
];

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_script_that_never_ends_is_stopped_and_the_bridge_does_its_own() {
    let mut world = World::start(&STUCK).await;
    world.ask("say:one").await;
    let agent = common::mcp_client(&common::mcp_url(&world.node)).await;

    // Stopped at its time; what is compiled in starts the conversation all the same.
    let began = Instant::now();
    world.say("new conversation");
    let line = world.answered("starting a new conversation").await;
    let took = began.elapsed();
    assert_eq!(line["text"], "new conversation");
    // Not before its time; how long after it a busy machine takes is given room.
    assert!(took >= CALL_LIMIT, "{took:?}");
    assert!(took < WAIT_LIMIT + Duration::from_secs(10), "{took:?}");
    world.caption("A new conversation has started.").await;
    world.sessions(|s| s["front"] == "c2").await;

    // Actions that only the scripts have, said four times: the thread of the scripts spins
    // for four times the time of a call, which is as long as a call is waited for, and nobody
    // is told anything before that. Meanwhile a tool listing on another connection is as quick
    // as ever: it is there before the scripts are done. That is the whole of the claim, and it
    // is exact; the time the scripts take (400 ms) against the listing (a few ms here, once the
    // first has compiled the tools' schemas) is the room a busy machine has.
    agent.list_all_tools().await.unwrap();
    const SPINS: u32 = 4;
    assert!(CALL_LIMIT * SPINS <= WAIT_LIMIT);
    let began = Instant::now();
    for said in ["spin", "spin", "whirl", "whirl"] {
        world.say(said);
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
    let asked = Instant::now();
    let tools = agent.list_all_tools().await.unwrap();
    let listing = asked.elapsed();
    assert!(!tools.is_empty());
    assert!(
        began.elapsed() < CALL_LIMIT * SPINS,
        "the scripts were done already"
    );
    eprintln!(
        "a tool listing while a script spun: {} µs; the action fell back after {} ms",
        listing.as_micros(),
        took.as_millis()
    );
    // The player is told that it did not work, each time, and not before the scripts' time.
    for _ in 0..SPINS {
        world.answered("that did not work").await;
    }
    assert!(began.elapsed() >= CALL_LIMIT * SPINS);

    // Stopped three times in a row, it is not called again.
    world.say("spin");
    world.answered("that did not work").await;

    // A reload reads it anew, mended.
    write(
        &world.dir,
        "extensions/stuck/stuck.rhai",
        "fn conversation_new(ctx) { new_conversation(); \"anew\" }\nfn test_spin(ctx) { \"round\" }\n",
    );
    world.node.hub.ext.reload();
    world.say("spin");
    world.answered("round").await;
    agent.cancel().await.unwrap();
    world.end().await;
}
