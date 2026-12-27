//! `RulesHost` and `ScriptSet` — exact Rust port of `web/src/world/rules/{rulesHost,scriptSet}.ts`.
//!
//! Decoupled from `vr-lobby-world` via the [`RulesWorldBridge`] trait so Wave 2 can plug
//! `WorldStore` + `WorldRuntime` straight in with zero circular crate dependencies.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::oneshot;
use vr_lobby_proto::{is_valid_world_id, WorldEntity, WorldEvent, WorldPhysics, WorldScalar};

use crate::table::{
    as_scalar, check_emit, check_set_name, match_event, parse_rules, parse_vars, run_rule, Rule,
    RuleEvent, RuleOp, TableContext,
};
use crate::types::{
    RuleError, RuleSetInfo, RuleSetKind, RuleSetState, RuleVars, RulesLoadArgs, RulesSnapshot,
    Sandbox, SandboxEvents, SandboxFactory, SavedRuleSet, RULES_CALLS_PER_SEC, RULES_EVENT,
    RULES_LIST_LOG_LINES, RULES_LOG_LINES, RULES_LOG_LINE_CHARS, RULES_MAX_CASCADE,
    RULES_MAX_ERRORS_IN_A_ROW, RULES_MAX_SETS, RULES_MAX_SOURCE_BYTES, RULES_TICK_HZ,
    RULES_WATCHDOG_MS, SAY_MAX_CHARS,
};

const TICK_MS: f64 = 1000.0 / RULES_TICK_HZ as f64;
const MAX_EVENTS_PER_FRAME: usize = 500;

// ScriptSet constants matching `web/src/world/rules/scriptSet.ts`.
const MAX_IN_FLIGHT: u64 = 2;
const MAX_WAITING_EVENTS: usize = 1000;
const START_TIMEOUT_MS: f64 = 15_000.0;
const MIN_LOOKS: u32 = 3;
pub const WATCH_INTERVAL_MS: u64 = 500;
const SAME_POSE_EPS: f64 = 1e-4;
const MAX_POSES: usize = 512;
const DRIVING_BATCHES: u64 = 2;

const SCRIPT_OPS: &[RuleOp] = &[
    RuleOp::Spawn,
    RuleOp::Update,
    RuleOp::Remove,
    RuleOp::Physics,
    RuleOp::Say,
    RuleOp::Emit,
    RuleOp::Play,
    RuleOp::Stop,
];

/// Abstract world interface plugged into [`RulesHost`].
///
/// Note on re-entrancy: when `RulesHost` mutates the world via `spawn`/`update`/`remove`/`set_physics`/`emit`,
/// it updates its own internal rule queues and script dirty sets automatically. Callers should only
/// feed *external* world changes (from the player, physics, or remote peer) into
/// [`RulesHost::on_world_change`].
pub trait RulesWorldBridge {
    fn local_peer_id(&self) -> u8;
    fn get(&self, id: &str) -> Option<WorldEntity>;
    fn entities(&self) -> Vec<WorldEntity>;
    fn physics(&self) -> WorldPhysics;
    fn players(&self) -> Value;
    fn peer_ready(&self) -> bool;

    fn spawn(&mut self, spec: &Value) -> Result<WorldEntity, RuleError>;
    fn update(&mut self, id: &str, patch: &Value) -> Result<WorldEntity, RuleError>;
    fn remove(&mut self, id: &str) -> bool;
    fn set_physics(&mut self, physics: &Value) -> Result<WorldPhysics, RuleError>;
    fn emit(&mut self, event: WorldEvent, local: bool) -> Result<(), RuleError>;
    fn say(&mut self, text: &str) -> Result<(), RuleError>;
    fn drive(&mut self, id: &str, pos: [f32; 3], rot: [f32; 4]) -> bool;

    /// Asset existence guard (same check used for direct agent calls). Defaults to permissive.
    fn require_assets(&self, _change: &Value) -> Result<(), RuleError> {
        Ok(())
    }

    /// Invoked whenever a rule set is added, removed, halted, or `friend_sets()` changes.
    fn on_change(&mut self) {}
}

/// External world change fed into [`RulesHost::on_world_change`].
#[derive(Clone, Debug)]
pub enum WorldChange {
    Spawn(Box<WorldEntity>),
    Update {
        entity: Box<WorldEntity>,
        moved: bool,
    },
    Remove {
        id: String,
        tags: Vec<String>,
    },
    Reset {
        remote: bool,
    },
    Physics,
    Event {
        event: WorldEvent,
        remote: bool,
    },
}

/// Result of [`RulesHost::load`]. Table sets finish immediately; script sets resolve once ready
/// or failed via `rx` as [`RulesHost::poll`] / [`RulesHost::update`] runs.
pub enum LoadOutcome {
    Ready(RuleSetInfo),
    Pending {
        name: String,
        rx: oneshot::Receiver<Result<RuleSetInfo, RuleError>>,
    },
}

enum SandboxInboxMsg {
    Message { gen: u64, text: String },
    Failed { gen: u64, reason: String },
}

struct InboxEvents {
    gen: u64,
    tx: Sender<SandboxInboxMsg>,
}

impl SandboxEvents for InboxEvents {
    fn message(&self, text: String) {
        let _ = self.tx.send(SandboxInboxMsg::Message {
            gen: self.gen,
            text,
        });
    }

    fn failed(&self, reason: String) {
        let _ = self.tx.send(SandboxInboxMsg::Failed {
            gen: self.gen,
            reason,
        });
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ScriptState {
    Starting,
    Loading,
    Ready,
    Closed,
}

struct PendingPing {
    key: String,
    at_ms: f64,
    looks: u32,
}

struct ScriptSet {
    gen: u64,
    sandbox: Box<dyn Sandbox>,
    state: ScriptState,
    dirty: BTreeSet<String>,
    cleared: bool,
    physics_dirty: bool,
    events: Vec<Value>,
    lost_events: usize,
    sent_poses: BTreeMap<String, [f64; 7]>,
    driving: BTreeMap<String, ([f64; 7], u64)>,
    moved_at: BTreeMap<String, u64>,
    wants_players: bool,
    resumed: bool,
    sent: u64,
    done: u64,
    tick_sec: f64,
    started_ms: Option<f64>,
    ping: Option<PendingPing>,
    ping_seq: u64,
}

impl ScriptSet {
    fn new(gen: u64, sandbox: Box<dyn Sandbox>, resumed: bool) -> Self {
        Self {
            gen,
            sandbox,
            state: ScriptState::Starting,
            dirty: BTreeSet::new(),
            cleared: false,
            physics_dirty: false,
            events: Vec::new(),
            lost_events: 0,
            sent_poses: BTreeMap::new(),
            driving: BTreeMap::new(),
            moved_at: BTreeMap::new(),
            wants_players: false,
            resumed,
            sent: 0,
            done: 0,
            tick_sec: 0.0,
            started_ms: None,
            ping: None,
            ping_seq: 0,
        }
    }

    fn close(&mut self) {
        if self.state == ScriptState::Closed {
            return;
        }
        self.state = ScriptState::Closed;
        self.sandbox.close();
    }

    fn post(&self, msg: &Value) {
        if self.state == ScriptState::Closed {
            return;
        }
        if let Ok(text) = serde_json::to_string(msg) {
            self.sandbox.post(text);
        }
    }

    fn note_entity(&mut self, id: &str, moved: bool) {
        self.dirty.insert(id.to_string());
        if !moved {
            return;
        }
        self.driving.remove(id);
        if self.sent > self.done {
            self.moved_at.insert(id.to_string(), self.sent);
        }
    }

    fn note_cleared(&mut self) {
        self.cleared = true;
        self.dirty.clear();
        self.sent_poses.clear();
        self.driving.clear();
        self.moved_at.clear();
    }

    fn note_physics(&mut self) {
        self.physics_dirty = true;
    }

    fn note_event(&mut self, event: &WorldEvent) {
        if self.events.len() < MAX_WAITING_EVENTS {
            if let Ok(v) = serde_json::to_value(event) {
                self.events.push(v);
            }
        } else {
            self.lost_events += 1;
        }
    }
}

type Pose = ([f32; 3], [f32; 4]);

struct RuleSet {
    name: String,
    kind: RuleSetKind,
    state: RuleSetState,
    reason: Option<String>,
    vars: RuleVars,
    first_vars: RuleVars,
    rules_raw: Option<Value>,
    source: Option<String>,
    table: Vec<Rule>,
    timers: BTreeMap<usize, f64>,
    start_due: bool,
    script: Option<ScriptSet>,
    poses: BTreeMap<String, Pose>,
    log: VecDeque<String>,
    last_line: String,
    repeats: u32,
    loaded_ms: f64,
    window_ms: f64,
    calls: u32,
    dropped: u32,
}

#[derive(Clone, Debug)]
struct QueuedEvent {
    event: WorldEvent,
    tags: Vec<String>,
    other_tags: Vec<String>,
    depth: usize,
}

/// Manages up to 8 mixed table and script rule sets.
pub struct RulesHost {
    sandbox_factory: SandboxFactory,
    clock: Box<dyn Fn() -> f64>,
    inbox_tx: Sender<SandboxInboxMsg>,
    inbox_rx: Receiver<SandboxInboxMsg>,
    sets: BTreeMap<String, RuleSet>,
    launching: BTreeMap<u64, oneshot::Sender<Result<RuleSetInfo, RuleError>>>,
    next_gen: u64,
    queue: Vec<QueuedEvent>,
    gone_tags: BTreeMap<String, Vec<String>>,
    friend: Vec<String>,
    friend_here: bool,
    announce_due: bool,
    acting_name: Option<String>,
    acting_depth: usize,
    last_frame_ms: Option<f64>,
    since_tick_ms: f64,
    tick_phase_ms: f64,
    disposed: bool,
}

impl RulesHost {
    /// Creates a `RulesHost` using the default monotonic process clock.
    pub fn new(sandbox_factory: SandboxFactory) -> Self {
        let epoch = Instant::now();
        Self::with_clock(sandbox_factory, move || epoch.elapsed().as_secs_f64() * 1000.0)
    }

    /// Creates a `RulesHost` with an injectable clock (returning milliseconds) for deterministic tests.
    pub fn with_clock(sandbox_factory: SandboxFactory, clock: impl Fn() -> f64 + 'static) -> Self {
        let (inbox_tx, inbox_rx) = mpsc::channel();
        Self {
            sandbox_factory,
            clock: Box::new(clock),
            inbox_tx,
            inbox_rx,
            sets: BTreeMap::new(),
            launching: BTreeMap::new(),
            next_gen: 1,
            queue: Vec::new(),
            gone_tags: BTreeMap::new(),
            friend: Vec::new(),
            friend_here: false,
            announce_due: false,
            acting_name: None,
            acting_depth: 0,
            last_frame_ms: None,
            since_tick_ms: 0.0,
            tick_phase_ms: 0.0,
            disposed: false,
        }
    }

    fn now(&self) -> f64 {
        (self.clock)()
    }

    fn make_set(&self, name: String, kind: RuleSetKind, vars: RuleVars) -> RuleSet {
        RuleSet {
            name,
            kind,
            state: RuleSetState::Running,
            reason: None,
            first_vars: vars.clone(),
            vars,
            rules_raw: None,
            source: None,
            table: Vec::new(),
            timers: BTreeMap::new(),
            start_due: false,
            script: None,
            poses: BTreeMap::new(),
            log: VecDeque::new(),
            last_line: String::new(),
            repeats: 0,
            loaded_ms: self.now(),
            window_ms: f64::NEG_INFINITY,
            calls: 0,
            dropped: 0,
        }
    }

    fn log_to(set: &mut RuleSet, now_ms: f64, line: &str) {
        let short = if line.chars().count() > RULES_LOG_LINE_CHARS {
            let prefix: String = line.chars().take(RULES_LOG_LINE_CHARS).collect();
            format!("{prefix}…")
        } else {
            line.to_string()
        };
        let stamp = format!("[{:.1}s] {short}", (now_ms - set.loaded_ms) / 1000.0);
        if short == set.last_line && !set.log.is_empty() {
            set.repeats += 1;
            if let Some(back) = set.log.back_mut() {
                *back = format!("{stamp} (×{})", set.repeats);
            }
            return;
        }
        set.last_line = short;
        set.repeats = 1;
        set.log.push_back(stamp);
        if set.log.len() > RULES_LOG_LINES {
            set.log.pop_front();
        }
    }

    fn log_set(&mut self, name: &str, line: &str) {
        let now_ms = self.now();
        if let Some(set) = self.sets.get_mut(name) {
            Self::log_to(set, now_ms, line);
        }
    }

    fn note_dropped_for(set: &mut RuleSet, now_ms: f64) {
        if set.dropped == 0 {
            return;
        }
        let n = set.dropped;
        set.dropped = 0;
        Self::log_to(
            set,
            now_ms,
            &format!("dropped {n} calls: a set may make {RULES_CALLS_PER_SEC} a second"),
        );
    }

    fn spend(&mut self, name: &str) -> bool {
        let now_ms = self.now();
        let Some(set) = self.sets.get_mut(name) else {
            return false;
        };
        if now_ms - set.window_ms >= 1000.0 {
            Self::note_dropped_for(set, now_ms);
            set.window_ms = now_ms;
            set.calls = 0;
        }
        if set.calls >= RULES_CALLS_PER_SEC {
            set.dropped += 1;
            return false;
        }
        set.calls += 1;
        true
    }

    fn describe(set: &RuleSet) -> RuleSetInfo {
        let start = set.log.len().saturating_sub(RULES_LIST_LOG_LINES);
        RuleSetInfo {
            name: set.name.clone(),
            kind: set.kind,
            state: set.state,
            reason: set.reason.clone(),
            vars: set.vars.clone(),
            log: set.log.iter().skip(start).cloned().collect(),
        }
    }

    fn announce(bridge: &mut dyn RulesWorldBridge, name: &str, on: bool) {
        let mut data = BTreeMap::new();
        data.insert("name".to_string(), WorldScalar::String(name.to_string()));
        data.insert("on".to_string(), WorldScalar::Bool(on));
        let event = WorldEvent {
            name: RULES_EVENT.to_string(),
            id: None,
            other: None,
            peer_id: None,
            data: Some(data),
        };
        if let Err(err) = bridge.emit(event, true) {
            log::warn!("rules: could not announce {name}={on}: {err}");
        }
    }

    fn halt(
        &mut self,
        name: &str,
        state: RuleSetState,
        reason: &str,
        bridge: &mut dyn RulesWorldBridge,
    ) {
        let (was_running, gen_opt) = {
            let Some(set) = self.sets.get_mut(name) else {
                return;
            };
            if set.state != RuleSetState::Running {
                return;
            }
            set.state = state;
            set.reason = Some(reason.to_string());
            let gen_opt = set.script.as_ref().map(|s| s.gen);
            if let Some(mut script) = set.script.take() {
                script.close();
            }
            set.timers.clear();
            (true, gen_opt)
        };
        if was_running {
            if let Some(gen) = gen_opt {
                if let Some(tx) = self.launching.remove(&gen) {
                    let _ = tx.send(Err(RuleError::invalid(format!(
                        "the script does not run: {reason}"
                    ))));
                }
            }
            Self::announce(bridge, name, false);
            bridge.on_change();
        }
    }

    fn install(&mut self, set: RuleSet, bridge: &mut dyn RulesWorldBridge) -> Result<(), RuleError> {
        let name = set.name.clone();
        if self.sets.contains_key(&name) {
            self.halt(&name, RuleSetState::Stopped, "replaced by a new version", bridge);
            self.sets.remove(&name);
        } else if self.sets.len() >= RULES_MAX_SETS {
            let dead_name = self
                .sets
                .values()
                .find(|s| s.state != RuleSetState::Running)
                .map(|s| s.name.clone());
            let Some(evict) = dead_name else {
                let running: Vec<&str> = self.sets.keys().map(String::as_str).collect();
                return Err(RuleError::limit(format!(
                    "there are {RULES_MAX_SETS} rule sets running ({}); unload one first",
                    running.join(", ")
                )));
            };
            self.sets.remove(&evict);
        }
        self.sets.insert(name, set);
        Ok(())
    }

    fn begin_table(set: &mut RuleSet, table: Vec<Rule>, resumed: bool) {
        set.timers.clear();
        for (i, rule) in table.iter().enumerate() {
            if rule.when.event == "timer" {
                if let Some(every) = rule.when.every_s {
                    set.timers.insert(i, every);
                }
            }
        }
        set.table = table;
        set.start_due = !resumed;
    }

    fn launch_script(
        &mut self,
        name: &str,
        source: &str,
        resumed: bool,
        with_waiter: bool,
        bridge: &mut dyn RulesWorldBridge,
    ) -> Option<oneshot::Receiver<Result<RuleSetInfo, RuleError>>> {
        let gen = self.next_gen;
        self.next_gen += 1;
        let rx = if with_waiter {
            let (tx, rx) = oneshot::channel();
            self.launching.insert(gen, tx);
            Some(rx)
        } else {
            None
        };
        let events: Arc<dyn SandboxEvents> = Arc::new(InboxEvents {
            gen,
            tx: self.inbox_tx.clone(),
        });
        let wrapped = crate::sandbox::build_worker_source(source);
        match (self.sandbox_factory)(wrapped, events) {
            Ok(sandbox) => {
                if let Some(set) = self.sets.get_mut(name) {
                    set.script = Some(ScriptSet::new(gen, sandbox, resumed));
                }
            }
            Err(err) => {
                let reason = format!("the sandbox could not be made: {}", err.message);
                self.halt(name, RuleSetState::Error, &reason, bridge);
            }
        }
        rx
    }

    fn remember_poses(set: &mut RuleSet, bridge: &dyn RulesWorldBridge) {
        for entity in bridge.entities() {
            set.poses.insert(entity.id, (entity.pos, entity.rot));
        }
    }

    /// Loads a table or script rule set. Validates everything before replacing an existing set.
    pub fn load(
        &mut self,
        args: &RulesLoadArgs,
        bridge: &mut dyn RulesWorldBridge,
    ) -> Result<LoadOutcome, RuleError> {
        let name_val = args.name.as_ref().unwrap_or(&Value::Null);
        let name = check_set_name(name_val)?;
        if args.rules.is_some() == args.script.is_some() {
            return Err(RuleError::invalid(
                "give either \"rules\" (a table) or \"script\" (JavaScript), not both",
            ));
        }
        let vars = parse_vars(args.vars.as_ref(), "vars")?;

        if let Some(script_val) = &args.script {
            let source = check_script(script_val)?;
            let mut set = self.make_set(name.clone(), RuleSetKind::Script, vars);
            set.source = Some(source.clone());
            self.install(set, bridge)?;
            let rx = self
                .launch_script(&name, &source, false, true, bridge)
                .expect("waiter requested");
            Self::announce(bridge, &name, true);
            bridge.on_change();
            return Ok(LoadOutcome::Pending { name, rx });
        }

        let rules_val = args.rules.as_ref().unwrap();
        let table = parse_rules(rules_val, &vars)?;
        for (i, rule) in table.iter().enumerate() {
            for (k, action) in rule.actions.iter().enumerate() {
                if let crate::table::Action::Call {
                    op: RuleOp::Reset,
                    args: reset_args,
                    templated: false,
                } = action
                {
                    if let Some(id) = reset_args.as_str() {
                        if bridge.get(id).is_none() && !spawns_it(&table, id) {
                            return Err(RuleError::not_found(format!(
                                "rules[{i}].do[{k}].reset: there is no entity {id:?}; spawn it before you load the rules, so that they know its place"
                            )));
                        }
                    }
                }
            }
        }

        let mut set = self.make_set(name.clone(), RuleSetKind::Table, vars);
        set.rules_raw = Some(rules_val.clone());
        Self::remember_poses(&mut set, bridge);
        Self::begin_table(&mut set, table, false);
        self.install(set, bridge)?;
        Self::announce(bridge, &name, true);
        bridge.on_change();
        let info = self.sets.get(&name).map(Self::describe).unwrap();
        Ok(LoadOutcome::Ready(info))
    }

    /// Convenience wrapper that loads a rule set and blocks (pumping [`Self::poll`]) until a
    /// script finishes starting or fails (or `timeout` expires).
    pub fn load_blocking(
        &mut self,
        args: &RulesLoadArgs,
        bridge: &mut dyn RulesWorldBridge,
        timeout: Duration,
    ) -> Result<RuleSetInfo, RuleError> {
        match self.load(args, bridge)? {
            LoadOutcome::Ready(info) => Ok(info),
            LoadOutcome::Pending { name, mut rx } => {
                let start = Instant::now();
                loop {
                    self.poll(bridge);
                    match rx.try_recv() {
                        Ok(res) => return res,
                        Err(oneshot::error::TryRecvError::Closed) => {
                            let reason = self
                                .sets
                                .get(&name)
                                .and_then(|s| s.reason.clone())
                                .unwrap_or_else(|| "the script closed before starting".to_string());
                            return Err(RuleError::invalid(format!(
                                "the script does not run: {reason}"
                            )));
                        }
                        Err(oneshot::error::TryRecvError::Empty) => {
                            if start.elapsed() >= timeout {
                                self.halt(
                                    &name,
                                    RuleSetState::Error,
                                    &format!(
                                        "it did not answer for {} s, as if in an endless loop, and was stopped",
                                        RULES_WATCHDOG_MS / 1000
                                    ),
                                    bridge,
                                );
                                self.poll(bridge);
                                return rx.try_recv().unwrap_or_else(|_| {
                                    Err(RuleError::invalid("the script timed out while starting"))
                                });
                            }
                            std::thread::sleep(Duration::from_millis(2));
                        }
                    }
                }
            }
        }
    }

    /// Removes a rule set (halting it first if still running). Returns `false` if absent.
    pub fn unload(&mut self, name: &str, bridge: &mut dyn RulesWorldBridge) -> bool {
        if !self.sets.contains_key(name) {
            return false;
        }
        self.halt(name, RuleSetState::Stopped, "unloaded", bridge);
        self.sets.remove(name);
        bridge.on_change();
        true
    }

    /// Stops a running rule set on player request, keeping it listed so the agent sees why.
    pub fn stop(&mut self, name: &str, bridge: &mut dyn RulesWorldBridge) {
        let running = self
            .sets
            .get(name)
            .is_some_and(|s| s.state == RuleSetState::Running);
        if !running {
            return;
        }
        self.log_set(name, "stopped by the player");
        self.halt(name, RuleSetState::Stopped, "stopped by the player", bridge);
    }

    pub fn list(&self) -> Vec<RuleSetInfo> {
        self.sets.values().map(Self::describe).collect()
    }

    pub fn friend_sets(&self) -> &[String] {
        &self.friend
    }

    pub fn is_empty(&self) -> bool {
        self.sets.is_empty()
    }

    /// Feeds an external world change into the host's queues and script dirty sets.
    pub fn on_world_change(&mut self, change: WorldChange, bridge: &mut dyn RulesWorldBridge) {
        match change {
            WorldChange::Event { event, remote } => {
                if event.name == RULES_EVENT {
                    if remote {
                        self.note_friend(&event, bridge);
                    }
                    return;
                }
                if self.sets.is_empty() {
                    return;
                }
                let tags = self.tags_of(event.id.as_deref(), bridge);
                let other_tags = self.tags_of(event.other.as_deref(), bridge);
                self.enqueue(event, tags, other_tags);
            }
            WorldChange::Reset { remote } => {
                if remote {
                    self.announce_due = true;
                }
                if self.sets.is_empty() {
                    return;
                }
                for set in self.sets.values_mut() {
                    if let Some(script) = set.script.as_mut() {
                        script.note_cleared();
                    }
                }
            }
            WorldChange::Spawn(entity) => {
                if self.sets.is_empty() {
                    return;
                }
                self.gone_tags.remove(&entity.id);
                for set in self.sets.values_mut() {
                    if let Some(script) = set.script.as_mut() {
                        script.note_entity(&entity.id, true);
                    }
                }
            }
            WorldChange::Update { entity, moved } => {
                if self.sets.is_empty() {
                    return;
                }
                self.gone_tags.remove(&entity.id);
                for set in self.sets.values_mut() {
                    if let Some(script) = set.script.as_mut() {
                        script.note_entity(&entity.id, moved);
                    }
                }
            }
            WorldChange::Remove { id, tags } => {
                if self.sets.is_empty() {
                    return;
                }
                if !tags.is_empty() {
                    self.gone_tags.insert(id.clone(), tags);
                }
                for set in self.sets.values_mut() {
                    if let Some(script) = set.script.as_mut() {
                        script.note_entity(&id, true);
                    }
                }
            }
            WorldChange::Physics => {
                if self.sets.is_empty() {
                    return;
                }
                for set in self.sets.values_mut() {
                    if let Some(script) = set.script.as_mut() {
                        script.note_physics();
                    }
                }
            }
        }
    }

    fn tags_of(&self, id: Option<&str>, bridge: &dyn RulesWorldBridge) -> Vec<String> {
        let Some(id) = id else {
            return Vec::new();
        };
        if let Some(entity) = bridge.get(id) {
            return entity.tags.unwrap_or_default();
        }
        self.gone_tags.get(id).cloned().unwrap_or_default()
    }

    fn enqueue(&mut self, event: WorldEvent, tags: Vec<String>, other_tags: Vec<String>) {
        let next_depth = if self.acting_name.is_some() {
            self.acting_depth + 1
        } else {
            0
        };
        if next_depth > RULES_MAX_CASCADE {
            if let Some(name) = self.acting_name.clone() {
                self.log_set(
                    &name,
                    &format!(
                        "\"{}\" was not passed on: rules triggered each other more than {RULES_MAX_CASCADE} deep in one frame",
                        event.name
                    ),
                );
            }
            return;
        }
        if self.queue.len() >= 2 * MAX_EVENTS_PER_FRAME {
            return;
        }
        self.queue.push(QueuedEvent {
            event,
            tags,
            other_tags,
            depth: next_depth,
        });
    }

    fn note_friend(&mut self, event: &WorldEvent, bridge: &mut dyn RulesWorldBridge) {
        let Some(data) = event.data.as_ref() else {
            return;
        };
        let (Some(WorldScalar::String(name)), Some(WorldScalar::Bool(on))) =
            (data.get("name"), data.get("on"))
        else {
            return;
        };
        if !is_valid_world_id(name) {
            return;
        }
        let has = self.friend.iter().any(|n| n == name);
        if has == *on {
            return;
        }
        if *on {
            if self.friend.len() >= RULES_MAX_SETS {
                return;
            }
            self.friend.push(name.clone());
        } else {
            self.friend.retain(|n| n != name);
        }
        bridge.on_change();
    }

    fn follow_friend(&mut self, bridge: &mut dyn RulesWorldBridge) {
        let here = bridge.peer_ready();
        if here != self.friend_here {
            self.friend_here = here;
            if here {
                self.announce_due = true;
            } else if !self.friend.is_empty() {
                self.friend.clear();
                bridge.on_change();
            }
        }
        if !self.announce_due || !here {
            return;
        }
        self.announce_due = false;
        let names: Vec<String> = self
            .sets
            .values()
            .filter(|s| s.state == RuleSetState::Running)
            .map(|s| s.name.clone())
            .collect();
        for name in names {
            Self::announce(bridge, &name, true);
        }
    }

    /// Drains all pending asynchronous messages from script sandboxes.
    pub fn poll(&mut self, bridge: &mut dyn RulesWorldBridge) {
        if self.disposed {
            return;
        }
        while let Ok(msg) = self.inbox_rx.try_recv() {
            match msg {
                SandboxInboxMsg::Message { gen, text } => {
                    let owner = self
                        .sets
                        .values()
                        .find(|s| s.script.as_ref().is_some_and(|sc| sc.gen == gen))
                        .map(|s| s.name.clone());
                    if let Some(name) = owner {
                        self.receive_script_message(&name, &text, bridge);
                    }
                }
                SandboxInboxMsg::Failed { gen, reason } => {
                    let owner = self
                        .sets
                        .values()
                        .find(|s| s.script.as_ref().is_some_and(|sc| sc.gen == gen))
                        .map(|s| s.name.clone());
                    if let Some(name) = owner {
                        self.log_set(&name, &format!("stopped: {reason}"));
                        self.halt(&name, RuleSetState::Error, &reason, bridge);
                    }
                }
            }
        }
    }

    fn receive_script_message(
        &mut self,
        name: &str,
        text: &str,
        bridge: &mut dyn RulesWorldBridge,
    ) {
        let Ok(val) = serde_json::from_str::<Value>(text) else {
            return;
        };
        let Some(obj) = val.as_object() else {
            return;
        };
        let Some(kind) = obj.get("t").and_then(|v| v.as_str()) else {
            return;
        };
        match kind {
            "up" => {
                let should_init = self
                    .sets
                    .get(name)
                    .and_then(|s| s.script.as_ref())
                    .is_some_and(|sc| sc.state == ScriptState::Starting);
                if should_init {
                    let vars_val = self
                        .sets
                        .get(name)
                        .map(|s| serde_json::to_value(&s.vars).unwrap_or_else(|_| json!({})))
                        .unwrap_or_else(|| json!({}));
                    let init_msg = json!({
                        "t": "init",
                        "peer_id": bridge.local_peer_id(),
                        "vars": vars_val,
                        "entities": bridge.entities(),
                        "physics": bridge.physics(),
                        "players": bridge.players(),
                    });
                    if let Some(script) = self.sets.get_mut(name).and_then(|s| s.script.as_mut()) {
                        script.state = ScriptState::Loading;
                        script.dirty.clear();
                        script.cleared = false;
                        script.physics_dirty = false;
                        script.post(&init_msg);
                    }
                }
            }
            "ready" => {
                let (gen_opt, info_opt) = if let Some(set) = self.sets.get_mut(name) {
                    if let Some(script) = set.script.as_mut() {
                        if script.state == ScriptState::Loading {
                            script.state = ScriptState::Ready;
                            script
                                .events
                                .insert(0, json!({ "name": "start", "resumed": script.resumed }));
                            (Some(script.gen), Some(Self::describe(set)))
                        } else {
                            (None, None)
                        }
                    } else {
                        (None, None)
                    }
                } else {
                    (None, None)
                };
                if let (Some(gen), Some(info)) = (gen_opt, info_opt) {
                    if let Some(tx) = self.launching.remove(&gen) {
                        let _ = tx.send(Ok(info));
                    }
                }
            }
            "failed" => {
                let msg = obj
                    .get("message")
                    .map(|v| match v.as_str() {
                        Some(s) => s.to_string(),
                        None => v.to_string(),
                    })
                    .unwrap_or_else(|| "script failed".to_string());
                let short: String = msg.chars().take(RULES_LOG_LINE_CHARS).collect();
                self.log_set(name, &format!("stopped: {short}"));
                self.halt(name, RuleSetState::Error, &short, bridge);
            }
            "pong" => {
                let key = obj.get("k").and_then(|v| v.as_str());
                if let Some(script) = self.sets.get_mut(name).and_then(|s| s.script.as_mut()) {
                    if let Some(ping) = &script.ping {
                        if key == Some(ping.key.as_str()) {
                            script.ping = None;
                        }
                    }
                }
            }
            "done" => {
                if let Some(n) = obj.get("n").and_then(|v| v.as_u64()) {
                    if let Some(script) = self.sets.get_mut(name).and_then(|s| s.script.as_mut()) {
                        if n > script.done && n <= script.sent {
                            script.done = n;
                        }
                    }
                }
            }
            "error" => {
                let message = obj
                    .get("message")
                    .map(|v| match v.as_str() {
                        Some(s) => s.to_string(),
                        None => v.to_string(),
                    })
                    .unwrap_or_else(|| "undefined".to_string());
                self.log_set(name, &format!("error: {message}"));
                if let Some(streak) = obj.get("streak").and_then(|v| v.as_f64()) {
                    if streak >= RULES_MAX_ERRORS_IN_A_ROW as f64 {
                        let clipped: String = message.chars().take(300).collect();
                        let reason = format!(
                            "{RULES_MAX_ERRORS_IN_A_ROW} errors in a row; the last: {clipped}"
                        );
                        self.log_set(name, &format!("stopped: {reason}"));
                        self.halt(name, RuleSetState::Error, &reason, bridge);
                    }
                }
            }
            "out" => {
                self.carry_out_script(name, obj, bridge);
            }
            _ => {}
        }
    }

    fn carry_out_script(
        &mut self,
        name: &str,
        msg: &serde_json::Map<String, Value>,
        bridge: &mut dyn RulesWorldBridge,
    ) {
        if let Some(lines) = msg.get("log").and_then(|v| v.as_array()) {
            for line in lines.iter().take(100) {
                let text = match line.as_str() {
                    Some(s) => s.to_string(),
                    None => line.to_string(),
                };
                self.log_set(name, &text);
            }
        }
        if msg.get("players").and_then(|v| v.as_bool()) == Some(true) {
            if let Some(script) = self.sets.get_mut(name).and_then(|s| s.script.as_mut()) {
                script.wants_players = true;
            }
        }
        if let Some(vars_val) = msg.get("vars") {
            match parse_vars(Some(vars_val), "vars") {
                Ok(parsed) => {
                    let mut checked = RuleVars::new();
                    let mut err_opt = None;
                    for (k, v) in parsed {
                        match serde_json::to_value(&v).ok().and_then(|jv| as_scalar(&jv, &k).ok()) {
                            Some(s) => {
                                checked.insert(k, s);
                            }
                            None => {
                                err_opt = Some(format!("vars.{k}: invalid scalar"));
                                break;
                            }
                        }
                    }
                    if let Some(err) = err_opt {
                        self.log_set(name, &format!("error: {err}"));
                    } else if let Some(set) = self.sets.get_mut(name) {
                        set.vars = checked;
                    }
                }
                Err(err) => {
                    self.log_set(name, &format!("error: {}", err.message));
                }
            }
        }
        if let Some(poses_obj) = msg.get("poses").and_then(|v| v.as_object()) {
            for (id, raw_pose) in poses_obj.iter().take(MAX_POSES) {
                let Some(arr) = raw_pose.as_array() else {
                    continue;
                };
                if arr.len() != 7 {
                    continue;
                }
                let mut vals = [0.0f64; 7];
                if !arr.iter().enumerate().all(|(i, v)| {
                    if let Some(n) = v.as_f64().filter(|n| n.is_finite()) {
                        vals[i] = n;
                        true
                    } else {
                        false
                    }
                }) {
                    continue;
                }
                let skip = self
                    .sets
                    .get(name)
                    .and_then(|s| s.script.as_ref())
                    .is_some_and(|sc| {
                        sc.done < sc.moved_at.get(id).copied().unwrap_or(0)
                    });
                if skip {
                    continue;
                }
                let pos = [vals[0] as f32, vals[1] as f32, vals[2] as f32];
                let rot = [
                    vals[3] as f32,
                    vals[4] as f32,
                    vals[5] as f32,
                    vals[6] as f32,
                ];
                let ok = bridge.drive(id, pos, rot);
                if let Some(script) = self.sets.get_mut(name).and_then(|s| s.script.as_mut()) {
                    if ok {
                        let next_batch = script.done + 1;
                        script.driving.insert(id.clone(), (vals, next_batch));
                    } else {
                        script.driving.remove(id);
                        script.sent_poses.remove(id);
                    }
                }
            }
        }

        let Some(calls) = msg.get("calls").and_then(|v| v.as_array()) else {
            return;
        };
        if calls.is_empty() {
            return;
        }

        let mut results = Vec::with_capacity(calls.len());
        for entry in calls {
            let Some(arr) = entry.as_array() else {
                continue;
            };
            if arr.len() < 3 {
                continue;
            }
            let Some(call_id) = arr[0].as_f64() else {
                continue;
            };
            let op_name = arr[1].as_str().unwrap_or("");
            let args_obj = arr[2].as_object();
            let outcome = match (RuleOp::parse_script_op(op_name), args_obj) {
                (Some(op), Some(args)) => {
                    if !self.spend(name) {
                        Err(RuleError::limit(format!(
                            "more than {RULES_CALLS_PER_SEC} calls in a second; this one was dropped"
                        )))
                    } else {
                        self.perform(name, op, args, bridge)
                    }
                }
                _ => Err(RuleError::invalid(format!("unknown call {op_name}"))),
            };
            match outcome {
                Ok(val) => results.push(json!([call_id, true, val])),
                Err(err) => results.push(json!([
                    call_id,
                    false,
                    { "code": err.code, "message": err.message }
                ])),
            }
            let still_running = self
                .sets
                .get(name)
                .is_some_and(|s| s.state == RuleSetState::Running && s.script.is_some());
            if !still_running {
                return;
            }
        }
        if let Some(script) = self.sets.get(name).and_then(|s| s.script.as_ref()) {
            script.post(&json!({ "t": "results", "results": results }));
        }
    }

    fn perform(
        &mut self,
        name: &str,
        op: RuleOp,
        args: &serde_json::Map<String, Value>,
        bridge: &mut dyn RulesWorldBridge,
    ) -> Result<Value, RuleError> {
        let is_table = self
            .sets
            .get(name)
            .is_some_and(|s| s.kind == RuleSetKind::Table);
        match op {
            RuleOp::Spawn => {
                let spec = args.get("spec").unwrap_or(&Value::Null);
                let validated = crate::table::validate_entity_spec(spec)?;
                bridge.require_assets(&validated)?;
                let entity = bridge.spawn(&validated)?;
                if is_table {
                    if let Some(set) = self.sets.get_mut(name) {
                        set.poses.insert(entity.id.clone(), (entity.pos, entity.rot));
                    }
                }
                self.gone_tags.remove(&entity.id);
                for set in self.sets.values_mut() {
                    if let Some(script) = set.script.as_mut() {
                        script.note_entity(&entity.id, true);
                    }
                }
                Ok(serde_json::to_value(entity).unwrap_or(Value::Null))
            }
            RuleOp::Update => {
                let id = args
                    .get("id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| RuleError::invalid("update.id: must be a string"))?;
                let patch = args.get("patch").unwrap_or(&Value::Null);
                let validated = crate::table::validate_patch(patch)?;
                bridge.require_assets(&validated)?;
                let moved = validated.get("pos").is_some() || validated.get("rot").is_some();
                let entity = bridge.update(id, &validated)?;
                self.gone_tags.remove(&entity.id);
                for set in self.sets.values_mut() {
                    if let Some(script) = set.script.as_mut() {
                        script.note_entity(&entity.id, moved);
                    }
                }
                Ok(serde_json::to_value(entity).unwrap_or(Value::Null))
            }
            RuleOp::Remove => {
                let id = must_exist(args.get("id"), bridge)?;
                let tags = bridge
                    .get(&id)
                    .and_then(|e| e.tags)
                    .unwrap_or_default();
                if !bridge.remove(&id) {
                    return Err(RuleError::not_found(format!("there is no entity {id:?}")));
                }
                if !tags.is_empty() {
                    self.gone_tags.insert(id.clone(), tags);
                }
                for set in self.sets.values_mut() {
                    if let Some(script) = set.script.as_mut() {
                        script.note_entity(&id, true);
                    }
                }
                Ok(Value::Bool(true))
            }
            RuleOp::Reset => {
                let id = must_exist(args.get("id"), bridge)?;
                let pose = self.sets.get(name).and_then(|s| s.poses.get(&id).copied());
                let Some((pos, rot)) = pose else {
                    return Err(RuleError::not_found(format!(
                        "\"{id}\" was not there when the set was loaded, so it has no place to go back to; use update with a pos"
                    )));
                };
                let patch = json!({
                    "pos": pos,
                    "rot": rot,
                    "linvel": [0.0, 0.0, 0.0],
                    "angvel": [0.0, 0.0, 0.0],
                });
                let entity = bridge.update(&id, &patch)?;
                for set in self.sets.values_mut() {
                    if let Some(script) = set.script.as_mut() {
                        script.note_entity(&entity.id, true);
                    }
                }
                Ok(Value::Bool(true))
            }
            RuleOp::Physics => {
                let physics_raw = args.get("physics").unwrap_or(&Value::Null);
                let validated = crate::table::validate_physics_config(physics_raw)?;
                let next = bridge.set_physics(&validated)?;
                for set in self.sets.values_mut() {
                    if let Some(script) = set.script.as_mut() {
                        script.note_physics();
                    }
                }
                Ok(serde_json::to_value(next).unwrap_or(Value::Null))
            }
            RuleOp::Say => {
                let text = args
                    .get("text")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if text.is_empty() || text.chars().count() > SAY_MAX_CHARS {
                    return Err(RuleError::invalid(format!(
                        "say: must be text of 1 to {SAY_MAX_CHARS} characters"
                    )));
                }
                bridge.say(text)?;
                Ok(Value::Bool(true))
            }
            RuleOp::Emit => {
                let event_raw = args.get("event").unwrap_or(&Value::Null);
                let event = check_emit(event_raw)?;
                let tags = self.tags_of(event.id.as_deref(), bridge);
                let other_tags = self.tags_of(event.other.as_deref(), bridge);
                bridge.emit(event.clone(), true)?;
                self.enqueue(event, tags, other_tags);
                Ok(Value::Bool(true))
            }
            RuleOp::Play | RuleOp::Stop => {
                let id = must_exist(args.get("id"), bridge)?;
                let event = WorldEvent {
                    name: op.as_str().to_string(),
                    id: Some(id.clone()),
                    other: None,
                    peer_id: None,
                    data: None,
                };
                let tags = self.tags_of(Some(&id), bridge);
                bridge.emit(event.clone(), true)?;
                self.enqueue(event, tags, Vec::new());
                Ok(Value::Bool(true))
            }
        }
    }

    fn run_table_rule(
        &mut self,
        name: &str,
        index: usize,
        event: Option<&WorldEvent>,
        at_depth: usize,
        bridge: &mut dyn RulesWorldBridge,
    ) {
        let Some(rule) = self.sets.get(name).and_then(|s| s.table.get(index)).cloned() else {
            return;
        };
        let mut vars = self
            .sets
            .get(name)
            .map(|s| s.vars.clone())
            .unwrap_or_default();
        self.acting_name = Some(name.to_string());
        self.acting_depth = at_depth;
        struct HostTableCtx<'a> {
            host: &'a mut RulesHost,
            name: &'a str,
            vars: &'a mut RuleVars,
            bridge: &'a mut dyn RulesWorldBridge,
        }
        impl TableContext for HostTableCtx<'_> {
            fn vars_mut(&mut self) -> &mut RuleVars {
                self.vars
            }

            fn act(&mut self, op: RuleOp, args: Value, where_path: &str) {
                let running = self
                    .host
                    .sets
                    .get(self.name)
                    .is_some_and(|s| s.state == RuleSetState::Running);
                if !running || !self.host.spend(self.name) {
                    return;
                }
                let mut named = serde_json::Map::new();
                match op {
                    RuleOp::Spawn => {
                        named.insert("spec".into(), args);
                    }
                    RuleOp::Update => {
                        if let Some(obj) = args.as_object() {
                            named = obj.clone();
                        }
                    }
                    RuleOp::Physics => {
                        named.insert("physics".into(), args);
                    }
                    RuleOp::Say => {
                        named.insert("text".into(), args);
                    }
                    RuleOp::Emit => {
                        named.insert("event".into(), args);
                    }
                    RuleOp::Remove | RuleOp::Reset | RuleOp::Play | RuleOp::Stop => {
                        named.insert("id".into(), args);
                    }
                }
                if let Err(err) = self.host.perform(self.name, op, &named, self.bridge) {
                    self.host
                        .log_set(self.name, &format!("{where_path}: {}", err.message));
                }
            }

            fn log(&mut self, line: String) {
                self.host.log_set(self.name, &line);
            }
        }
        {
            let mut ctx = HostTableCtx {
                host: self,
                name,
                vars: &mut vars,
                bridge,
            };
            run_rule(&rule, index, event, &mut ctx);
        }
        if let Some(set) = self.sets.get_mut(name) {
            set.vars = vars;
        }
        self.acting_name = None;
        self.acting_depth = 0;
    }

    fn run_events(&mut self, bridge: &mut dyn RulesWorldBridge) {
        if self.queue.is_empty() {
            if !self.gone_tags.is_empty() {
                self.gone_tags.clear();
            }
            return;
        }
        let set_names: Vec<String> = self.sets.keys().cloned().collect();
        let mut at = 0;
        while at < self.queue.len() && at < MAX_EVENTS_PER_FRAME {
            let queued = self.queue[at].clone();
            let rule_ev = RuleEvent {
                event: queued.event.clone(),
                tags: queued.tags,
                other_tags: queued.other_tags,
            };
            for name in &set_names {
                let Some(set) = self.sets.get_mut(name) else {
                    continue;
                };
                if set.state != RuleSetState::Running {
                    continue;
                }
                if let Some(script) = set.script.as_mut() {
                    script.note_event(&queued.event);
                }
                let matches: Vec<(usize, WorldEvent)> = set
                    .table
                    .iter()
                    .enumerate()
                    .filter_map(|(i, rule)| {
                        match_event(&rule.when, &rule_ev).map(|seen| (i, seen.event))
                    })
                    .collect();
                for (i, seen_event) in matches {
                    let still_running = self
                        .sets
                        .get(name)
                        .is_some_and(|s| s.state == RuleSetState::Running);
                    if !still_running {
                        break;
                    }
                    self.run_table_rule(name, i, Some(&seen_event), queued.depth, bridge);
                }
            }
            at += 1;
        }
        if at < self.queue.len() {
            let lost = self.queue.len() - at;
            let now_ms = self.now();
            for set in self.sets.values_mut() {
                if set.state == RuleSetState::Running {
                    Self::log_to(
                        set,
                        now_ms,
                        &format!("missed {lost} events: too many in one frame"),
                    );
                }
            }
        }
        self.queue.clear();
        self.gone_tags.clear();
    }

    fn flush_script(&mut self, name: &str, tick_sec: f64, bridge: &dyn RulesWorldBridge) {
        let now_ms = self.now();
        let Some(set) = self.sets.get_mut(name) else {
            return;
        };
        if set.state != RuleSetState::Running {
            return;
        }
        let Some(script) = set.script.as_mut() else {
            return;
        };
        if script.state != ScriptState::Ready {
            return;
        }
        script.tick_sec += tick_sec;
        let due = script.tick_sec > 0.0;
        if !due && script.events.is_empty() {
            return;
        }
        if script.sent - script.done >= MAX_IN_FLIGHT {
            return;
        }
        if script.lost_events > 0 {
            let lost = script.lost_events;
            script.lost_events = 0;
            Self::log_to(
                set,
                now_ms,
                &format!("missed {lost} events: the script is too slow for them"),
            );
        }
        let script = set.script.as_mut().unwrap();
        let done = script.done;
        script.driving.retain(|_, (_, batch)| done.saturating_sub(*batch) <= DRIVING_BATCHES);
        script.moved_at.retain(|_, batch| done < *batch);

        let mut up = Vec::new();
        let mut gone = Vec::new();
        let dirty: Vec<String> = script.dirty.iter().cloned().collect();
        script.dirty.clear();
        for id in dirty {
            if let Some(mut entity) = bridge.get(&id) {
                let raw_pose = [
                    entity.pos[0] as f64,
                    entity.pos[1] as f64,
                    entity.pos[2] as f64,
                    entity.rot[0] as f64,
                    entity.rot[1] as f64,
                    entity.rot[2] as f64,
                    entity.rot[3] as f64,
                ];
                if let Some((own, _)) = script.driving.get(&id) {
                    entity.pos = [own[0] as f32, own[1] as f32, own[2] as f32];
                    entity.rot = [own[3] as f32, own[4] as f32, own[5] as f32, own[6] as f32];
                }
                script.sent_poses.insert(id, raw_pose);
                up.push(entity);
            } else {
                script.sent_poses.remove(&id);
                gone.push(id);
            }
        }

        let mut poses = Vec::new();
        for entity in bridge.entities() {
            if script.driving.contains_key(&entity.id) {
                continue;
            }
            let cur = [
                entity.pos[0] as f64,
                entity.pos[1] as f64,
                entity.pos[2] as f64,
                entity.rot[0] as f64,
                entity.rot[1] as f64,
                entity.rot[2] as f64,
                entity.rot[3] as f64,
            ];
            if let Some(last) = script.sent_poses.get(&entity.id) {
                let same = (0..7).all(|i| (last[i] - cur[i]).abs() < SAME_POSE_EPS);
                if same {
                    continue;
                }
            }
            script.sent_poses.insert(entity.id.clone(), cur);
            let rounded: [f64; 7] = std::array::from_fn(|i| (cur[i] * 1e4).round() / 1e4);
            poses.push(json!([entity.id, rounded]));
        }

        script.sent += 1;
        let mut batch = serde_json::Map::new();
        batch.insert("t".into(), json!("batch"));
        batch.insert("n".into(), json!(script.sent));
        if script.cleared {
            batch.insert("clear".into(), json!(true));
        }
        batch.insert("up".into(), serde_json::to_value(up).unwrap_or_else(|_| json!([])));
        batch.insert("gone".into(), json!(gone));
        batch.insert("poses".into(), Value::Array(poses));
        if script.physics_dirty {
            batch.insert(
                "physics".into(),
                serde_json::to_value(bridge.physics()).unwrap_or(Value::Null),
            );
        }
        if due && script.wants_players {
            batch.insert("players".into(), bridge.players());
        }
        batch.insert("events".into(), Value::Array(std::mem::take(&mut script.events)));
        if due {
            batch.insert("dt".into(), json!(script.tick_sec));
        }
        script.post(&Value::Object(batch));
        script.cleared = false;
        script.physics_dirty = false;
        script.tick_sec = 0.0;
    }

    /// Runs once per frame after the physics step. Cheap when no rule sets are loaded.
    pub fn update(&mut self, now_ms: f64, bridge: &mut dyn RulesWorldBridge) {
        if self.disposed {
            return;
        }
        self.poll(bridge);
        self.follow_friend(bridge);
        if self.sets.is_empty() {
            self.last_frame_ms = None;
            return;
        }
        let dt_ms = match self.last_frame_ms {
            None => 0.0,
            Some(prev) => (now_ms - prev).max(0.0),
        };
        self.last_frame_ms = Some(now_ms);
        let dt_sec = dt_ms / 1000.0;

        let names: Vec<String> = self.sets.keys().cloned().collect();
        for name in &names {
            let (run_start, timer_indices) = {
                let Some(set) = self.sets.get_mut(name) else {
                    continue;
                };
                if set.state != RuleSetState::Running || set.kind != RuleSetKind::Table {
                    continue;
                }
                let start_indices = if set.start_due {
                    set.start_due = false;
                    set.table
                        .iter()
                        .enumerate()
                        .filter(|(_, r)| r.when.event == "start")
                        .map(|(i, _)| i)
                        .collect()
                } else {
                    Vec::new()
                };
                let timer_keys: Vec<(usize, f64)> = set.timers.iter().map(|(&k, &v)| (k, v)).collect();
                (start_indices, timer_keys)
            };

            for i in run_start {
                if self
                    .sets
                    .get(name)
                    .is_some_and(|s| s.state == RuleSetState::Running)
                {
                    self.run_table_rule(name, i, None, 0, bridge);
                }
            }

            for (index, left) in timer_indices {
                let every = match self
                    .sets
                    .get(name)
                    .and_then(|s| s.table.get(index))
                    .and_then(|r| r.when.every_s)
                {
                    Some(e) => e,
                    None => continue,
                };
                let mut next = left - dt_sec;
                if next <= 0.0 {
                    self.run_table_rule(name, index, None, 0, bridge);
                    next = if next > -every { next + every } else { every };
                }
                if let Some(set) = self.sets.get_mut(name) {
                    if set.state == RuleSetState::Running {
                        set.timers.insert(index, next);
                    }
                }
            }
        }

        self.run_events(bridge);

        self.since_tick_ms += dt_ms;
        let mut tick_sec = 0.0;
        self.tick_phase_ms += dt_ms;
        if self.tick_phase_ms >= TICK_MS {
            self.tick_phase_ms %= TICK_MS;
            tick_sec = self.since_tick_ms / 1000.0;
            self.since_tick_ms = 0.0;
        }

        let clock_now = self.now();
        for name in &names {
            self.flush_script(name, tick_sec, bridge);
            if let Some(set) = self.sets.get_mut(name) {
                if set.dropped > 0 && clock_now - set.window_ms >= 1000.0 {
                    Self::note_dropped_for(set, clock_now);
                }
            }
        }
    }

    /// Watchdog check to be called every [`WATCH_INTERVAL_MS`] (500 ms).
    pub fn watch(&mut self, now_ms: f64, bridge: &mut dyn RulesWorldBridge) {
        if self.disposed {
            return;
        }
        self.poll(bridge);
        let names: Vec<String> = self.sets.keys().cloned().collect();
        for name in names {
            let fail_reason = {
                let Some(set) = self.sets.get_mut(&name) else {
                    continue;
                };
                if set.state != RuleSetState::Running {
                    continue;
                }
                let Some(script) = set.script.as_mut() else {
                    continue;
                };
                match script.state {
                    ScriptState::Closed => None,
                    ScriptState::Starting => match script.started_ms {
                        None => {
                            script.started_ms = Some(now_ms);
                            None
                        }
                        Some(started) if now_ms - started > START_TIMEOUT_MS => {
                            Some("the sandbox did not start".to_string())
                        }
                        _ => None,
                    },
                    ScriptState::Loading | ScriptState::Ready => match script.ping.as_mut() {
                        None => {
                            script.ping_seq += 1;
                            let key = format!("p-{}-{}", script.gen, script.ping_seq);
                            script.post(&json!({ "t": "ping", "k": key }));
                            script.ping = Some(PendingPing {
                                key,
                                at_ms: now_ms,
                                looks: 0,
                            });
                            None
                        }
                        Some(ping) => {
                            ping.looks += 1;
                            if now_ms - ping.at_ms >= RULES_WATCHDOG_MS as f64
                                && ping.looks >= MIN_LOOKS
                            {
                                Some(format!(
                                    "it did not answer for {} s, as if in an endless loop, and was stopped",
                                    RULES_WATCHDOG_MS / 1000
                                ))
                            } else {
                                None
                            }
                        }
                    },
                }
            };
            if let Some(reason) = fail_reason {
                self.log_set(&name, &format!("stopped: {reason}"));
                self.halt(&name, RuleSetState::Error, &reason, bridge);
            }
        }
    }

    pub fn snapshot(&self) -> RulesSnapshot {
        let now_ms = self.now();
        RulesSnapshot {
            sets: self
                .sets
                .values()
                .map(|set| SavedRuleSet {
                    name: set.name.clone(),
                    kind: set.kind,
                    state: set.state,
                    reason: set.reason.clone(),
                    rules: set.rules_raw.clone(),
                    script: set.source.clone(),
                    first_vars: set.first_vars.clone(),
                    vars: set.vars.clone(),
                    poses: set
                        .poses
                        .iter()
                        .map(|(id, (pos, rot))| (id.clone(), *pos, *rot))
                        .collect(),
                    log: set.log.iter().cloned().collect(),
                    age_ms: now_ms - set.loaded_ms,
                })
                .collect(),
            friend: self.friend.clone(),
        }
    }

    /// Restores saved rule sets into this host; malformed entries are skipped with a warning.
    pub fn restore(&mut self, snapshot: &RulesSnapshot, bridge: &mut dyn RulesWorldBridge) {
        self.friend = snapshot.friend.iter().take(RULES_MAX_SETS).cloned().collect();
        for saved in &snapshot.sets {
            let res: Result<(), RuleError> = (|| {
                let name = check_set_name(&Value::String(saved.name.clone()))?;
                let vars_val = serde_json::to_value(&saved.vars)
                    .map_err(|e| RuleError::internal(e.to_string()))?;
                let first_val = serde_json::to_value(&saved.first_vars)
                    .map_err(|e| RuleError::internal(e.to_string()))?;
                let vars = parse_vars(Some(&vars_val), "vars")?;
                let first_vars = parse_vars(Some(&first_val), "vars")?;
                let mut set = self.make_set(name.clone(), saved.kind, vars);
                set.first_vars = first_vars;
                let log_start = saved.log.len().saturating_sub(RULES_LOG_LINES);
                set.log = saved.log.iter().skip(log_start).cloned().collect();
                set.loaded_ms = self.now() - saved.age_ms;
                set.poses = saved
                    .poses
                    .iter()
                    .map(|(id, pos, rot)| (id.clone(), (*pos, *rot)))
                    .collect();
                set.rules_raw = saved.rules.clone();
                set.source = saved.script.clone();
                let table = if saved.kind == RuleSetKind::Table
                    && saved.state == RuleSetState::Running
                {
                    let rules_val = saved
                        .rules
                        .as_ref()
                        .ok_or_else(|| RuleError::invalid("rules: missing"))?;
                    parse_rules(rules_val, &set.first_vars)?
                } else {
                    Vec::new()
                };
                if saved.state != RuleSetState::Running {
                    set.state = saved.state;
                    set.reason = saved.reason.clone();
                    self.install(set, bridge)?;
                } else if saved.kind == RuleSetKind::Table {
                    Self::begin_table(&mut set, table, true);
                    self.install(set, bridge)?;
                } else {
                    let source = match saved.script.as_ref() {
                        Some(s) => check_script(&Value::String(s.clone()))?,
                        None => return Err(RuleError::invalid("script: missing")),
                    };
                    self.install(set, bridge)?;
                    let _ = self.launch_script(&name, &source, true, false, bridge);
                }
                Ok(())
            })();
            if let Err(err) = res {
                log::warn!("rules: could not carry over {:?}: {err}", saved.name);
            }
        }
        self.announce_due = true;
        bridge.on_change();
    }

    pub fn dispose(&mut self) {
        if self.disposed {
            return;
        }
        self.disposed = true;
        for (_, tx) in std::mem::take(&mut self.launching) {
            let _ = tx.send(Err(RuleError::invalid(
                "the client is closing or was updated",
            )));
        }
        for set in self.sets.values_mut() {
            if let Some(mut script) = set.script.take() {
                script.close();
            }
        }
        self.sets.clear();
        self.queue.clear();
    }
}

impl Drop for RulesHost {
    fn drop(&mut self) {
        self.dispose();
    }
}

impl RuleOp {
    fn parse_script_op(s: &str) -> Option<Self> {
        let op = match s {
            "spawn" => Self::Spawn,
            "update" => Self::Update,
            "remove" => Self::Remove,
            "physics" => Self::Physics,
            "say" => Self::Say,
            "emit" => Self::Emit,
            "play" => Self::Play,
            "stop" => Self::Stop,
            _ => return None,
        };
        SCRIPT_OPS.contains(&op).then_some(op)
    }
}

fn must_exist(val: Option<&Value>, bridge: &dyn RulesWorldBridge) -> Result<String, RuleError> {
    let Some(id) = val.and_then(|v| v.as_str()) else {
        return Err(RuleError::not_found(format!(
            "there is no entity {}",
            val.map(|v| v.to_string()).unwrap_or_else(|| "undefined".to_string())
        )));
    };
    if bridge.get(id).is_none() {
        return Err(RuleError::not_found(format!("there is no entity {id:?}")));
    }
    Ok(id.to_string())
}

fn spawns_it(table: &[Rule], id: &str) -> bool {
    table.iter().any(|rule| {
        rule.actions.iter().any(|a| match a {
            crate::table::Action::Call {
                op: RuleOp::Spawn,
                args,
                templated,
            } => *templated || args.get("id").and_then(|v| v.as_str()) == Some(id),
            _ => false,
        })
    })
}

fn check_script(v: &Value) -> Result<String, RuleError> {
    let Some(s) = v.as_str() else {
        return Err(RuleError::invalid("script: must be JavaScript as text"));
    };
    if s.trim().is_empty() {
        return Err(RuleError::invalid("script: must be JavaScript as text"));
    }
    let bytes = s.len();
    if bytes > RULES_MAX_SOURCE_BYTES {
        return Err(RuleError::limit(format!(
            "script is {bytes} bytes; at most {RULES_MAX_SOURCE_BYTES} are allowed"
        )));
    }
    Ok(s.to_string())
}
