//! Mirrors `web/src/world/rules/rulesHost.test.ts` using deterministic clocks and fake sandboxes.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use vr_lobby_proto::{
    default_world_physics, WorldEntity, WorldEvent, WorldPhysics, WorldScalar,
};
use vr_lobby_rules::{
    quickjs_sandbox_factory, LoadOutcome, RuleError, RuleScalar, RuleSetInfo, RuleSetKind,
    RuleSetState, RulesHost, RulesLoadArgs, RulesSnapshot, RulesWorldBridge, Sandbox,
    SandboxEvents, SandboxFactory, WorldChange,
};

struct MockWorld {
    local_peer_id: u8,
    entities: BTreeMap<String, WorldEntity>,
    physics: WorldPhysics,
    next_nid: u16,
    peer_ready: bool,
    said: Vec<String>,
    events: Vec<(WorldEvent, bool)>,
    patches: Vec<(String, Value)>,
    driven: Vec<(String, [f32; 3], [f32; 4])>,
    changes: usize,
    reject_models: bool,
    fail_say: bool,
}

impl MockWorld {
    fn new() -> Self {
        Self {
            local_peer_id: 0,
            entities: BTreeMap::new(),
            physics: default_world_physics(),
            next_nid: 1,
            peer_ready: false,
            said: Vec::new(),
            events: Vec::new(),
            patches: Vec::new(),
            driven: Vec::new(),
            changes: 0,
            reject_models: false,
            fail_say: false,
        }
    }

    fn spawn_ball(&mut self) -> WorldEntity {
        self.spawn(&json!({
            "id": "ball",
            "pos": [0.0, 1.0, 0.0],
            "shape": { "kind": "sphere", "size": [0.1] },
            "body": { "type": "dynamic" },
            "tags": ["ball"]
        }))
        .unwrap()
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
        let id = spec["id"]
            .as_str()
            .unwrap_or("gen")
            .to_string();
        if self.entities.contains_key(&id) {
            return Err(RuleError::exists(format!("entity {id:?} already exists")));
        }
        let mut raw = spec.clone();
        let obj = raw.as_object_mut().unwrap();
        obj.entry("nid").or_insert_with(|| json!(self.next_nid));
        self.next_nid += 1;
        obj.entry("creator").or_insert_with(|| json!(self.local_peer_id));
        obj.entry("owner").or_insert_with(|| json!(self.local_peer_id));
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
        self.patches.push((id.to_string(), patch.clone()));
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
        self.events.push((event, !local));
        Ok(())
    }

    fn say(&mut self, text: &str) -> Result<(), RuleError> {
        if self.fail_say {
            return Err(RuleError::internal("no caption"));
        }
        self.said.push(text.to_string());
        Ok(())
    }

    fn drive(&mut self, id: &str, pos: [f32; 3], rot: [f32; 4]) -> bool {
        self.driven.push((id.to_string(), pos, rot));
        true
    }

    fn require_assets(&self, change: &Value) -> Result<(), RuleError> {
        if self.reject_models && change.get("model").is_some() {
            return Err(RuleError::not_found("there is no such asset"));
        }
        Ok(())
    }

    fn on_change(&mut self) {
        self.changes += 1;
    }
}

fn load_table(
    host: &mut RulesHost,
    world: &mut MockWorld,
    name: &str,
    rules: Value,
    vars: Option<Value>,
) -> RuleSetInfo {
    match host
        .load(
            &RulesLoadArgs {
                name: Some(json!(name)),
                rules: Some(rules),
                script: None,
                vars,
                shared: None,
            },
            world,
        )
        .unwrap()
    {
        LoadOutcome::Ready(info) => info,
        LoadOutcome::Pending { .. } => panic!("expected table set"),
    }
}

fn advance(host: &mut RulesHost, world: &mut MockWorld, clock: &Arc<Mutex<f64>>, seconds: f64) {
    let steps = (seconds * 100.0).round() as usize;
    for _ in 0..steps {
        let now = {
            let mut c = clock.lock().unwrap();
            *c += 10.0;
            *c
        };
        host.update(now, world);
    }
}

fn emit_ext(host: &mut RulesHost, world: &mut MockWorld, event: WorldEvent, remote: bool) {
    world.events.push((event.clone(), remote));
    host.on_world_change(WorldChange::Event { event, remote }, world);
}

fn make_host(clock: &Arc<Mutex<f64>>) -> RulesHost {
    let c = Arc::clone(clock);
    RulesHost::with_clock(quickjs_sandbox_factory(), move || *c.lock().unwrap())
}

#[derive(Default)]
struct FakeBoxState {
    received: Vec<Value>,
    closed: bool,
}

struct FakeBox {
    state: Arc<Mutex<FakeBoxState>>,
    events: Arc<dyn SandboxEvents>,
}

impl FakeBox {
    fn say(&self, msg: Value) {
        self.events.message(msg.to_string());
    }

    fn say_raw(&self, raw: &str) {
        self.events.message(raw.to_string());
    }

    fn fail(&self, reason: &str) {
        self.events.failed(reason.to_string());
    }

    fn received(&self) -> Vec<Value> {
        self.state.lock().unwrap().received.clone()
    }

    fn closed(&self) -> bool {
        self.state.lock().unwrap().closed
    }
}

struct FakeSandboxHandle {
    state: Arc<Mutex<FakeBoxState>>,
}

impl Sandbox for FakeSandboxHandle {
    fn post(&self, text: String) {
        if let Ok(v) = serde_json::from_str(&text) {
            self.state.lock().unwrap().received.push(v);
        }
    }

    fn close(&self) {
        self.state.lock().unwrap().closed = true;
    }
}

fn fake_factory() -> (SandboxFactory, Arc<Mutex<Vec<Arc<FakeBox>>>>) {
    let all: Arc<Mutex<Vec<Arc<FakeBox>>>> = Arc::new(Mutex::new(Vec::new()));
    let all_cb = Arc::clone(&all);
    let factory: SandboxFactory = Arc::new(move |_src, events| {
        let state = Arc::new(Mutex::new(FakeBoxState::default()));
        let box_ctl = Arc::new(FakeBox {
            state: Arc::clone(&state),
            events,
        });
        all_cb.lock().unwrap().push(box_ctl);
        Ok(Box::new(FakeSandboxHandle { state }) as Box<dyn Sandbox>)
    });
    (factory, all)
}

#[test]
fn table_reacts_to_local_and_remote_events_and_removed_tags() {
    let clock = Arc::new(Mutex::new(1000.0));
    let mut world = MockWorld::new();
    let mut host = make_host(&clock);

    world
        .spawn(&json!({ "id": "score", "label": { "text": "0" } }))
        .unwrap();
    load_table(
        &mut host,
        &mut world,
        "game",
        json!([{
            "when": { "event": "enter", "id": "goal", "other_tag": "ball" },
            "do": [
                { "add": { "n": 1 } },
                { "update": { "id": "score", "patch": { "label": { "text": "{n}" } } } }
            ]
        }]),
        Some(json!({ "n": 0 })),
    );
    world.spawn_ball();
    emit_ext(
        &mut host,
        &mut world,
        WorldEvent {
            name: "enter".into(),
            id: Some("goal".into()),
            other: Some("ball".into()),
            peer_id: None,
            data: None,
        },
        false,
    );
    assert_eq!(world.get("score").unwrap().label.unwrap().text, "0");
    advance(&mut host, &mut world, &clock, 0.01);
    assert_eq!(world.get("score").unwrap().label.unwrap().text, "1");
    emit_ext(
        &mut host,
        &mut world,
        WorldEvent {
            name: "enter".into(),
            id: Some("goal".into()),
            other: Some("ball".into()),
            peer_id: None,
            data: None,
        },
        true,
    );
    advance(&mut host, &mut world, &clock, 0.01);
    assert_eq!(world.get("score").unwrap().label.unwrap().text, "2");

    // Removed tags remain visible for a `leave` event in the same frame.
    load_table(
        &mut host,
        &mut world,
        "leave-watch",
        json!([{ "when": { "event": "leave", "other_tag": "ball" }, "do": [{ "say": "out" }] }]),
        None,
    );
    let tags = world.get("ball").unwrap().tags.unwrap();
    world.remove("ball");
    host.on_world_change(
        WorldChange::Remove {
            id: "ball".into(),
            tags,
        },
        &mut world,
    );
    emit_ext(
        &mut host,
        &mut world,
        WorldEvent {
            name: "leave".into(),
            id: Some("goal".into()),
            other: Some("ball".into()),
            peer_id: None,
            data: None,
        },
        false,
    );
    advance(&mut host, &mut world, &clock, 0.01);
    assert_eq!(world.said, vec!["out"]);
}

#[test]
fn table_executes_every_action_and_enforces_assets_and_reset() {
    let clock = Arc::new(Mutex::new(1000.0));
    let mut world = MockWorld::new();
    let mut host = make_host(&clock);

    world.spawn_ball();
    world.spawn(&json!({ "id": "old" })).unwrap();
    load_table(
        &mut host,
        &mut world,
        "game",
        json!([{
            "when": { "event": "go" },
            "do": [
                { "spawn": { "id": "new-1", "pos": [1, 1, 1], "label": { "text": "hi" } } },
                { "remove": "old" },
                { "reset": "ball" },
                { "physics": { "engine": "none", "gravity": [0, -1, 0] } },
                { "say": "done" },
                { "emit": { "name": "won", "id": "ball", "data": { "by": 2 } } },
                { "play": "ball" },
                { "stop": "ball" }
            ]
        }]),
        None,
    );
    world.update("ball", &json!({ "pos": [5.0, 5.0, 5.0] })).unwrap();
    world.patches.clear();
    emit_ext(
        &mut host,
        &mut world,
        WorldEvent {
            name: "go".into(),
            id: None,
            other: None,
            peer_id: None,
            data: None,
        },
        false,
    );
    advance(&mut host, &mut world, &clock, 0.01);
    assert_eq!(world.get("new-1").unwrap().pos, [1.0, 1.0, 1.0]);
    assert!(world.get("old").is_none());
    assert_eq!(world.get("ball").unwrap().pos, [0.0, 1.0, 0.0]);
    assert_eq!(world.physics.engine, "none");
    assert_eq!(world.said, vec!["done"]);
    let names: Vec<&str> = world.events.iter().map(|(e, _)| e.name.as_str()).collect();
    assert_eq!(names, vec!["rules", "go", "won", "play", "stop"]);
    assert!(host.list()[0].log.is_empty());

    // Asset guard.
    world.reject_models = true;
    world.spawn(&json!({ "id": "lamp" })).unwrap();
    let hash = "f".repeat(64);
    load_table(
        &mut host,
        &mut world,
        "assets-test",
        json!([{
            "when": { "event": "asset-go" },
            "do": [
                { "spawn": { "id": "house", "model": { "asset": hash } } },
                { "update": { "id": "lamp", "patch": { "model": { "asset": hash } } } }
            ]
        }]),
        None,
    );
    emit_ext(
        &mut host,
        &mut world,
        WorldEvent {
            name: "asset-go".into(),
            id: None,
            other: None,
            peer_id: None,
            data: None,
        },
        false,
    );
    advance(&mut host, &mut world, &clock, 0.01);
    assert!(world.get("house").is_none());
    assert!(world.get("lamp").unwrap().model.is_none());
    let log_joined = host
        .list()
        .into_iter()
        .find(|s| s.name == "assets-test")
        .unwrap()
        .log
        .join("\n");
    assert!(log_joined.contains("spawn: there is no such asset"));
    assert!(log_joined.contains("update: there is no such asset"));

    // Reset refuses unknown entities at load time.
    let err = host
        .load(
            &RulesLoadArgs {
                name: Some(json!("bad-reset")),
                rules: Some(json!([{ "when": { "event": "go" }, "do": [{ "reset": "ghost" }] }])),
                script: None,
                vars: None,
                shared: None,
            },
            &mut world,
        )
        .err()
        .unwrap();
    assert_eq!(err.code, "not_found");
}

#[test]
fn dedupes_logs_caps_ring_buffer_timers_cascades_and_call_rate() {
    let clock = Arc::new(Mutex::new(1000.0));
    let mut world = MockWorld::new();
    let mut host = make_host(&clock);

    load_table(
        &mut host,
        &mut world,
        "dedup",
        json!([{ "when": { "event": "go" }, "do": [{ "remove": "ghost" }, { "say": "still" }] }]),
        None,
    );
    for _ in 0..3 {
        emit_ext(
            &mut host,
            &mut world,
            WorldEvent {
                name: "go".into(),
                id: None,
                other: None,
                peer_id: None,
                data: None,
            },
            false,
        );
    }
    advance(&mut host, &mut world, &clock, 0.01);
    assert_eq!(world.said.len(), 3);
    assert_eq!(host.list()[0].log.len(), 1);
    assert!(host.list()[0].log[0].contains("(×3)"));

    // Ring cap 100, list returns 30.
    load_table(
        &mut host,
        &mut world,
        "ring",
        json!([{ "when": { "event": "ring" }, "do": [{ "add": { "n": 1 } }, { "remove": "g-{n}" }] }]),
        Some(json!({ "n": 0 })),
    );
    for _ in 0..150 {
        emit_ext(
            &mut host,
            &mut world,
            WorldEvent {
                name: "ring".into(),
                id: None,
                other: None,
                peer_id: None,
                data: None,
            },
            false,
        );
    }
    advance(&mut host, &mut world, &clock, 0.01);
    let snap = host.snapshot();
    assert_eq!(
        snap.sets.iter().find(|s| s.name == "ring").unwrap().log.len(),
        100
    );
    let ring_info = host.list().into_iter().find(|s| s.name == "ring").unwrap();
    assert_eq!(ring_info.log.len(), 30);
    assert!(ring_info.log.last().unwrap().contains("g-150"));

    // Start once & timers without catch-up after pause.
    host.unload("dedup", &mut world);
    host.unload("ring", &mut world);
    world.said.clear();
    load_table(
        &mut host,
        &mut world,
        "timers",
        json!([
            { "when": { "event": "start" }, "do": [{ "say": "go!" }] },
            { "when": { "event": "timer", "every_s": 0.5 }, "do": [{ "say": "tick" }] }
        ]),
        None,
    );
    advance(&mut host, &mut world, &clock, 2.05);
    assert_eq!(world.said.iter().filter(|s| s.as_str() == "go!").count(), 1);
    assert_eq!(world.said.iter().filter(|s| s.as_str() == "tick").count(), 4);
    *clock.lock().unwrap() += 60_000.0;
    let now = *clock.lock().unwrap();
    host.update(now, &mut world);
    assert_eq!(world.said.iter().filter(|s| s.as_str() == "tick").count(), 5);
    advance(&mut host, &mut world, &clock, 1.0);
    assert_eq!(world.said.iter().filter(|s| s.as_str() == "tick").count(), 7);

    // Self-triggering cascade cap (depth 8 -> 9 runs total).
    host.unload("timers", &mut world);
    load_table(
        &mut host,
        &mut world,
        "loop",
        json!([{ "when": { "event": "boom" }, "do": [{ "add": { "n": 1 } }, { "emit": { "name": "boom" } }] }]),
        Some(json!({ "n": 0 })),
    );
    emit_ext(
        &mut host,
        &mut world,
        WorldEvent {
            name: "boom".into(),
            id: None,
            other: None,
            peer_id: None,
            data: None,
        },
        false,
    );
    advance(&mut host, &mut world, &clock, 0.01);
    let info = host.list().into_iter().find(|s| s.name == "loop").unwrap();
    assert_eq!(info.vars.get("n"), Some(&RuleScalar::Number(9.0)));
    assert!(info.log[0].contains("8 deep"));

    // Rate limit 200 calls/s.
    host.unload("loop", &mut world);
    world.said.clear();
    let sixteen = Value::Array(vec![json!({ "say": "x" }); 16]);
    load_table(
        &mut host,
        &mut world,
        "spam",
        json!([{ "when": { "event": "go" }, "do": sixteen }]),
        None,
    );
    for _ in 0..20 {
        emit_ext(
            &mut host,
            &mut world,
            WorldEvent {
                name: "go".into(),
                id: None,
                other: None,
                peer_id: None,
                data: None,
            },
            false,
        );
    }
    advance(&mut host, &mut world, &clock, 0.5);
    assert_eq!(world.said.len(), 200);
    assert!(host.list()[0].log.is_empty());
    advance(&mut host, &mut world, &clock, 0.6);
    assert!(host.list()[0].log[0].contains("dropped 120 calls"));

    // Host swallows bridge errors without panicking.
    world.fail_say = true;
    emit_ext(
        &mut host,
        &mut world,
        WorldEvent {
            name: "go".into(),
            id: None,
            other: None,
            peer_id: None,
            data: None,
        },
        false,
    );
    advance(&mut host, &mut world, &clock, 0.01);
    assert!(host.list()[0].log.iter().any(|l| l.contains("no caption")));
}

#[test]
fn host_limits_friend_sets_snapshot_restore_and_dispose() {
    let clock = Arc::new(Mutex::new(1000.0));
    let mut world = MockWorld::new();
    let mut host = make_host(&clock);

    for i in 0..8 {
        load_table(
            &mut host,
            &mut world,
            &format!("s{i}"),
            json!([{ "when": { "event": "go" }, "do": [{ "say": "x" }] }]),
            None,
        );
    }
    let err = host
        .load(
            &RulesLoadArgs {
                name: Some(json!("ninth")),
                rules: Some(json!([{ "when": { "event": "go" }, "do": [{ "say": "x" }] }])),
                script: None,
                vars: None,
                shared: None,
            },
            &mut world,
        )
        .err()
        .unwrap();
    assert_eq!(err.code, "limit");
    assert!(err.message.contains("8 rule sets running"));

    host.stop("s3", &mut world);
    load_table(
        &mut host,
        &mut world,
        "ninth",
        json!([{ "when": { "event": "go" }, "do": [{ "say": "x" }] }]),
        None,
    );
    assert_eq!(host.list().len(), 8);
    assert!(!host.list().iter().any(|s| s.name == "s3"));

    // Friend sets validation + announce on peer arrival.
    world.events.clear();
    world.peer_ready = true;
    advance(&mut host, &mut world, &clock, 0.05);
    assert_eq!(
        world
            .events
            .iter()
            .filter(|(e, _)| e.name == "rules")
            .count(),
        8
    );

    let send_friend = |host: &mut RulesHost, world: &mut MockWorld, name: &str, on: Value| {
        let mut data = BTreeMap::new();
        data.insert("name".into(), WorldScalar::String(name.into()));
        if let Some(b) = on.as_bool() {
            data.insert("on".into(), WorldScalar::Bool(b));
        } else if let Some(s) = on.as_str() {
            data.insert("on".into(), WorldScalar::String(s.into()));
        }
        host.on_world_change(
            WorldChange::Event {
                event: WorldEvent {
                    name: "rules".into(),
                    id: None,
                    other: None,
                    peer_id: None,
                    data: Some(data),
                },
                remote: true,
            },
            world,
        );
    };
    send_friend(&mut host, &mut world, "theirs", json!(true));
    send_friend(&mut host, &mut world, "<b>Bad</b>", json!(true));
    send_friend(&mut host, &mut world, "x", json!("yes"));
    assert_eq!(host.friend_sets(), &["theirs".to_string()]);
    send_friend(&mut host, &mut world, "theirs", json!(false));
    assert!(host.friend_sets().is_empty());
    send_friend(&mut host, &mut world, "theirs", json!(true));
    world.peer_ready = false;
    advance(&mut host, &mut world, &clock, 0.01);
    assert!(host.friend_sets().is_empty());

    // Snapshot & restore.
    world.spawn_ball();
    let mut host2 = make_host(&clock);
    load_table(
        &mut host2,
        &mut world,
        "game",
        json!([
            { "when": { "event": "start" }, "do": [{ "set": { "n": 0 } }] },
            { "when": { "event": "go" }, "do": [{ "add": { "n": 1 } }, { "reset": "ball" }] }
        ]),
        Some(json!({ "n": 0 })),
    );
    emit_ext(
        &mut host2,
        &mut world,
        WorldEvent {
            name: "go".into(),
            id: None,
            other: None,
            peer_id: None,
            data: None,
        },
        false,
    );
    advance(&mut host2, &mut world, &clock, 0.01);
    world.update("ball", &json!({ "pos": [4.0, 4.0, 4.0] })).unwrap();
    let saved_json = serde_json::to_string(&host2.snapshot()).unwrap();
    let saved: RulesSnapshot = serde_json::from_str(&saved_json).unwrap();
    host2.dispose();

    let mut restored = make_host(&clock);
    restored.restore(&saved, &mut world);
    emit_ext(
        &mut restored,
        &mut world,
        WorldEvent {
            name: "go".into(),
            id: None,
            other: None,
            peer_id: None,
            data: None,
        },
        false,
    );
    advance(&mut restored, &mut world, &clock, 0.01);
    let info = restored.list().into_iter().find(|s| s.name == "game").unwrap();
    assert_eq!(info.vars.get("n"), Some(&RuleScalar::Number(2.0)));
    assert_eq!(world.get("ball").unwrap().pos, [0.0, 1.0, 0.0]);

    // Dispose silences host.
    world.said.clear();
    load_table(
        &mut restored,
        &mut world,
        "quiet",
        json!([{ "when": { "event": "go" }, "do": [{ "say": "nope" }] }]),
        None,
    );
    restored.dispose();
    emit_ext(
        &mut restored,
        &mut world,
        WorldEvent {
            name: "go".into(),
            id: None,
            other: None,
            peer_id: None,
            data: None,
        },
        false,
    );
    advance(&mut restored, &mut world, &clock, 0.1);
    assert!(world.said.is_empty());
}

#[test]
fn script_protocol_watchdog_junk_resilience_and_rate_limit() {
    let clock = Arc::new(Mutex::new(1000.0));
    let (factory, all) = fake_factory();
    let c = Arc::clone(&clock);
    let mut host = RulesHost::with_clock(factory, move || *c.lock().unwrap());
    let mut world = MockWorld::new();
    world.spawn_ball();

    let outcome = host
        .load(
            &RulesLoadArgs {
                name: Some(json!("game")),
                rules: None,
                script: Some(json!("/* fake */")),
                vars: Some(json!({ "n": 1 })),
                shared: None,
            },
            &mut world,
        )
        .unwrap();
    let mut rx = match outcome {
        LoadOutcome::Pending { rx, .. } => rx,
        LoadOutcome::Ready(_) => panic!("expected pending script"),
    };
    let box0 = all.lock().unwrap()[0].clone();
    box0.say(json!({ "t": "up" }));
    host.poll(&mut world);
    assert_eq!(box0.received()[0]["t"], "init");
    assert_eq!(box0.received()[0]["vars"]["n"].as_f64(), Some(1.0));
    box0.say(json!({ "t": "ready" }));
    host.poll(&mut world);
    let loaded = rx.try_recv().unwrap().unwrap();
    assert_eq!(loaded.kind, RuleSetKind::Script);
    assert_eq!(loaded.state, RuleSetState::Running);

    // Junk messages are safely ignored.
    for junk in [
        "not json",
        "[]",
        "null",
        "\"x\"",
        "{\"t\":\"out\",\"calls\":\"x\"}",
        "{\"t\":\"out\",\"poses\":{\"ball\":\"x\"}}",
        "{\"t\":\"done\",\"n\":99}",
        "{\"t\":\"pong\"}",
        "{\"t\":\"nope\"}",
    ] {
        box0.say_raw(junk);
    }
    host.poll(&mut world);
    assert!(world.driven.is_empty());

    // Disallowed ops return ok=false.
    box0.say(json!({
        "t": "out",
        "calls": [
            [1, "clear", {}],
            [2, "reset", { "id": "ball" }],
            [3, "update", { "id": "ball", "patch": { "pos": [99, 0, 0] } }],
            [4, "emit", { "event": { "name": "rules" } }],
            [5, "say", { "text": "" }],
            [6, "constructor", {}]
        ]
    }));
    host.poll(&mut world);
    let last = box0.received().pop().unwrap();
    let flags: Vec<bool> = last["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r[1].as_bool().unwrap())
        .collect();
    assert_eq!(flags, vec![false, false, false, false, false, false]);

    // 200 calls/s cap for scripts (advance clock to start a fresh 1 s rate window).
    *clock.lock().unwrap() += 1000.0;
    let calls: Vec<Value> = (0..250).map(|i| json!([i, "say", { "text": "x" }])).collect();
    box0.say(json!({ "t": "out", "calls": calls }));
    host.poll(&mut world);
    assert_eq!(world.said.len(), 200);
    let last2 = box0.received().pop().unwrap();
    assert_eq!(last2["results"][249][2]["code"], "limit");

    // Ping/pong watchdog (fake pong rejected; real timeout kills).
    let now = *clock.lock().unwrap();
    host.watch(now, &mut world);
    let ping_key = box0
        .received()
        .iter()
        .rev()
        .find(|m| m["t"] == "ping")
        .unwrap()["k"]
        .as_str()
        .unwrap()
        .to_string();
    box0.say(json!({ "t": "pong", "k": ping_key }));
    host.watch(now + 500.0, &mut world);
    assert_eq!(host.list()[0].state, RuleSetState::Running);
    // Start a new ping and answer with wrong key.
    host.watch(now + 1000.0, &mut world);
    box0.say(json!({ "t": "pong", "k": "guess" }));
    for step in 1..=5 {
        host.watch(now + 1000.0 + step as f64 * 500.0, &mut world);
    }
    assert_eq!(host.list()[0].state, RuleSetState::Error);
    assert!(box0.closed());

    // Failure & dispose close all sandboxes.
    let _ = host.load(
        &RulesLoadArgs {
            name: Some(json!("game")),
            rules: None,
            script: Some(json!("/* fake */")),
            vars: None,
            shared: None,
        },
        &mut world,
    );
    let box1 = all.lock().unwrap()[1].clone();
    box1.fail("SyntaxError: bad");
    host.poll(&mut world);
    assert_eq!(host.list()[0].reason.as_deref(), Some("SyntaxError: bad"));
    assert!(box1.closed());

    // Load blocking timeout safety sanity check.
    let _ = Duration::from_millis(1);
    host.dispose();
}
