//! QuickJS sandbox integration tests: `08-orbit-script.json`, watchdog, OOM, isolation, and rate limits.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use vr_lobby_proto::{default_world_physics, WorldEntity, WorldEvent, WorldPhysics};
use vr_lobby_rules::{
    build_worker_source, quickjs_sandbox_factory, QuickJsSandbox, RuleError, RuleScalar,
    RuleSetState, RulesHost, RulesLoadArgs, RulesWorldBridge, Sandbox, SandboxEvents, WorldChange,
    RULES_WATCHDOG_MS,
};

struct TestWorld {
    entities: BTreeMap<String, WorldEntity>,
    physics: WorldPhysics,
    next_nid: u16,
    said: Vec<String>,
    driven: Vec<(String, [f32; 3], [f32; 4])>,
}

impl TestWorld {
    fn new() -> Self {
        Self {
            entities: BTreeMap::new(),
            physics: default_world_physics(),
            next_nid: 1,
            said: Vec::new(),
            driven: Vec::new(),
        }
    }
}

impl RulesWorldBridge for TestWorld {
    fn local_peer_id(&self) -> u8 {
        0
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
        json!({ "local": { "peer_id": 0 }, "remote": null })
    }

    fn peer_ready(&self) -> bool {
        false
    }

    fn spawn(&mut self, spec: &Value) -> Result<WorldEntity, RuleError> {
        let mut raw = spec.clone();
        let obj = raw.as_object_mut().unwrap();
        obj.entry("nid").or_insert_with(|| json!(self.next_nid));
        self.next_nid += 1;
        obj.entry("creator").or_insert_with(|| json!(0));
        obj.entry("owner").or_insert_with(|| json!(0));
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

    fn emit(&mut self, _event: WorldEvent, _local: bool) -> Result<(), RuleError> {
        Ok(())
    }

    fn say(&mut self, text: &str) -> Result<(), RuleError> {
        self.said.push(text.to_string());
        Ok(())
    }

    fn drive(&mut self, id: &str, pos: [f32; 3], rot: [f32; 4]) -> bool {
        self.driven.push((id.to_string(), pos, rot));
        if let Some(e) = self.entities.get_mut(id) {
            e.pos = pos;
            e.rot = rot;
            true
        } else {
            false
        }
    }
}

fn pump(host: &mut RulesHost, world: &mut TestWorld, now_ms: &mut f64, frames: usize, dt_ms: f64) {
    for _ in 0..frames {
        *now_ms += dt_ms;
        host.update(*now_ms, world);
        std::thread::sleep(Duration::from_millis(4));
    }
}

#[test]
fn runs_example_08_orbit_script() {
    let raw = include_str!("../../../../tools/lobby-bridge/examples/08-orbit-script.json");
    let doc: Value = serde_json::from_str(raw).unwrap();
    let mut world = TestWorld::new();
    let mut rules_args = None;
    for step in doc["steps"].as_array().unwrap() {
        match step["op"].as_str().unwrap() {
            "set_physics" => {
                world.set_physics(&step["args"]["physics"]).unwrap();
            }
            "spawn" => {
                world.spawn(&step["args"]["spec"]).unwrap();
            }
            "rules_load" => {
                rules_args = Some(step["args"].clone());
            }
            other => panic!("unexpected step {other}"),
        }
    }
    let args = rules_args.unwrap();
    let mut host = RulesHost::new(quickjs_sandbox_factory());
    let info = host
        .load_blocking(
            &RulesLoadArgs::from_json(&args).unwrap(),
            &mut world,
            Duration::from_secs(5),
        )
        .unwrap();
    assert_eq!(info.state, RuleSetState::Running);

    let start_x = world.get("orbit-one").unwrap().pos[0];
    let mut now_ms = 0.0;
    pump(&mut host, &mut world, &mut now_ms, 10, 40.0);
    assert!(!world.driven.is_empty(), "script should drive planets via setPose");
    let moved_pos = world.get("orbit-one").unwrap().pos;
    assert!(
        (moved_pos[0] - start_x).abs() > 0.01 || (moved_pos[2] - 0.8).abs() > 0.01,
        "planet orbit-one should have moved from {start_x}, got {moved_pos:?}"
    );

    // Grabbing a planet increments `grabs` and updates the sun's label.
    host.on_world_change(
        WorldChange::Event {
            event: WorldEvent {
                name: "grab".into(),
                id: Some("orbit-one".into()),
                other: None,
                peer_id: Some(0),
                data: None,
            },
            remote: false,
        },
        &mut world,
    );
    pump(&mut host, &mut world, &mut now_ms, 8, 20.0);
    assert_eq!(world.get("orbit-sun").unwrap().label.unwrap().text, "1 grabbed");
    assert_eq!(
        host.list()[0].vars.get("grabs"),
        Some(&RuleScalar::Number(1.0))
    );
    assert!(host.list()[0].log.is_empty(), "unexpected logs: {:?}", host.list()[0].log);
}

#[test]
fn rejects_syntax_and_runtime_errors_at_load() {
    let mut world = TestWorld::new();
    let mut host = RulesHost::new(quickjs_sandbox_factory());

    let syntax_err = host
        .load_blocking(
            &RulesLoadArgs {
                name: Some(json!("bad-syn")),
                script: Some(json!("let x = ;")),
                ..Default::default()
            },
            &mut world,
            Duration::from_secs(3),
        )
        .unwrap_err();
    assert!(syntax_err.message.contains("SyntaxError"), "got: {syntax_err}");

    let rt_err = host
        .load_blocking(
            &RulesLoadArgs {
                name: Some(json!("bad-rt")),
                script: Some(json!("null.x")),
                ..Default::default()
            },
            &mut world,
            Duration::from_secs(3),
        )
        .unwrap_err();
    assert!(rt_err.message.contains("TypeError"), "got: {rt_err}");
}

#[test]
fn kills_infinite_loop_within_watchdog() {
    let mut world = TestWorld::new();
    let mut host = RulesHost::new(quickjs_sandbox_factory());

    let before = Instant::now();
    let err = host
        .load_blocking(
            &RulesLoadArgs {
                name: Some(json!("spin")),
                script: Some(json!("try { while (true) {} } catch (e) {}")),
                ..Default::default()
            },
            &mut world,
            Duration::from_secs(5),
        )
        .unwrap_err();
    let elapsed = before.elapsed();
    assert!(
        err.message.contains("endless loop"),
        "expected watchdog message, got: {err}"
    );
    assert!(
        elapsed >= Duration::from_millis(RULES_WATCHDOG_MS - 200)
            && elapsed < Duration::from_millis(RULES_WATCHDOG_MS + 1500),
        "watchdog elapsed {elapsed:?} outside expected bounds"
    );
    assert_eq!(host.list()[0].state, RuleSetState::Error);
}

#[test]
fn catches_memory_limit_bomb() {
    let mut world = TestWorld::new();
    let mut host = RulesHost::new(quickjs_sandbox_factory());

    let err = host
        .load_blocking(
            &RulesLoadArgs {
                name: Some(json!("oom")),
                script: Some(json!(
                    "const chunks = []; for (let i = 0; i < 200; i++) chunks.push(new Uint8Array(1024 * 1024));"
                )),
                ..Default::default()
            },
            &mut world,
            Duration::from_secs(5),
        )
        .unwrap_err();
    assert!(
        err.message.to_lowercase().contains("out of memory"),
        "expected out of memory, got: {err}"
    );
}

#[test]
fn isolates_host_globals_and_supports_sandbox_apis() {
    let mut world = TestWorld::new();
    world
        .spawn(&json!({ "id": "box", "pos": [1.0, 2.0, 3.0] }))
        .unwrap();
    let mut host = RulesHost::new(quickjs_sandbox_factory());
    let info = host
        .load_blocking(
            &RulesLoadArgs {
                name: Some(json!("iso")),
                vars: Some(json!({ "ok": false })),
                script: Some(json!(r#"
                    const banned = [
                        'fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'WebTransport',
                        'EventSource', 'importScripts', 'Worker', 'SharedWorker', 'BroadcastChannel',
                        'indexedDB', 'caches', 'eval', 'print', 'os', 'std', 'load', 'scriptArgs'
                    ];
                    const present = banned.filter((name) => typeof globalThis[name] !== 'undefined');
                    if (present.length > 0) throw new Error('leaked globals: ' + present.join(','));
                    const cloned = structuredClone({ a: [1, 2], nested: { b: 3 } });
                    cloned.nested.b = 9;
                    const phys = world.physics;
                    console.log('phys=' + phys.engine + ',clone=' + cloned.nested.b);
                    try {
                        world.vars.bad = { nope: true };
                    } catch (e) {
                        world.log('var-err:' + e.name);
                    }
                    world.vars.ok = true;
                    world.on('go', () => {
                        world.log('players=' + JSON.stringify(world.players()));
                    });
                "#)),
                ..Default::default()
            },
            &mut world,
            Duration::from_secs(3),
        )
        .unwrap();
    assert_eq!(info.state, RuleSetState::Running);
    assert_eq!(info.vars.get("ok"), Some(&RuleScalar::Bool(true)));
    let joined = info.log.join("\n");
    assert!(joined.contains("phys=simple,clone=9"), "log: {joined}");
    assert!(joined.contains("var-err:TypeError"), "log: {joined}");
}

#[test]
fn message_flood_and_oversized_messages_are_killed() {
    struct CaptureEvents {
        failed: Mutex<Option<String>>,
    }
    impl SandboxEvents for CaptureEvents {
        fn message(&self, _text: String) {}
        fn failed(&self, reason: String) {
            *self.failed.lock().unwrap() = Some(reason);
        }
    }

    // 1. Oversized single message (> 512 KiB) via postMessage directly (world.log truncates to 500 chars).
    let events = Arc::new(CaptureEvents {
        failed: Mutex::new(None),
    });
    let sb = QuickJsSandbox::spawn(
        build_worker_source("postMessage('x'.repeat(600 * 1024));"),
        events.clone(),
    )
    .unwrap();
    sb.post(json!({
        "t": "init",
        "peer_id": 0,
        "vars": {},
        "entities": [],
        "physics": default_world_physics(),
        "players": null
    })
    .to_string());
    let deadline = Instant::now() + Duration::from_secs(3);
    while events.failed.lock().unwrap().is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    let reason = events.failed.lock().unwrap().clone().unwrap_or_default();
    assert!(
        reason.contains("too much too fast"),
        "expected oversized-message kill, got '{reason}'"
    );
    sb.close();

    // 2. Rapid message flood (> 500 msg/s) via postMessage.
    let events2 = Arc::new(CaptureEvents {
        failed: Mutex::new(None),
    });
    let sb2 = QuickJsSandbox::spawn(
        build_worker_source("for (let i = 0; i < 600; i++) postMessage('{}');"),
        events2.clone(),
    )
    .unwrap();
    sb2.post(json!({
        "t": "init",
        "peer_id": 0,
        "vars": {},
        "entities": [],
        "physics": default_world_physics(),
        "players": null
    })
    .to_string());
    let deadline2 = Instant::now() + Duration::from_secs(3);
    while events2.failed.lock().unwrap().is_none() && Instant::now() < deadline2 {
        std::thread::sleep(Duration::from_millis(10));
    }
    let reason2 = events2.failed.lock().unwrap().clone().unwrap_or_default();
    assert!(
        reason2.contains("too much too fast"),
        "expected flood kill, got '{reason2}'"
    );
    sb2.close();
}

#[test]
fn close_stops_script_immediately_with_no_post_close_callbacks() {
    struct GuardEvents {
        closed: AtomicBool,
        after_close: AtomicBool,
    }
    impl SandboxEvents for GuardEvents {
        fn message(&self, _text: String) {
            if self.closed.load(Ordering::Acquire) {
                self.after_close.store(true, Ordering::Release);
            }
        }
        fn failed(&self, _reason: String) {
            if self.closed.load(Ordering::Acquire) {
                self.after_close.store(true, Ordering::Release);
            }
        }
    }
    let events = Arc::new(GuardEvents {
        closed: AtomicBool::new(false),
        after_close: AtomicBool::new(false),
    });
    let sb = QuickJsSandbox::spawn_with_limits(
        build_worker_source("while (true) {}"),
        events.clone(),
        32 * 1024 * 1024,
        1024 * 1024,
        10_000,
    )
    .unwrap();
    sb.post(json!({
        "t": "init",
        "peer_id": 0,
        "vars": {},
        "entities": [],
        "physics": default_world_physics(),
        "players": null
    })
    .to_string());
    std::thread::sleep(Duration::from_millis(50));
    events.closed.store(true, Ordering::Release);
    sb.close();
    std::thread::sleep(Duration::from_millis(100));
    assert!(!events.after_close.load(Ordering::Acquire));
}

#[test]
fn stops_after_20_errors_in_a_row() {
    let mut world = TestWorld::new();
    let mut host = RulesHost::new(quickjs_sandbox_factory());
    host.load_blocking(
        &RulesLoadArgs {
            name: Some(json!("flaky")),
            script: Some(json!(
                "world.on('bad', () => { throw new Error('oops'); }); world.on('good', () => {});"
            )),
            ..Default::default()
        },
        &mut world,
        Duration::from_secs(3),
    )
    .unwrap();

    let mut now_ms = 0.0;
    for _ in 0..15 {
        host.on_world_change(
            WorldChange::Event {
                event: WorldEvent {
                    name: "bad".into(),
                    id: None,
                    other: None,
                    peer_id: None,
                    data: None,
                },
                remote: false,
            },
            &mut world,
        );
    }
    host.on_world_change(
        WorldChange::Event {
            event: WorldEvent {
                name: "good".into(),
                id: None,
                other: None,
                peer_id: None,
                data: None,
            },
            remote: false,
        },
        &mut world,
    );
    for _ in 0..15 {
        host.on_world_change(
            WorldChange::Event {
                event: WorldEvent {
                    name: "bad".into(),
                    id: None,
                    other: None,
                    peer_id: None,
                    data: None,
                },
                remote: false,
            },
            &mut world,
        );
    }
    pump(&mut host, &mut world, &mut now_ms, 8, 20.0);
    assert_eq!(host.list()[0].state, RuleSetState::Running);

    for _ in 0..5 {
        host.on_world_change(
            WorldChange::Event {
                event: WorldEvent {
                    name: "bad".into(),
                    id: None,
                    other: None,
                    peer_id: None,
                    data: None,
                },
                remote: false,
            },
            &mut world,
        );
    }
    pump(&mut host, &mut world, &mut now_ms, 8, 20.0);
    assert_eq!(host.list()[0].state, RuleSetState::Error);
    assert!(host.list()[0]
        .reason
        .as_deref()
        .unwrap()
        .contains("20 errors in a row"));
}
