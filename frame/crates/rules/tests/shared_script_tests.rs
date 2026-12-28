//! Tests for shared rule scripts (`pack_script`, `unpack_script_parts`, `RulesHost` sharing,
//! peer copy isolation, `rules-copy` lifecycle events, disconnect cleanup, and snapshots).
//!
//! Mirrors `web/src/world/rules/sharedScripts.test.ts`.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::oneshot;
use vr_lobby_proto::world::{
    default_world_physics, WorldEntity, WorldEvent, WorldMessage, WorldPhysics, WorldScalar,
    WORLD_MAX_MESSAGE_BYTES, WORLD_SCRIPT_MAX_PARTS,
};
use vr_lobby_rules::{
    pack_script, quickjs_sandbox_factory, unpack_script_parts, FriendCopyState, LoadOutcome,
    RuleError, RuleScalar, RuleSetInfo, RuleSetKind, RuleSetState, RuleVars, RulesHost,
    RulesLoadArgs, RulesSnapshot, RulesWorldBridge, WorldChange, RULES_COPY_EVENT,
    RULES_MAX_SOURCE_BYTES, RULES_MAX_VARS,
};

struct MockWorld {
    local_peer_id: u8,
    entities: BTreeMap<String, WorldEntity>,
    physics: WorldPhysics,
    next_nid: u16,
    peer_ready: bool,
    outgoing_events: Vec<WorldEvent>,
    said: Vec<String>,
    changes: usize,
}

impl MockWorld {
    fn new(local_peer_id: u8) -> Self {
        Self {
            local_peer_id,
            entities: BTreeMap::new(),
            physics: default_world_physics(),
            next_nid: if local_peer_id == 0 { 1 } else { 32_768 },
            peer_ready: false,
            outgoing_events: Vec::new(),
            said: Vec::new(),
            changes: 0,
        }
    }
}

impl RulesWorldBridge for MockWorld {
    fn local_peer_id(&self) -> u8 {
        self.local_peer_id
    }

    fn get(&self, id: &str) -> Option<WorldEntity> {
        self.entities.get(id).cloned()
    }

    fn entities(&self) -> Vec<WorldEntity> {
        self.entities.values().cloned().collect()
    }

    fn physics(&self) -> WorldPhysics {
        self.physics.clone()
    }

    fn players(&self) -> Value {
        json!({ "local": { "peer_id": self.local_peer_id }, "remote": null })
    }

    fn peer_ready(&self) -> bool {
        self.peer_ready
    }

    fn spawn(&mut self, spec: &Value) -> Result<WorldEntity, RuleError> {
        let id = spec["id"].as_str().unwrap_or("gen").to_string();
        if self.entities.contains_key(&id) {
            return Err(RuleError::exists(format!("entity {id:?} already exists")));
        }
        let mut raw = spec.clone();
        let obj = raw.as_object_mut().unwrap();
        obj.entry("nid").or_insert_with(|| json!(self.next_nid));
        self.next_nid += 1;
        obj.entry("creator")
            .or_insert_with(|| json!(self.local_peer_id));
        obj.entry("owner")
            .or_insert_with(|| json!(self.local_peer_id));
        obj.entry("pos").or_insert_with(|| json!([0.0, 0.0, 0.0]));
        obj.entry("rot").or_insert_with(|| json!([0.0, 0.0, 0.0, 1.0]));
        let entity: WorldEntity = serde_json::from_value(raw)
            .map_err(|e| RuleError::invalid(format!("entity: {e}")))?;
        self.entities.insert(entity.id.clone(), entity.clone());
        Ok(entity)
    }

    fn update(&mut self, id: &str, patch: &Value) -> Result<WorldEntity, RuleError> {
        let entity = self
            .entities
            .get_mut(id)
            .ok_or_else(|| RuleError::not_found(format!("there is no entity {id:?}")))?;
        let proto_patch: vr_lobby_proto::WorldPatch = serde_json::from_value(patch.clone())
            .map_err(|e| RuleError::invalid(format!("patch: {e}")))?;
        vr_lobby_proto::apply_world_patch(entity, &proto_patch);
        Ok(entity.clone())
    }

    fn remove(&mut self, id: &str) -> bool {
        self.entities.remove(id).is_some()
    }

    fn set_physics(&mut self, physics: &Value) -> Result<WorldPhysics, RuleError> {
        let next: WorldPhysics = serde_json::from_value(physics.clone())
            .map_err(|e| RuleError::invalid(format!("physics: {e}")))?;
        self.physics = next.clone();
        Ok(next)
    }

    fn emit(&mut self, event: WorldEvent, local: bool) -> Result<(), RuleError> {
        if local {
            self.outgoing_events.push(event);
        }
        Ok(())
    }

    fn say(&mut self, text: &str) -> Result<(), RuleError> {
        self.said.push(text.to_string());
        Ok(())
    }

    fn drive(&mut self, _id: &str, _pos: [f32; 3], _rot: [f32; 4]) -> bool {
        true
    }

    fn on_change(&mut self) {
        self.changes += 1;
    }
}

struct Peer {
    host: RulesHost,
    world: MockWorld,
    sent: Vec<WorldMessage>,
}

struct Pair {
    clock: Arc<Mutex<f64>>,
    connected: bool,
    home: Peer,
    friend: Peer,
}

impl Pair {
    fn new() -> Self {
        let clock = Arc::new(Mutex::new(1000.0));
        let home_clock = Arc::clone(&clock);
        let friend_clock = Arc::clone(&clock);
        Self {
            clock,
            connected: false,
            home: Peer {
                host: RulesHost::with_clock(quickjs_sandbox_factory(), move || {
                    *home_clock.lock().unwrap()
                }),
                world: MockWorld::new(0),
                sent: Vec::new(),
            },
            friend: Peer {
                host: RulesHost::with_clock(quickjs_sandbox_factory(), move || {
                    *friend_clock.lock().unwrap()
                }),
                world: MockWorld::new(1),
                sent: Vec::new(),
            },
        }
    }

    fn connect(&mut self) {
        self.connected = true;
        self.home.world.peer_ready = true;
        self.friend.world.peer_ready = true;
    }

    fn disconnect(&mut self) {
        self.connected = false;
        self.home.world.peer_ready = false;
        self.friend.world.peer_ready = false;
    }

    fn tick_once(&mut self) {
        let now = {
            let mut c = self.clock.lock().unwrap();
            *c += 10.0;
            *c
        };
        self.home.host.update(now, &mut self.home.world);
        self.friend.host.update(now, &mut self.friend.world);
        self.relay();
    }

    fn relay(&mut self) {
        let home_msgs = self.home.host.drain_outbound_messages();
        let friend_msgs = self.friend.host.drain_outbound_messages();
        self.home.sent.extend(home_msgs.iter().cloned());
        self.friend.sent.extend(friend_msgs.iter().cloned());

        let home_events = std::mem::take(&mut self.home.world.outgoing_events);
        let friend_events = std::mem::take(&mut self.friend.world.outgoing_events);

        if !self.connected {
            return;
        }
        for msg in &home_msgs {
            let json = serde_json::to_string(msg).unwrap();
            let decoded: WorldMessage = serde_json::from_str(&json).unwrap();
            self.friend
                .host
                .handle_message(&decoded, &mut self.friend.world);
        }
        for msg in &friend_msgs {
            let json = serde_json::to_string(msg).unwrap();
            let decoded: WorldMessage = serde_json::from_str(&json).unwrap();
            self.home
                .host
                .handle_message(&decoded, &mut self.home.world);
        }
        for ev in home_events {
            self.friend.host.on_world_change(
                WorldChange::Event {
                    event: ev,
                    remote: true,
                },
                &mut self.friend.world,
            );
        }
        for ev in friend_events {
            self.home.host.on_world_change(
                WorldChange::Event {
                    event: ev,
                    remote: true,
                },
                &mut self.home.world,
            );
        }
    }

    fn pump_until(&mut self, timeout: Duration, mut cond: impl FnMut(&mut Self) -> bool) {
        let start = Instant::now();
        while start.elapsed() < timeout {
            self.tick_once();
            if cond(self) {
                return;
            }
            thread::sleep(Duration::from_millis(2));
        }
        panic!("timed out waiting for condition");
    }

    fn pump_for(&mut self, steps: usize) {
        for _ in 0..steps {
            self.tick_once();
            thread::sleep(Duration::from_millis(2));
        }
    }

    fn load_home_shared(
        &mut self,
        name: &str,
        script: &str,
        vars: Option<Value>,
    ) -> oneshot::Receiver<Result<RuleSetInfo, RuleError>> {
        match self
            .home
            .host
            .load(
                &RulesLoadArgs {
                    name: Some(json!(name)),
                    rules: None,
                    script: Some(json!(script)),
                    vars,
                    shared: Some(json!(true)),
                },
                &mut self.home.world,
            )
            .unwrap()
        {
            LoadOutcome::Pending { rx, .. } => rx,
            LoadOutcome::Ready(_) => panic!("expected script set"),
        }
    }

    fn wait_loaded(
        &mut self,
        mut rx: oneshot::Receiver<Result<RuleSetInfo, RuleError>>,
    ) -> RuleSetInfo {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(5) {
            self.tick_once();
            match rx.try_recv() {
                Ok(res) => return res.expect("script should load cleanly"),
                Err(oneshot::error::TryRecvError::Closed) => panic!("load waiter closed"),
                Err(oneshot::error::TryRecvError::Empty) => thread::sleep(Duration::from_millis(2)),
            }
        }
        panic!("timed out waiting for script to load");
    }
}

fn find_own(peer: &Peer, name: &str) -> Option<RuleSetInfo> {
    peer.host.list().into_iter().find(|s| s.name == name)
}

fn find_copy(peer: &Peer, name: &str) -> Option<RuleSetInfo> {
    peer.host.copies().into_iter().find(|s| s.name == name)
}

fn lines(info: &RuleSetInfo) -> Vec<String> {
    info.log
        .iter()
        .map(|l| match l.split_once("] ") {
            Some((_, rest)) => rest.to_string(),
            None => l.clone(),
        })
        .collect()
}

const HELLO: &str = r#"
  world.vars.hellos = 0;
  world.log('shared ' + world.shared + ' home ' + world.home + ' peer ' + world.peerId + ' n ' + world.vars.n);
  world.on('hello', ({ data }) => { world.vars.hellos++; world.vars.from = data.from; });
  world.on('start', () => world.emit('hello', { data: { from: world.home ? 'home' : 'copy' } }));
"#;

#[test]
fn pack_and_unpack_shared_script_parts() {
    let mut short_vars = RuleVars::new();
    short_vars.insert("n".to_string(), RuleScalar::Number(1.0));
    let single = pack_script("game", 1, "world.say(\"hi\")", &short_vars).unwrap();
    assert_eq!(single.len(), 1);
    match &single[0] {
        WorldMessage::WorldScript {
            name,
            load,
            part,
            parts,
            text,
        } => {
            assert_eq!(name, "game");
            assert_eq!(*load, 1);
            assert_eq!(*part, 0);
            assert_eq!(*parts, 1);
            let (s, v) = unpack_script_parts(std::slice::from_ref(text)).unwrap();
            assert_eq!(s, json!("world.say(\"hi\")"));
            assert_eq!(v, json!({ "n": 1.0 }));
        }
        other => panic!("unexpected message: {other:?}"),
    }

    let cases: Vec<(&str, String)> = vec![
        ("plain", "const a = \"x\";\n".repeat(4096)),
        ("escapes", "\"\\".repeat(RULES_MAX_SOURCE_BYTES / 2)),
        ("control", "\u{0001}".repeat(RULES_MAX_SOURCE_BYTES)),
        ("emoji", "😀".repeat(RULES_MAX_SOURCE_BYTES / 4)),
        ("cjk", "語".repeat(RULES_MAX_SOURCE_BYTES / 3)),
    ];
    let mut big_vars = RuleVars::new();
    for i in 0..RULES_MAX_VARS {
        big_vars.insert(format!("v{i}"), RuleScalar::String("😀".repeat(200)));
    }
    for (label, script) in cases {
        let msgs = pack_script("game", u32::MAX, &script, &big_vars)
            .unwrap_or_else(|e| panic!("{label}: pack failed: {e}"));
        assert!(msgs.len() > 1, "{label}: expected multiple parts");
        assert!(msgs.len() <= WORLD_SCRIPT_MAX_PARTS, "{label}: too many parts");
        let mut texts = Vec::with_capacity(msgs.len());
        for (idx, msg) in msgs.iter().enumerate() {
            let encoded = serde_json::to_vec(msg).unwrap();
            assert!(
                encoded.len() <= WORLD_MAX_MESSAGE_BYTES,
                "{label}: part {idx} is {} bytes",
                encoded.len()
            );
            match msg {
                WorldMessage::WorldScript {
                    name,
                    load,
                    part,
                    parts,
                    text,
                } => {
                    assert_eq!(name, "game");
                    assert_eq!(*load, u32::MAX);
                    assert_eq!(*part as usize, idx);
                    assert_eq!(*parts as usize, msgs.len());
                    texts.push(text.clone());
                }
                other => panic!("unexpected message: {other:?}"),
            }
        }
        let (unpacked_script, unpacked_vars) = unpack_script_parts(&texts).unwrap();
        assert_eq!(unpacked_script, json!(script), "{label}: script mismatch");
        assert_eq!(
            unpacked_vars,
            serde_json::to_value(&big_vars).unwrap(),
            "{label}: vars mismatch"
        );
    }

    // Too large to fit in WORLD_SCRIPT_MAX_PARTS.
    let huge = "a".repeat(WORLD_SCRIPT_MAX_PARTS * WORLD_MAX_MESSAGE_BYTES);
    let err = pack_script("game", 1, &huge, &RuleVars::new()).unwrap_err();
    assert_eq!(err.code, "limit");

    // Absent vars defaults to empty object; explicit null is preserved.
    let (_, absent_vars) = unpack_script_parts(&[r#"{"script":"world.log(1)"}"#.to_string()]).unwrap();
    assert_eq!(absent_vars, json!({}));
    let (_, null_vars) =
        unpack_script_parts(&[r#"{"script":"world.log(1)","vars":null}"#.to_string()]).unwrap();
    assert_eq!(null_vars, Value::Null);

    for bad in ["", "{", "[]", "\"x\"", "null"] {
        assert!(
            unpack_script_parts(&[bad.to_string()]).is_err(),
            "expected error for {bad:?}"
        );
    }
}

#[test]
fn shared_flag_validation_and_non_shared_defaults() {
    let mut pair = Pair::new();
    pair.connect();

    let table_err = pair
        .home
        .host
        .load(
            &RulesLoadArgs {
                name: Some(json!("game")),
                rules: Some(json!([{ "when": { "event": "go" }, "do": [{ "say": "x" }] }])),
                shared: Some(json!(true)),
                ..Default::default()
            },
            &mut pair.home.world,
        )
        .err()
        .unwrap();
    assert!(table_err.message.contains("only a script can be shared"));

    for bad in [json!("yes"), Value::Null] {
        let err = pair
            .home
            .host
            .load(
                &RulesLoadArgs {
                    name: Some(json!("game")),
                    script: Some(json!("world.log(1)")),
                    shared: Some(bad),
                    ..Default::default()
                },
                &mut pair.home.world,
            )
            .err()
            .unwrap();
        assert!(err.message.contains("shared: must be true or false"));
    }
    assert!(pair.home.host.list().is_empty());

    // Non-shared script sees shared=false, home=true and sends nothing.
    let rx = match pair
        .home
        .host
        .load(
            &RulesLoadArgs {
                name: Some(json!("local")),
                script: Some(json!(HELLO)),
                vars: Some(json!({ "n": 0 })),
                ..Default::default()
            },
            &mut pair.home.world,
        )
        .unwrap()
    {
        LoadOutcome::Pending { rx, .. } => rx,
        LoadOutcome::Ready(_) => panic!("expected script"),
    };
    let loaded = pair.wait_loaded(rx);
    assert_eq!(loaded.shared, None);
    assert_eq!(loaded.friend_copy, None);
    pair.pump_for(10);
    let own = find_own(&pair.home, "local").unwrap();
    assert_eq!(lines(&own), vec!["shared false home true peer 0 n 0"]);
    assert!(pair.home.sent.is_empty());
    assert!(pair.friend.host.copies().is_empty());
}

#[test]
fn shared_script_runs_on_both_hosts_with_isolated_namespaces_and_events() {
    let mut pair = Pair::new();
    pair.connect();

    let rx = pair.load_home_shared("game", HELLO, Some(json!({ "n": 7 })));
    let loaded = pair.wait_loaded(rx);
    assert_eq!(loaded.kind, RuleSetKind::Script);
    assert_eq!(loaded.state, RuleSetState::Running);
    assert_eq!(loaded.shared, Some(true));
    assert_eq!(loaded.friend_copy, Some(FriendCopyState::None));

    pair.pump_until(Duration::from_secs(5), |p| {
        find_own(&p.home, "game").is_some_and(|s| {
            s.friend_copy == Some(FriendCopyState::Running)
                && s.vars.get("hellos") == Some(&RuleScalar::Number(2.0))
        }) && find_copy(&p.friend, "game")
            .is_some_and(|s| s.vars.get("hellos") == Some(&RuleScalar::Number(2.0)))
    });

    let own = find_own(&pair.home, "game").unwrap();
    assert_eq!(own.shared, Some(true));
    assert_eq!(own.friend_copy, Some(FriendCopyState::Running));
    assert_eq!(own.vars.get("from"), Some(&RuleScalar::String("copy".to_string())));
    assert_eq!(
        lines(&own),
        vec![
            "shared true home true peer 0 n 7",
            "the copy on the friend's page runs",
        ]
    );

    let copy = find_copy(&pair.friend, "game").unwrap();
    assert_eq!(copy.kind, RuleSetKind::Script);
    assert_eq!(copy.state, RuleSetState::Running);
    assert_eq!(copy.shared, None);
    assert_eq!(copy.friend_copy, None);
    assert_eq!(lines(&copy), vec!["shared true home false peer 1 n 7"]);

    // Friend's local set namespace is separate from copies.
    assert!(pair.friend.host.list().is_empty());
    assert_eq!(pair.friend.host.friend_sets(), &["game".to_string()]);
    assert!(pair.home.host.copies().is_empty());

    let local_rx = match pair
        .friend
        .host
        .load(
            &RulesLoadArgs {
                name: Some(json!("game")),
                script: Some(json!("world.log('mine');")),
                ..Default::default()
            },
            &mut pair.friend.world,
        )
        .unwrap()
    {
        LoadOutcome::Pending { rx, .. } => rx,
        LoadOutcome::Ready(_) => panic!("expected script"),
    };
    let _ = pair.wait_loaded(local_rx);
    pair.pump_for(10);

    assert_eq!(lines(&find_own(&pair.friend, "game").unwrap()), vec!["mine"]);
    assert_eq!(
        lines(&find_copy(&pair.friend, "game").unwrap()),
        vec!["shared true home false peer 1 n 7"]
    );
    assert!(pair.friend.host.unload("game", &mut pair.friend.world));
    assert!(!pair.friend.host.unload("game", &mut pair.friend.world));
    pair.friend.host.stop("game", &mut pair.friend.world);
    assert_eq!(
        find_copy(&pair.friend, "game").unwrap().state,
        RuleSetState::Running
    );
    assert_eq!(
        find_own(&pair.home, "game").unwrap().friend_copy,
        Some(FriendCopyState::Running)
    );
}

#[test]
fn stop_copy_disconnect_cleanup_and_home_lifecycle() {
    let mut pair = Pair::new();
    pair.connect();

    let script = format!(
        "{HELLO}\nworld.on('{RULES_COPY_EVENT}', ({{ data }}) => world.log('heard ' + data.name + ' ' + data.on));"
    );
    let rx = pair.load_home_shared("game", &script, Some(json!({ "n": 3 })));
    let _ = pair.wait_loaded(rx);

    pair.pump_until(Duration::from_secs(5), |p| {
        find_own(&p.home, "game").is_some_and(|s| {
            s.friend_copy == Some(FriendCopyState::Running)
                && lines(&s).contains(&"heard game true".to_string())
        })
    });

    // Player on friend side stops the copy.
    assert!(pair.friend.host.stop_copy("game", &mut pair.friend.world));
    assert!(!pair.friend.host.stop_copy("game", &mut pair.friend.world));
    let stopped_copy = find_copy(&pair.friend, "game").unwrap();
    assert_eq!(stopped_copy.state, RuleSetState::Stopped);
    assert_eq!(stopped_copy.reason.as_deref(), Some("stopped by player"));

    pair.pump_until(Duration::from_secs(5), |p| {
        find_own(&p.home, "game").is_some_and(|s| {
            s.friend_copy == Some(FriendCopyState::Stopped)
                && lines(&s).contains(&"heard game false".to_string())
        })
    });
    let home_lines = lines(&find_own(&pair.home, "game").unwrap());
    assert!(home_lines.contains(&"heard game true".to_string()));
    assert!(home_lines.contains(&"the copy on the friend's page stopped: stopped by player".to_string()));
    assert!(home_lines.contains(&"heard game false".to_string()));

    // Stale load number in rules-copy must be ignored.
    let stale = WorldEvent {
        name: RULES_COPY_EVENT.to_string(),
        id: None,
        other: None,
        peer_id: None,
        data: Some(BTreeMap::from([
            ("name".to_string(), WorldScalar::String("game".to_string())),
            ("load".to_string(), WorldScalar::Number(1.0)),
            ("on".to_string(), WorldScalar::Bool(true)),
        ])),
    };
    pair.home.host.on_world_change(
        WorldChange::Event {
            event: stale,
            remote: true,
        },
        &mut pair.home.world,
    );
    assert_eq!(
        find_own(&pair.home, "game").unwrap().friend_copy,
        Some(FriendCopyState::Stopped)
    );

    // Replacing home set emits WorldScriptEnd and starts a fresh copy.
    let rx2 = pair.load_home_shared("game", "world.log('second');", None);
    let _ = pair.wait_loaded(rx2);
    pair.pump_until(Duration::from_secs(5), |p| {
        find_own(&p.home, "game").is_some_and(|s| s.friend_copy == Some(FriendCopyState::Running))
    });
    assert_eq!(lines(&find_copy(&pair.friend, "game").unwrap()), vec!["second"]);
    assert_eq!(
        pair.home
            .sent
            .iter()
            .filter(|m| matches!(m, WorldMessage::WorldScriptEnd { .. }))
            .count(),
        1
    );

    // Partial incoming script on friend is cleared on disconnect; reconnect re-sends home script.
    let partial = WorldMessage::WorldScript {
        name: "partial".to_string(),
        load: 99,
        part: 0,
        parts: 2,
        text: r#"{"script":"#.to_string(),
    };
    assert!(pair
        .friend
        .host
        .handle_message(&partial, &mut pair.friend.world));
    pair.disconnect();
    pair.pump_for(3);
    assert!(pair.friend.host.copies().is_empty());
    assert_eq!(
        find_own(&pair.home, "game").unwrap().friend_copy,
        Some(FriendCopyState::None)
    );

    let sent_before_reconnect = pair.home.sent.len();
    pair.connect();
    pair.pump_until(Duration::from_secs(5), |p| {
        find_own(&p.home, "game").is_some_and(|s| s.friend_copy == Some(FriendCopyState::Running))
    });
    assert!(pair.home.sent.len() > sent_before_reconnect);

    // Unloading home sends WorldScriptEnd and removes the copy.
    assert!(pair.home.host.unload("game", &mut pair.home.world));
    pair.relay();
    assert!(pair.friend.host.copies().is_empty());
    assert_eq!(
        pair.home
            .sent
            .iter()
            .filter(|m| matches!(m, WorldMessage::WorldScriptEnd { .. }))
            .count(),
        2
    );
}

#[test]
fn handles_untrusted_messages_and_snapshot_restore() {
    let mut pair = Pair::new();
    pair.connect();

    let bad_msgs = [
        WorldMessage::WorldScript {
            name: "Bad Name".to_string(),
            load: 5,
            part: 0,
            parts: 1,
            text: r#"{"script":"world.log(1)"}"#.to_string(),
        },
        WorldMessage::WorldScript {
            name: "game".to_string(),
            load: 0,
            part: 0,
            parts: 1,
            text: r#"{"script":"world.log(1)"}"#.to_string(),
        },
        WorldMessage::WorldScript {
            name: "game".to_string(),
            load: 5,
            part: 1,
            parts: 1,
            text: r#"{"script":"world.log(1)"}"#.to_string(),
        },
        WorldMessage::WorldScript {
            name: "game".to_string(),
            load: 5,
            part: 0,
            parts: (WORLD_SCRIPT_MAX_PARTS + 1) as u8,
            text: r#"{"script":"world.log(1)"}"#.to_string(),
        },
        WorldMessage::WorldScript {
            name: "game".to_string(),
            load: 5,
            part: 0,
            parts: 1,
            text: "{".to_string(),
        },
        WorldMessage::WorldScriptEnd {
            name: "Bad".to_string(),
        },
    ];
    for msg in &bad_msgs {
        assert!(pair
            .friend
            .host
            .handle_message(msg, &mut pair.friend.world));
    }
    let unrelated = WorldMessage::WorldRemove {
        rev: 1,
        id: "ball".to_string(),
    };
    assert!(!pair
        .friend
        .host
        .handle_message(&unrelated, &mut pair.friend.world));
    pair.pump_for(5);
    assert!(pair.friend.host.copies().is_empty());

    // Snapshot / restore preserves shared flag on home and restores copies only when peer is ready.
    let rx = pair.load_home_shared(
        "game",
        "world.on('start', ({ resumed }) => world.log('resumed ' + resumed));",
        Some(json!({ "n": 3 })),
    );
    let _ = pair.wait_loaded(rx);
    pair.pump_until(Duration::from_secs(5), |p| {
        find_own(&p.home, "game").is_some_and(|s| s.friend_copy == Some(FriendCopyState::Running))
    });

    let friend_snap: RulesSnapshot =
        serde_json::from_str(&serde_json::to_string(&pair.friend.host.snapshot()).unwrap())
            .unwrap();
    assert_eq!(friend_snap.copies.len(), 1);

    let home_snap: RulesSnapshot =
        serde_json::from_str(&serde_json::to_string(&pair.home.host.snapshot()).unwrap()).unwrap();
    assert_eq!(home_snap.sets[0].shared, Some(true));

    // Restoring friend copy while disconnected drops it.
    let mut alone_world = MockWorld::new(1);
    let mut alone_host = RulesHost::new(quickjs_sandbox_factory());
    alone_host.restore(&friend_snap, &mut alone_world);
    assert!(alone_host.copies().is_empty());

    // Restoring friend copy while connected restarts it with resumed=true.
    pair.friend.host.dispose();
    pair.friend.host = RulesHost::new(quickjs_sandbox_factory());
    pair.friend
        .host
        .restore(&friend_snap, &mut pair.friend.world);
    pair.pump_until(Duration::from_secs(5), |p| {
        find_copy(&p.friend, "game")
            .is_some_and(|c| lines(&c).iter().any(|l| l == "resumed true"))
    });
}
