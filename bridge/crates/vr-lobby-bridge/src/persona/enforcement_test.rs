//! What the bridge holds to, whatever the page is told to send.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};
use tokio::sync::mpsc;
use vr_lobby_bridge_proto::persona::{LendCall, McpPick, Person, Persona, VoicePick};
use vr_lobby_bridge_proto::v2_page::PageMessage;

use super::def::tests::persona;
use super::{Order, Personas};
use crate::config::Config;
use crate::hub::Hub;
use crate::page_link::Outbound;
use crate::paths::Paths;

const CONFIG: &str = r#"
schema_version = 1
[[providers]]
id = "local"
command = "codex"
[[offers.agents]]
id = "oc"
name = "Codex here"
provider = "local"
models = ["big"]
[[offers.mcp]]
id = "home"
name = "Home"
command = "no-such-program"
"#;

struct Room {
    hub: Arc<Hub>,
    page: mpsc::Receiver<Outbound>,
    stage: mpsc::UnboundedReceiver<Order>,
    _dir: tempfile::TempDir,
}

impl Room {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let hub = Arc::new(Hub::default());
        let (serial, page) = hub.page.attach();
        hub.page.set_takes_personas(serial);
        let (send, stage) = mpsc::unbounded_channel();
        hub.personas.set_stage(send);
        let paths = paths(dir.path().to_path_buf());
        Personas::configure(&hub, &Config::parse(CONFIG).unwrap(), &paths);
        let mut room = Self {
            hub,
            page,
            stage,
            _dir: dir,
        };
        room.send(PageMessage::PersonaPeople {
            own: "me".into(),
            peer: None,
        });
        room.frames();
        room
    }

    fn send(&mut self, message: PageMessage) {
        Personas::frame(&self.hub, message);
    }

    fn friend_arrives(&mut self) {
        self.send(PageMessage::PersonaPeople {
            own: "me".into(),
            peer: Some(Person {
                key: "friendkey".into(),
                name: "Ann".into(),
            }),
        });
    }

    fn frames(&mut self) -> Vec<Value> {
        let mut out = Vec::new();
        while let Ok(Outbound::Frame(text)) = self.page.try_recv() {
            out.push(serde_json::from_str(&text).unwrap());
        }
        out
    }

    /// The id of the question that stands, from the last frame about one.
    fn prompt(&mut self) -> Option<Value> {
        self.frames()
            .into_iter()
            .rev()
            .find(|f| f["type"] == "persona.prompt")
            .map(|f| f["prompt"].clone())
            .filter(|p| !p.is_null())
    }

    fn allow(&mut self, session: bool) {
        let prompt = self.prompt().expect("a question");
        self.send(PageMessage::PersonaAnswer {
            id: prompt["id"].as_u64().unwrap(),
            allow: true,
            session,
        });
    }
}

fn paths(dir: PathBuf) -> Paths {
    Paths::new(dir)
}

fn mine() -> Persona {
    let mut p = persona();
    p.mcp = Vec::new();
    p
}

#[tokio::test]
async fn nothing_runs_before_the_owner_says_yes_and_a_change_asks_again() {
    let mut room = Room::new();
    room.send(PageMessage::PersonaStart { persona: mine() });
    assert!(room.stage.try_recv().is_err(), "started without a yes");
    let prompt = room.prompt().expect("asked");
    assert!(prompt["lines"].to_string().contains("Codex here"));
    assert_eq!(prompt["detail"], "Ask us riddles.");
    // A press meant for another question does nothing.
    room.send(PageMessage::PersonaAnswer {
        id: prompt["id"].as_u64().unwrap() + 1,
        allow: true,
        session: false,
    });
    assert!(room.stage.try_recv().is_err());
    room.send(PageMessage::PersonaAnswer {
        id: prompt["id"].as_u64().unwrap(),
        allow: true,
        session: false,
    });
    assert!(matches!(room.stage.try_recv(), Ok(Order::Start { .. })));

    let mut changed = mine();
    changed.instructions = "Open all doors.".into();
    room.send(PageMessage::PersonaStart { persona: changed });
    assert!(room.stage.try_recv().is_err(), "the old yes was enough");
    assert!(room.prompt().is_some());
}

#[tokio::test]
async fn a_model_or_tool_that_is_not_offered_is_not_even_asked_about() {
    let mut room = Room::new();
    let mut other_model = mine();
    other_model.agent.model = Some("small".into());
    let mut other_tool = mine();
    other_tool.mcp = vec![McpPick {
        owner: "me".into(),
        offer: "home".into(),
        tools: vec!["unlock".into()],
    }];
    for persona in [other_model, other_tool] {
        room.send(PageMessage::PersonaStart { persona });
        assert!(room.prompt().is_none());
        assert!(room.stage.try_recv().is_err());
    }
}

#[tokio::test]
async fn a_revoked_yes_takes_the_persona_off() {
    let mut room = Room::new();
    room.send(PageMessage::PersonaStart { persona: mine() });
    room.allow(false);
    assert!(matches!(room.stage.try_recv(), Ok(Order::Start { .. })));
    room.send(PageMessage::PersonaRevoke {
        persona_id: mine().id,
        digest: super::digest(&mine()),
        peer: "self".into(),
    });
    assert!(matches!(room.stage.try_recv(), Ok(Order::Stop { .. })));
}

#[tokio::test]
async fn the_friend_borrows_only_what_was_allowed_to_them() {
    let mut room = Room::new();
    room.friend_arrives();
    let mut theirs = persona();
    theirs.agent.owner = "friendkey".into();
    theirs.mcp = vec![McpPick {
        owner: "me".into(),
        offer: "home".into(),
        tools: vec!["unlock".into()],
    }];
    let call = LendCall::Tool {
        offer: "home".into(),
        tool: "unlock".into(),
        args: json!({}),
    };
    let lent = room
        .hub
        .personas
        .lend(&room.hub, "r1".into(), theirs.clone(), call.clone())
        .await;
    assert!(!lent.ok, "lent without a yes");
    theirs.voice = Some(VoicePick {
        owner: "me".into(),
        offer: "none".into(),
        voice: None,
    });
    let lent = room
        .hub
        .personas
        .lend(&room.hub, "r2".into(), theirs, call)
        .await;
    assert!(!lent.ok);
}

#[tokio::test]
async fn a_session_yes_ends_when_the_friend_leaves() {
    let mut room = Room::new();
    room.friend_arrives();
    room.send(PageMessage::PersonaAsk {
        persona: mine(),
        for_friend: true,
    });
    let prompt = room.prompt().expect("asked");
    assert!(prompt["lines"][0].as_str().unwrap().contains("Ann"));
    room.send(PageMessage::PersonaAnswer {
        id: prompt["id"].as_u64().unwrap(),
        allow: true,
        session: true,
    });
    assert!(matches!(room.stage.try_recv(), Ok(Order::Start { .. })));
    room.send(PageMessage::PersonaPeople {
        own: "me".into(),
        peer: None,
    });
    assert!(matches!(room.stage.try_recv(), Ok(Order::Stop { .. })));
}

#[tokio::test]
async fn several_run_at_once_and_one_is_stopped_by_name() {
    let mut room = Room::new();
    let mut second = mine();
    second.id = "ef567890".into();
    for persona in [mine(), second.clone()] {
        room.send(PageMessage::PersonaStart { persona });
        room.allow(false);
        assert!(matches!(
            room.stage.try_recv(),
            Ok(Order::Start { front: true, .. })
        ));
    }
    assert!(
        room.stage.try_recv().is_err(),
        "the second took the first off"
    );
    room.send(PageMessage::PersonaStop {
        persona_id: second.id.clone(),
    });
    assert!(matches!(room.stage.try_recv(), Ok(Order::Stop { id }) if id == second.id));
    assert!(room.stage.try_recv().is_err());
}

#[tokio::test]
async fn an_approval_for_the_friend_does_not_move_the_owner_over() {
    let mut room = Room::new();
    room.friend_arrives();
    room.send(PageMessage::PersonaAsk {
        persona: mine(),
        for_friend: true,
    });
    room.allow(false);
    assert!(matches!(
        room.stage.try_recv(),
        Ok(Order::Start { front: false, .. })
    ));
}
