//! The hosted agent as the lobby page sees it: a whole node, a stand-in page and the stand-in
//! agent.

mod common;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use common::{FakePage, until};
use serde_json::{Value, json};
use vr_lobby_bridge::acp::desktop::Desktop;
use vr_lobby_bridge::config::Config;
use vr_lobby_bridge::hosted::{self, Hosted, HostedSetup};
use vr_lobby_bridge::http::Node;
use vr_lobby_bridge::paths::Paths;

const AGENT: &str = env!("CARGO_BIN_EXE_acp_mock_agent");
const BRIDGE: &str = env!("CARGO_BIN_EXE_vr-lobby-bridge");

struct Rig {
    dir: tempfile::TempDir,
}

impl Rig {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
        }
    }

    /// Writes a file of the owner's into the configuration directory.
    fn write(&self, name: &str, text: &str) {
        let file = self.dir.path().join(name);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }

    fn paths(&self) -> Paths {
        Paths::new(std::fs::canonicalize(self.dir.path()).unwrap())
    }

    /// The command of a provider that runs the stand-in with `flags`, keeping its sessions in the
    /// rig's `<name>.json`.
    fn command(&self, name: &str, flags: &str) -> String {
        let kept = self.paths().dir.join(format!("{name}.json"));
        format!("\"{AGENT}\" --sessions \"{}\" {flags}", kept.display())
    }

    fn setup(&self, port: u16, providers: &[(&str, String)]) -> HostedSetup {
        let mut text = String::from("schema_version = 1\n");
        for (id, command) in providers {
            text.push_str(&format!(
                "[[providers]]\nid = \"{id}\"\nname = \"Mock {id}\"\ncommand = '''{command}'''\n"
            ));
        }
        let config = Config::parse(&text).unwrap();
        let mut setup = hosted::setup(&config, &self.paths(), port)
            .unwrap()
            .unwrap();
        setup.shim = BRIDGE.into();
        setup.timeouts.cancel_grace = Duration::from_millis(500);
        setup
    }

    async fn start(&self, flags: &str) -> World {
        let command = self.command("a", flags);
        self.start_with(&[("a", command)], |_| {}).await
    }

    async fn start_with(
        &self,
        providers: &[(&str, String)],
        change: impl FnOnce(&mut HostedSetup),
    ) -> World {
        let node = common::start().await;
        node.hub.ext.keep_in(self.paths());
        let mut setup = self.setup(node.addr.port(), providers);
        change(&mut setup);
        let workspace = setup.workspace.clone();
        let hosted = Hosted::start(node.hub.clone(), setup);
        let mut page = FakePage::connect(&node).await;
        ready(&mut page).await;
        World {
            node,
            hosted,
            page,
            workspace,
        }
    }
}

struct World {
    node: Node,
    hosted: Arc<Hosted>,
    page: FakePage,
    workspace: PathBuf,
}

impl World {
    fn send(&self, frame: Value) {
        self.page.out.send(frame).unwrap();
    }

    fn say(&self, text: &str) {
        self.page
            .out
            .send(json!({ "type": "acp.request", "request": { "text": text, "source": "voice" } }))
            .unwrap();
    }

    /// Asks, and gives the whole answer once the agent is idle again.
    async fn ask(&mut self, text: &str) -> String {
        self.page.request(text);
        let answer = self.answer().await;
        ready(&mut self.page).await;
        answer
    }

    async fn answer(&mut self) -> String {
        loop {
            let frame = self.page.frame("acp.reply").await;
            if frame["done"] == true && frame["stop"].is_string() {
                return frame["text"].as_str().unwrap().to_owned();
            }
        }
    }

    /// The captions the page was asked to show.
    fn captions(&self) -> Vec<String> {
        self.page
            .ops
            .lock()
            .unwrap()
            .iter()
            .filter(|(op, _)| op == "room_caption")
            .map(|(_, args)| args["text"].as_str().unwrap_or_default().to_owned())
            .collect()
    }

    async fn caption(&self, part: &str) {
        until(|| self.captions().iter().any(|c| c.contains(part))).await;
    }

    /// The next list of conversations that `wanted` accepts.
    async fn sessions(&mut self, wanted: impl Fn(&Value) -> bool) -> Value {
        loop {
            let frame = self.page.frame("acp.sessions").await;
            if wanted(&frame) {
                return frame;
            }
        }
    }

    async fn line(&mut self, wanted: impl Fn(&Value) -> bool) -> Value {
        loop {
            let frame = self.page.frame("acp.convo_message").await;
            if wanted(&frame["message"]) {
                return frame["message"].clone();
            }
        }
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

async fn ready(page: &mut FakePage) -> Value {
    status(page, "idle").await
}

fn open_states(sessions: &Value) -> Vec<String> {
    sessions["open"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["state"].as_str().unwrap().to_owned())
        .collect()
}

const WIDGET: &str = r#"{"id":"w","doc":{"root":{"type":"text","text":"Timer here"}}}"#;

#[tokio::test]
async fn a_request_is_answered_and_both_are_in_the_conversation() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    world.page.request("say:hello there");
    let asked = world.line(|m| m["from"] == "player").await;
    assert_eq!(asked["text"], "say:hello there");
    assert_eq!(asked["taken_by"]["id"], "acp");
    assert_eq!(asked["convo"], "c1");
    assert_eq!(world.answer().await, "hello there");
    let answered = world.line(|m| m["from"] == "agent").await;
    assert_eq!(answered["agent"]["name"], "Mock a");
    let notice = world.page.frame("acp.convo_reply").await;
    assert_eq!(
        (notice["convo"].as_str(), notice["text"].as_str()),
        (Some("c1"), Some("hello there"))
    );

    // One lobby_say is its quick reaction: the answer still gets its notice.
    ready(&mut world.page).await;
    world.page.request(r#"mcp:lobby_say:{"text":"on it"}"#);
    world.caption("on it").await;
    world.answer().await;
    world.page.frame("acp.convo_reply").await;

    // With a second it speaks for itself, and needs no notice.
    ready(&mut world.page).await;
    world
        .page
        .request("mcp:lobby_say:{\"text\":\"looking\"}\nmcp:lobby_say:{\"text\":\"spoken aloud\"}");
    world.caption("spoken aloud").await;
    world.answer().await;
    let after = tokio::time::timeout(
        Duration::from_millis(500),
        world.page.frame("acp.convo_reply"),
    );
    assert!(after.await.is_err());
    world.end().await;
}

#[tokio::test]
async fn the_agent_builds_its_panel_and_the_player_keeps_or_undoes_it() {
    for flags in ["--http", ""] {
        let rig = Rig::new();
        let mut world = rig.start(flags).await;
        let tools = world.ask("mcptools").await;
        assert!(tools.contains("ui_put_widget"), "{flags}: {tools}");

        world.page.request(&format!("mcp:ui_put_widget:{WIDGET}"));
        let change = loop {
            let frame = world.page.frame("ui.change").await;
            if !frame["change"].is_null() {
                break frame;
            }
        };
        assert!(
            change["change"]["label"]
                .as_str()
                .unwrap()
                .contains("Added"),
            "{change}"
        );
        world.answer().await;
        ready(&mut world.page).await;

        world.send(json!({ "type": "ui.change_action", "action": "undo" }));
        let undone = loop {
            let frame = world.page.frame("ui.panel").await;
            if frame.get("panel").is_some() {
                break frame;
            }
        };
        assert!(undone["panel"].is_null(), "{undone}");
        world.end().await;
    }
}

#[tokio::test]
async fn the_rooms_own_tools_are_not_asked_about_and_others_are() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    assert_eq!(world.ask("own:world_spawn").await, "outcome:yes");
    world.page.request("own:world_upload_asset");
    let asked = status(&mut world.page, "waiting-permission").await;
    let question = asked["permission"]["id"].as_str().unwrap().to_owned();
    world.send(json!({ "type": "acp.permission_answer", "id": question, "option_id": "o2" }));
    let answer = world.answer().await;
    assert!(answer.starts_with("outcome:"), "{answer}");
    world.end().await;
}

#[tokio::test]
async fn several_conversations_work_at_once() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    assert_eq!(world.ask("say:first").await, "first");

    // One is busy; a new one beside it answers.
    world.page.request("slow");
    status(&mut world.page, "working").await;
    world.send(json!({ "type": "acp.session_open" }));
    ready(&mut world.page).await;
    let two = world
        .sessions(|s| s["front"] == "c2" && s["open"].as_array().is_some_and(|o| o.len() == 2))
        .await;
    assert_eq!(open_states(&two), ["working", "ready"]);
    assert_eq!(world.ask("say:second").await, "second");

    // The busy one is still busy; going back to it, it is stopped there.
    world.send(json!({ "type": "acp.session_open", "key": "c1" }));
    status(&mut world.page, "working").await;
    world.send(json!({ "type": "acp.cancel" }));
    ready(&mut world.page).await;
    world.end().await;
}

#[tokio::test]
async fn one_in_the_background_says_that_it_asks() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    // Asks only after a moment, so that another conversation is in front by then.
    world.page.request("tool:x");
    world.answer().await;
    ready(&mut world.page).await;
    world.page.request("permission:execute");
    status(&mut world.page, "waiting-permission").await;
    world.send(json!({ "type": "acp.session_open" }));
    ready(&mut world.page).await;
    world
        .sessions(|s| open_states(s).iter().any(|s| s == "asking"))
        .await;
    world.end().await;
}

#[tokio::test]
async fn no_more_than_four_are_open_and_a_busy_one_makes_no_room() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    for n in 1..=4 {
        world.page.request("slow");
        status(&mut world.page, "working").await;
        if n < 4 {
            world.send(json!({ "type": "acp.session_open" }));
            ready(&mut world.page).await;
        }
    }
    world.send(json!({ "type": "acp.session_open" }));
    world.caption("4 conversations are open and busy").await;
    world.end().await;
}

#[tokio::test]
async fn a_request_waits_while_the_agent_is_busy() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    world.page.request("slow");
    status(&mut world.page, "working").await;
    world.page.request("say:after that");
    let waiting = world.line(|m| m["text"] == "say:after that").await;
    assert!(waiting.get("taken_by").is_none() && waiting.get("undelivered").is_none());
    world.send(json!({ "type": "acp.cancel" }));
    let taken = world
        .line(|m| m["text"] == "say:after that" && !m["taken_by"].is_null())
        .await;
    assert_eq!(taken["id"], waiting["id"]);
    loop {
        if world.answer().await == "after that" {
            break;
        }
    }
    world.end().await;
}

#[tokio::test]
async fn an_agent_that_died_is_started_again_for_the_next_request() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    world.page.request("crash");
    let down = status(&mut world.page, "error").await;
    assert_eq!(down["error"]["code"], "exited");
    world.page.request("say:back again");
    loop {
        if world.answer().await == "back again" {
            break;
        }
    }
    world.end().await;
}

#[tokio::test]
async fn a_conversation_left_alone_gives_up_its_process_and_comes_back() {
    let rig = Rig::new();
    let command = rig.command("a", "--http");
    let mut world = rig
        .start_with(&[("a", command)], |setup| {
            setup.idle_after = Some(Duration::from_millis(200));
        })
        .await;
    let first: u32 = world.ask("pid").await.trim().parse().unwrap();
    let before = world.ask("session").await;
    assert!(before.contains("\"cwd\""), "{before}");
    world.send(json!({ "type": "acp.session_open" }));
    ready(&mut world.page).await;
    #[cfg(unix)]
    until(|| {
        // SAFETY: signal 0 only asks whether the process is there.
        unsafe { libc::kill(first as libc::pid_t, 0) != 0 }
    })
    .await;
    #[cfg(not(unix))]
    tokio::time::sleep(Duration::from_secs(1)).await;

    world.send(json!({ "type": "acp.session_open", "key": "c1" }));
    ready(&mut world.page).await;
    let second: u32 = world.ask("pid").await.trim().parse().unwrap();
    assert_ne!(first, second);
    world.end().await;
}

#[tokio::test]
async fn a_new_conversation_does_not_show_what_the_lobby_said_before() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    assert_eq!(world.ask("say:one").await, "one");

    // A line that is of no conversation is kept with the one in front when it was said.
    world.say("auto approve off");
    let line = world.line(|m| m["host"] == "auto-approve is off").await;
    assert_eq!(line["convo"], "c1");

    world.say("New conversation.");
    world.caption("A new conversation has started.").await;
    world.say("auto approve off");
    let line = world
        .line(|m| m["host"] == "auto-approve is off" && m["convo"] != "c1")
        .await;
    assert!(line["convo"].is_string(), "{line}");
    world.end().await;
}

/// The lines of the conversation `key`, as `(text, what the lobby did)`.
fn lines_of(world: &World, key: &str) -> Vec<(String, Option<String>)> {
    world
        .node
        .hub
        .chat_history()
        .into_iter()
        .filter(|m| m.convo.as_deref() == Some(key))
        .map(|m| (m.text, m.host))
        .collect()
}

#[tokio::test]
async fn a_conversation_started_by_voice_opens_blank() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    assert_eq!(world.ask("say:one").await, "one");

    // The command and the lobby's answer to it are lines of the conversation it was said in.
    world.say("New conversation.");
    world.sessions(|s| s["front"] == "c2").await;
    let has = |world: &World, key: &str, wanted: &str| {
        lines_of(world, key)
            .iter()
            .position(|(text, _)| text.starts_with(wanted))
    };
    until(|| has(&world, "c1", "A new conversation has started.").is_some()).await;
    let old = lines_of(&world, "c1");
    let command = has(&world, "c1", "New conversation.").unwrap();
    assert_eq!(
        old[command].1.as_deref(),
        Some("starting a new conversation")
    );
    assert!(command < has(&world, "c1", "A new conversation has started.").unwrap());
    assert!(lines_of(&world, "c2").is_empty());

    // Going to another one by voice is the same: said in the second, so it stays there.
    assert_eq!(world.ask("say:two").await, "two");
    world.say("list conversations");
    world.caption("Say \"conversation\" and its number").await;
    let listed = world
        .captions()
        .into_iter()
        .find(|c| c.starts_with("Conversations: "))
        .unwrap();
    let number = listed
        .split(" · ")
        .position(|row| !row.contains("open now"))
        .unwrap_or_else(|| panic!("{listed}"))
        + 1;
    let said = format!("conversation {number}");
    world.say(&said);
    world.sessions(|s| s["front"] == "c1").await;
    until(|| has(&world, "c2", "Now in: ").is_some()).await;
    assert!(has(&world, "c2", &said).is_some());
    assert!(has(&world, "c1", "Now in: ").is_none());
    assert!(has(&world, "c1", &said).is_none());
    world.end().await;
}

#[tokio::test]
async fn a_conversation_started_by_voice_while_the_agent_answers_opens_blank() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    assert_eq!(world.ask("say:one").await, "one");
    world.page.request("slow");
    status(&mut world.page, "working").await;

    world.say("New conversation.");
    world.sessions(|s| s["front"] == "c2").await;
    until(|| {
        lines_of(&world, "c1")
            .iter()
            .any(|(text, _)| text == "A new conversation has started.")
    })
    .await;
    assert!(
        lines_of(&world, "c1")
            .iter()
            .any(|(text, host)| text == "New conversation." && host.is_some())
    );
    assert!(lines_of(&world, "c2").is_empty());
    world.end().await;
}

#[tokio::test]
async fn what_is_spoken_to_the_lobby_is_done_by_the_lobby() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    assert_eq!(world.ask("say:one").await, "one");

    // Typed, it is for the agent.
    let typed = world.ask("echo\nnew conversation").await;
    assert!(typed.contains("new conversation"), "{typed}");

    world.say("Auto approve on.");
    let line = world.line(|m| !m["host"].is_null()).await;
    assert_eq!(line["host"], "auto-approve: confirm it on the panel");
    let confirm = loop {
        let agent = world.page.frame("acp.agent").await["agent"].clone();
        if !agent["confirm"].is_null() {
            break agent;
        }
    };
    let id = confirm["confirm"]["id"].clone();
    world.send(json!({ "type": "acp.auto_approve", "on": true, "id": id }));
    loop {
        if world.page.frame("acp.agent").await["agent"]["auto_approve"] == true {
            break;
        }
    }
    assert_eq!(world.ask("permission:execute").await, "outcome:yes");
    world.say("auto approve off");
    let line = world.line(|m| m["host"] == "auto-approve is off").await;
    assert_eq!(line["spoken"], true);

    world.say("New conversation.");
    world.caption("A new conversation has started.").await;
    world.say("list conversations");
    world.caption("Say \"conversation\" and its number").await;
    world.say("conversation 1");
    world.caption("Now in: ").await;
    world.say("conversation 9");
    world.caption("There is no conversation 9.").await;
    world.end().await;
}

#[tokio::test]
async fn a_conversation_put_away_is_not_listed_and_not_gone_on_with() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    assert_eq!(world.ask("say:one").await, "one");
    world.send(json!({ "type": "acp.session_browse" }));
    let listed = world
        .sessions(|s| !s["sessions"].as_array().unwrap().is_empty())
        .await;
    let id = listed["sessions"][0]["id"].as_str().unwrap().to_owned();
    world.send(json!({ "type": "acp.session_archive", "session": id }));
    let after = world
        .sessions(|s| !s["archived"].as_array().is_none_or(Vec::is_empty))
        .await;
    assert_eq!(after["archived"][0]["id"], id.as_str());
    assert!(
        after["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["id"] != id.as_str())
    );
    let kept = std::fs::read_to_string(world.workspace.join(".archived.json")).unwrap();
    assert!(kept.contains(&id), "{kept}");
    world.end().await;

    // A new start of the bridge begins a new conversation instead.
    let mut world = rig.start("--http").await;
    assert_eq!(world.ask("say:two").await, "two");
    world.send(json!({ "type": "acp.session_browse" }));
    let listed = world
        .sessions(|s| !s["sessions"].as_array().unwrap().is_empty())
        .await;
    assert_ne!(listed["current"], id.as_str());
    world.end().await;
}

#[tokio::test]
async fn the_next_start_goes_on_with_the_last_conversation_and_its_panel() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    world.ask(&format!("mcp:ui_put_widget:{WIDGET}")).await;
    world.end().await;

    let mut world = rig.start("--http").await;
    let panel = world.ask("mcp:ui_get_panel:{}").await;
    assert!(panel.contains("Timer here"), "{panel}");
    world.end().await;
}

#[tokio::test]
async fn the_next_start_opens_every_conversation_that_was_open() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    assert_eq!(world.ask("say:first").await, "first");
    world.send(json!({ "type": "acp.session_open" }));
    ready(&mut world.page).await;
    assert_eq!(world.ask("say:second").await, "second");
    let ids = |sessions: &Value| -> Vec<String> {
        let mut ids: Vec<String> = sessions["open"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|o| o["id"].as_str().map(str::to_owned))
            .collect();
        ids.sort();
        ids
    };
    let both = |s: &Value| s["open"].as_array().is_some_and(|o| o.len() == 2) && ids(s).len() == 2;
    let before = ids(&world.sessions(both).await);
    world.end().await;

    let mut world = rig.start("--http").await;
    let after = world.sessions(both).await;
    assert_eq!(ids(&after), before);
    // The one that is not in front answers when the player chooses it.
    world.send(json!({ "type": "acp.session_open", "key": "c2" }));
    ready(&mut world.page).await;
    assert_eq!(world.ask("say:third").await, "third");
    world.end().await;
}

#[tokio::test]
async fn each_provider_has_a_conversation_of_its_own() {
    let rig = Rig::new();
    let providers = [
        ("a", rig.command("a", "--http")),
        ("b", rig.command("b", "--http")),
    ];
    let mut world = rig.start_with(&providers, |_| {}).await;
    assert_eq!(world.ask("say:from a").await, "from a");
    world.send(json!({ "type": "acp.provider_select", "id": "b" }));
    let history = world.page.frame("acp.chat_history").await;
    assert_eq!(history["messages"], json!([]));
    let agent = ready(&mut world.page).await;
    assert_eq!(agent["provider_id"], "b");
    assert_eq!(world.ask("say:from b").await, "from b");
    world.send(json!({ "type": "acp.provider_select", "id": "a" }));
    let history = world.page.frame("acp.chat_history").await;
    let texts: Vec<&str> = history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["text"].as_str())
        .collect();
    assert_eq!(texts[..2], ["say:from a", "from a"]);
    ready(&mut world.page).await;
    world.end().await;
}

#[cfg(unix)]
#[tokio::test]
async fn opencode_runs_in_an_environment_of_its_own() {
    let rig = Rig::new();
    let program = rig.paths().dir.join("opencode");
    std::os::unix::fs::symlink(AGENT, &program).unwrap();
    let command = format!("\"{}\" --http", program.display());
    let mut world = rig.start_with(&[("a", command)], |_| {}).await;
    let home = world.ask("env:HOME").await;
    assert!(home.contains("opencode-isolated"), "{home}");
    assert_eq!(world.ask("env:OPENCODE_CONFIG_PROJECT_DISABLE").await, "1");
    world.end().await;
}

#[tokio::test]
async fn a_provider_can_be_tried() {
    let rig = Rig::new();
    let setup = rig.setup(0, &[("a", rig.command("a", "--models m1,m2"))]);
    let agent = hosted::test_provider(setup, "a").await.unwrap();
    assert_eq!(agent.model.unwrap().options.len(), 2);

    let setup = rig.setup(0, &[("a", rig.command("a", "--auth"))]);
    let failed = hosted::test_provider(setup, "a").await.unwrap_err();
    assert_eq!(failed.code, "auth_required");
}

/// A desktop app that takes what it is handed, and holds it until told otherwise.
#[derive(Default)]
struct FakeDesktop {
    held: Arc<AtomicBool>,
}

impl Desktop for FakeDesktop {
    fn has(&self, _: &str) -> bool {
        true
    }
    fn holds(&self, _: &str) -> bool {
        self.held.load(Ordering::SeqCst)
    }
    fn open(
        &self,
        _: &str,
        _: &Path,
    ) -> futures_util::future::BoxFuture<'static, Result<(), String>> {
        self.held.store(true, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn a_conversation_goes_to_the_desktop_app_and_comes_back() {
    let rig = Rig::new();
    let held = Arc::new(AtomicBool::new(false));
    let desktop = Arc::new(FakeDesktop { held: held.clone() });
    let command = rig.command("a", "--http");
    let mut world = rig
        .start_with(&[("a", command)], |setup| setup.desktop = Some(desktop))
        .await;
    assert_eq!(world.ask("say:before").await, "before");
    world.say("open this on the desktop");
    world.caption("is open in the Claude desktop app").await;
    let there = world.sessions(|s| open_states(s) == ["desktop"]).await;
    assert_eq!(there["front"], "c1");

    world.page.request("say:not now");
    let refused = world.line(|m| m["text"] == "say:not now").await;
    assert_eq!(refused["undelivered"], true);

    // Archived there: the app lets it go.
    held.store(false, Ordering::SeqCst);
    world.caption("is back from the desktop app").await;
    ready(&mut world.page).await;
    assert_eq!(world.ask("say:after").await, "after");
    world.end().await;
}

#[tokio::test]
async fn a_rule_set_wakes_the_conversation_it_names_and_says_that_it_is_not_the_player() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    let wake = |convo: &str| json!({ "type": "acp.wake", "wake": { "text": "echo", "rules": "oxo", "convo": convo, "peer_id": 0, "at_ms": 1 } });
    world.send(wake("c9"));
    let lost = world.line(|m| m["rules"] == "oxo").await;
    assert_eq!(lost["undelivered"], true);

    world.send(wake("c1"));
    let said = world.answer().await;
    assert!(
        said.contains("not from the player. The rule set \"oxo\""),
        "{said}"
    );
    world.end().await;
}

#[tokio::test]
async fn a_change_to_another_provider_leaves_the_conversation() {
    let rig = Rig::new();
    let mut world = rig.start("").await;
    assert_eq!(world.ask("say:one").await, "one");
    let a = ("a", rig.command("a", ""));
    let added = rig.setup(world.node.addr.port(), &[("b", rig.command("b", "")), a]);
    assert!(world.hosted.update_providers(&added.providers));
    let listed = world.page.frame("acp.providers").await;
    assert_eq!(listed["active"], "a");
    assert_eq!(listed["providers"].as_array().unwrap().len(), 2);
    assert_eq!(world.ask("say:two").await, "two");

    // The one in use is changed: only a new start can take that.
    let changed = rig.setup(world.node.addr.port(), &[("a", rig.command("a", "--http"))]);
    assert!(!world.hosted.update_providers(&changed.providers));
    world.end().await;
}

#[tokio::test]
async fn the_auto_approve_switch_is_saved_and_taken_up_again() {
    let rig = Rig::new();
    let file = rig.paths().config();
    let mut world = rig.start("").await;
    world.send(json!({ "type": "acp.auto_approve", "on": true }));
    let asked = loop {
        let frame = world.page.frame("acp.agent").await;
        if frame["agent"]["confirm"].is_object() {
            break frame["agent"]["confirm"]["id"].clone();
        }
    };
    world.send(json!({ "type": "acp.auto_approve", "on": true, "id": asked }));
    until(|| std::fs::read_to_string(&file).is_ok_and(|t| t.contains("auto_approve = true"))).await;
    world.send(json!({ "type": "acp.auto_approve", "on": false }));
    until(|| std::fs::read_to_string(&file).is_ok_and(|t| t.contains("auto_approve = false")))
        .await;
    world.end().await;

    let command = rig.command("a", "");
    let mut world = rig
        .start_with(&[("a", command)], |setup| setup.auto_approve = true)
        .await;
    world.page.request("say:x");
    let agent = loop {
        let frame = world.page.frame("acp.agent").await;
        if frame["agent"]["status"] == "idle" {
            break frame["agent"].clone();
        }
    };
    assert_eq!(agent["auto_approve"], true);
    world.end().await;
}

async fn agent_where(page: &mut FakePage, wanted: impl Fn(&Value) -> bool) -> Value {
    loop {
        let frame = page.frame("acp.agent").await;
        if wanted(&frame["agent"]) {
            return frame["agent"].clone();
        }
    }
}

#[tokio::test]
async fn stop_with_pause_holds_queued_requests_and_wakes_until_resume() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    world.page.request("slow");
    status(&mut world.page, "working").await;

    world.page.request("say:queued-one");
    let queued = world.line(|m| m["text"] == "say:queued-one").await;
    assert!(queued.get("taken_by").is_none() && queued.get("undelivered").is_none());

    world.send(json!({ "type": "acp.cancel", "pause": true }));
    agent_where(&mut world.page, |a| {
        a["paused"] == true && a["status"] == "idle"
    })
    .await;
    world
        .sessions(|s| {
            s["open"]
                .as_array()
                .is_some_and(|open| open[0]["paused"] == true)
        })
        .await;

    world.send(json!({
        "type": "acp.wake",
        "wake": { "text": "echo", "rules": "oxo", "convo": "c1", "peer_id": 0, "at_ms": 1 }
    }));
    let woken = world.line(|m| m["rules"] == "oxo").await;
    assert!(woken.get("taken_by").is_none() && woken.get("undelivered").is_none());

    world.page.request("say:queued-two");
    let queued_two = world.line(|m| m["text"] == "say:queued-two").await;
    assert!(queued_two.get("taken_by").is_none() && queued_two.get("undelivered").is_none());

    // Still held while paused.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let held: Vec<_> = world
        .node
        .hub
        .chat_history()
        .into_iter()
        .filter(|m| m.id == queued["id"] || m.id == woken["id"] || m.id == queued_two["id"])
        .collect();
    assert_eq!(held.len(), 3, "{held:?}");
    assert!(held.iter().all(|m| m.taken_by.is_none()), "{held:?}");

    world.send(json!({ "type": "acp.resume" }));
    agent_where(&mut world.page, |a| a.get("paused").is_none()).await;
    world
        .line(|m| m["id"] == queued["id"] && !m["taken_by"].is_null())
        .await;
    assert_eq!(world.answer().await, "queued-one");
    world
        .line(|m| m["id"] == woken["id"] && !m["taken_by"].is_null())
        .await;
    assert!(world.answer().await.contains("The rule set \"oxo\""));
    world
        .line(|m| m["id"] == queued_two["id"] && !m["taken_by"].is_null())
        .await;
    assert_eq!(world.answer().await, "queued-two");
    world.end().await;
}

#[tokio::test]
async fn resume_after_pause_with_empty_queue_sends_continue() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    world.page.request("slow");
    status(&mut world.page, "working").await;

    world.send(json!({ "type": "acp.cancel", "pause": true }));
    agent_where(&mut world.page, |a| {
        a["paused"] == true && a["status"] == "idle"
    })
    .await;

    world.send(json!({ "type": "acp.resume" }));
    let continued = world
        .line(|m| m["from"] == "player" && m["text"] == "Continue where you left off.")
        .await;
    assert_eq!(continued["taken_by"]["id"], "acp");
    assert_eq!(continued["convo"], "c1");
    agent_where(&mut world.page, |a| {
        a.get("paused").is_none() && a["status"] == "idle"
    })
    .await;
    world.end().await;
}

#[tokio::test]
async fn pause_and_resume_while_idle_does_not_send_continue() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;

    world.send(json!({ "type": "acp.cancel", "pause": true }));
    agent_where(&mut world.page, |a| {
        a["paused"] == true && a["status"] == "idle"
    })
    .await;

    world.send(json!({ "type": "acp.resume" }));
    agent_where(&mut world.page, |a| {
        a.get("paused").is_none() && a["status"] == "idle"
    })
    .await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let continues = world
        .node
        .hub
        .chat_history()
        .into_iter()
        .filter(|m| m.text == "Continue where you left off.")
        .count();
    assert_eq!(continues, 0);
    world.end().await;
}

#[tokio::test]
async fn resume_after_crash_restarts_and_continues_and_direct_message_unpauses() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    assert_eq!(world.ask("say:setup").await, "setup");

    world.page.request("crash");
    status(&mut world.page, "error").await;

    world.send(json!({ "type": "acp.resume" }));
    let continued = world
        .line(|m| m["from"] == "player" && m["text"] == "Continue where you left off.")
        .await;
    assert_eq!(continued["taken_by"]["id"], "acp");
    ready(&mut world.page).await;

    // A direct player message to a paused empty-queue conversation unpauses and runs at once.
    world.page.request("slow");
    status(&mut world.page, "working").await;
    world.send(json!({ "type": "acp.cancel", "pause": true }));
    agent_where(&mut world.page, |a| {
        a["paused"] == true && a["status"] == "idle"
    })
    .await;

    world.page.request("say:new-direction");
    agent_where(&mut world.page, |a| a.get("paused").is_none()).await;
    loop {
        if world.answer().await == "new-direction" {
            break;
        }
    }
    world.end().await;
}

#[tokio::test]
async fn stop_and_resume_target_background_conversation_without_changing_front() {
    let rig = Rig::new();
    let mut world = rig.start("--http").await;
    assert_eq!(world.ask("say:first").await, "first");

    world.send(json!({ "type": "acp.session_open" }));
    ready(&mut world.page).await;
    world.sessions(|s| s["front"] == "c2").await;
    world.page.request("slow");
    status(&mut world.page, "working").await;

    world.send(json!({ "type": "acp.session_open", "key": "c1" }));
    ready(&mut world.page).await;

    world.send(json!({ "type": "acp.cancel", "key": "c2", "pause": true }));
    world
        .sessions(|s| {
            s["front"] == "c1"
                && s["open"].as_array().is_some_and(|open| {
                    open.iter().any(|o| o["key"] == "c2" && o["paused"] == true)
                        && open
                            .iter()
                            .any(|o| o["key"] == "c1" && o.get("paused").is_none())
                })
        })
        .await;
    world
        .sessions(|s| {
            s["front"] == "c1"
                && s["open"].as_array().is_some_and(|open| {
                    open.iter()
                        .any(|o| o["key"] == "c2" && o["state"] == "ready" && o["paused"] == true)
                })
        })
        .await;

    world.send(json!({ "type": "acp.resume", "key": "c2" }));
    let continued = world
        .line(|m| m["convo"] == "c2" && m["text"] == "Continue where you left off.")
        .await;
    assert_eq!(continued["taken_by"]["id"], "acp");
    world
        .sessions(|s| {
            s["front"] == "c1"
                && s["open"].as_array().is_some_and(|open| {
                    open.iter()
                        .any(|o| o["key"] == "c2" && o.get("paused").is_none())
                })
        })
        .await;
    world.end().await;
}

#[tokio::test]
async fn the_owners_files_reword_what_the_lobby_says_and_add_a_way_to_say_a_command() {
    let rig = Rig::new();
    rig.write("extensions/extensions.toml", "use = [\"mine\"]");
    rig.write(
        "extensions/mine/extension.toml",
        "api = 1\nprovides = [\"strings\", \"commands\"]",
    );
    rig.write(
        "extensions/mine/strings.toml",
        "[ack]\nnew = \"on it\"\n[note]\nnew_started = \"Fresh page.\"\n",
    );
    rig.write(
        "extensions/mine/commands.toml",
        "[[command]]\naction = \"conversation.new\"\nsay = [\"clean slate\"]\n",
    );
    let mut world = rig.start("--http").await;
    assert_eq!(world.ask("say:one").await, "one");

    world.say("Clean slate!");
    let line = world.line(|m| m["host"] == "on it").await;
    assert_eq!(line["text"], "Clean slate!");
    world.caption("Fresh page.").await;
    ready(&mut world.page).await;

    // A sentence that only has the words in it is for the agent, as with a built-in command.
    world.say("say:a clean slate");
    assert_eq!(world.answer().await, "a clean slate");
    ready(&mut world.page).await;

    // Reworded while the bridge runs: a reload takes it, and the words that came with the
    // bridge still work.
    rig.write(
        "extensions/mine/strings.toml",
        "[note]\nnew_started = \"Second wording.\"\n",
    );
    world.node.hub.ext.reload();
    assert_eq!(world.ask("say:two").await, "two");
    world.say("new conversation");
    world
        .line(|m| m["host"] == "starting a new conversation")
        .await;
    world.caption("Second wording.").await;
    world.end().await;
}
