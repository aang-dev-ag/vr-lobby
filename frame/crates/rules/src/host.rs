//! `RulesHost` and `ScriptSet` — exact Rust port of `web/src/world/rules/{rulesHost,scriptSet}.ts`.
//!
//! Decoupled from `vr-lobby-world` via the [`RulesWorldBridge`] trait so Wave 2 can plug
//! `WorldStore` + `WorldRuntime` straight in with zero circular crate dependencies.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::sync::oneshot;
use vr_lobby_proto::world::{
    is_valid_world_id, WorldEntity, WorldEvent, WorldMessage, WorldPhysics, WorldScalar,
    WORLD_MAX_PARAM_CHARS, WORLD_SCRIPT_MAX_PARTS,
};

use crate::shared_script::{pack_script, unpack_script_parts};
use crate::table::{
    as_scalar, check_emit, check_set_name, match_event, parse_rules, parse_vars, run_rule, Rule,
    RuleEvent, RuleOp, TableContext,
};
use crate::types::{
    FriendCopyState, RuleError, RuleSetInfo, RuleSetKind, RuleSetState, RuleVars, RulesLoadArgs,
    RulesSnapshot, Sandbox, SandboxEvents, SandboxFactory, SavedCopy, SavedRuleSet,
    RULES_CALLS_PER_SEC, RULES_COPY_EVENT, RULES_EVENT, RULES_LIST_LOG_LINES, RULES_LOG_LINES,
    RULES_LOG_LINE_CHARS, RULES_MAX_CASCADE, RULES_MAX_ERRORS_IN_A_ROW, RULES_MAX_SETS,
    RULES_MAX_SOURCE_BYTES, RULES_TICK_HZ, RULES_WATCHDOG_MS, SAY_MAX_CHARS,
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
    /// A script whose copy the peer client runs too.
    shared: bool,
    /// Loaded by this client's agent; `false` for a copy of the peer's shared script.
    home: bool,
    /// Which sending of the script the copy belongs to; 0 before the first send.
    load: u32,
    /// At home: the peer client has yet to be sent the script.
    send_due: bool,
    friend_copy: FriendCopyState,
}

/// Parts of a shared script from the peer, until the last one has arrived.
struct Incoming {
    load: u32,
    parts: u8,
    texts: Vec<String>,
}

/// Distinguishes local sets from peer copies, which may share the same name.
#[derive(Clone, Debug, PartialEq, Eq)]
enum SetKey {
    Home(String),
    Copy(String),
}

impl SetKey {
    fn name(&self) -> &str {
        match self {
            Self::Home(n) | Self::Copy(n) => n.as_str(),
        }
    }

    fn is_home(&self) -> bool {
        matches!(self, Self::Home(_))
    }
}

#[derive(Clone, Debug)]
struct QueuedEvent {
    event: WorldEvent,
    tags: Vec<String>,
    other_tags: Vec<String>,
    depth: usize,
}

/// Manages up to 8 mixed table and script rule sets, plus up to 8 copies of peer shared scripts.
pub struct RulesHost {
    sandbox_factory: SandboxFactory,
    clock: Box<dyn Fn() -> f64>,
    inbox_tx: Sender<SandboxInboxMsg>,
    inbox_rx: Receiver<SandboxInboxMsg>,
    sets: BTreeMap<String, RuleSet>,
    /// Copies of the peer's shared scripts, kept separate from `sets` so names never collide.
    copies: BTreeMap<String, RuleSet>,
    incoming: BTreeMap<String, Incoming>,
    /// Seeded away from 0 and 1 so a copy outliving a home reload is not mistaken for the new load.
    next_load: u32,
    outbound_messages: Vec<WorldMessage>,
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

fn seed_next_load() -> u32 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let mixed = (nanos ^ (nanos >> 32)) as u32;
    2 + (mixed % 999_999_999)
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
            copies: BTreeMap::new(),
            incoming: BTreeMap::new(),
            next_load: seed_next_load(),
            outbound_messages: Vec::new(),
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

    fn none(&self) -> bool {
        self.sets.is_empty() && self.copies.is_empty()
    }

    fn set_ref(&self, key: &SetKey) -> Option<&RuleSet> {
        match key {
            SetKey::Home(name) => self.sets.get(name),
            SetKey::Copy(name) => self.copies.get(name),
        }
    }

    fn set_mut(&mut self, key: &SetKey) -> Option<&mut RuleSet> {
        match key {
            SetKey::Home(name) => self.sets.get_mut(name),
            SetKey::Copy(name) => self.copies.get_mut(name),
        }
    }

    fn all_keys(&self) -> Vec<SetKey> {
        let mut keys = Vec::with_capacity(self.sets.len() + self.copies.len());
        keys.extend(self.sets.keys().cloned().map(SetKey::Home));
        keys.extend(self.copies.keys().cloned().map(SetKey::Copy));
        keys
    }

    fn find_by_gen(&self, gen: u64) -> Option<SetKey> {
        self.sets
            .values()
            .find(|s| s.script.as_ref().is_some_and(|sc| sc.gen == gen))
            .map(|s| SetKey::Home(s.name.clone()))
            .or_else(|| {
                self.copies
                    .values()
                    .find(|s| s.script.as_ref().is_some_and(|sc| sc.gen == gen))
                    .map(|s| SetKey::Copy(s.name.clone()))
            })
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
            shared: false,
            home: true,
            load: 0,
            send_due: false,
            friend_copy: FriendCopyState::None,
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

    fn log_by_key(&mut self, key: &SetKey, line: &str) {
        let now_ms = self.now();
        if let Some(set) = self.set_mut(key) {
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

    fn spend_key(&mut self, key: &SetKey) -> bool {
        let now_ms = self.now();
        let Some(set) = self.set_mut(key) else {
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
        let (shared, friend_copy) = if set.shared && set.home {
            (Some(true), Some(set.friend_copy))
        } else {
            (None, None)
        };
        RuleSetInfo {
            name: set.name.clone(),
            kind: set.kind,
            state: set.state,
            reason: set.reason.clone(),
            vars: set.vars.clone(),
            log: set.log.iter().skip(start).cloned().collect(),
            shared,
            friend_copy,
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

    fn tell_home(
        bridge: &mut dyn RulesWorldBridge,
        name: &str,
        load: u32,
        on: bool,
        reason: Option<&str>,
    ) {
        let mut data = BTreeMap::new();
        data.insert("name".to_string(), WorldScalar::String(name.to_string()));
        data.insert("load".to_string(), WorldScalar::Number(load as f64));
        data.insert("on".to_string(), WorldScalar::Bool(on));
        if !on {
            if let Some(r) = reason {
                let clipped: String = r.chars().take(WORLD_MAX_PARAM_CHARS).collect();
                data.insert("reason".to_string(), WorldScalar::String(clipped));
            }
        }
        let event = WorldEvent {
            name: RULES_COPY_EVENT.to_string(),
            id: None,
            other: None,
            peer_id: None,
            data: Some(data),
        };
        if let Err(err) = bridge.emit(event, true) {
            log::warn!("rules: could not tell the friend about copy {name}={on}: {err}");
        }
    }

    fn halt_key(
        &mut self,
        key: &SetKey,
        state: RuleSetState,
        reason: &str,
        quiet: bool,
        bridge: &mut dyn RulesWorldBridge,
    ) {
        let halted = {
            let Some(set) = self.set_mut(key) else {
                return;
            };
            if set.state != RuleSetState::Running {
                return;
            }
            set.state = state;
            set.reason = Some(reason.to_string());
            set.send_due = false;
            let gen_opt = set.script.as_ref().map(|s| s.gen);
            if let Some(mut script) = set.script.take() {
                script.close();
            }
            set.timers.clear();
            (gen_opt, set.home, set.shared, set.load)
        };
        let (gen_opt, is_home, shared, load) = halted;
        if let Some(gen) = gen_opt {
            if let Some(tx) = self.launching.remove(&gen) {
                let _ = tx.send(Err(RuleError::invalid(format!(
                    "the script does not run: {reason}"
                ))));
            }
        }
        let name = key.name();
        if !is_home {
            if !quiet {
                Self::tell_home(bridge, name, load, false, Some(reason));
            }
        } else {
            Self::announce(bridge, name, false);
            if shared && load != 0 && bridge.peer_ready() {
                self.outbound_messages.push(WorldMessage::WorldScriptEnd {
                    name: name.to_string(),
                });
            }
        }
        bridge.on_change();
    }

    fn install(&mut self, set: RuleSet, bridge: &mut dyn RulesWorldBridge) -> Result<(), RuleError> {
        let name = set.name.clone();
        if self.sets.contains_key(&name) {
            let key = SetKey::Home(name.clone());
            self.halt_key(
                &key,
                RuleSetState::Stopped,
                "replaced by a new version",
                false,
                bridge,
            );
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

    fn launch_script_key(
        &mut self,
        key: &SetKey,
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
                if let Some(set) = self.set_mut(key) {
                    set.script = Some(ScriptSet::new(gen, sandbox, resumed));
                }
            }
            Err(err) => {
                let reason = format!("the sandbox could not be made: {}", err.message);
                self.halt_key(key, RuleSetState::Error, &reason, false, bridge);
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
        let shared = match &args.shared {
            None => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => {
                return Err(RuleError::invalid("shared: must be true or false"));
            }
        };
        if shared && args.script.is_none() {
            return Err(RuleError::invalid(
                "shared: only a script can be shared; a table of rules runs on your player's page alone",
            ));
        }

        if let Some(script_val) = &args.script {
            let source = check_script(script_val)?;
            // Refuse now rather than leaving the script silently unshared.
            if shared {
                pack_script(&name, 1, &source, &vars)?;
            }
            let mut set = self.make_set(name.clone(), RuleSetKind::Script, vars);
            set.source = Some(source.clone());
            set.shared = shared;
            // Sent from `update`, like rule announcements, so a peer arriving concurrently receives it.
            set.send_due = shared;
            self.install(set, bridge)?;
            let key = SetKey::Home(name.clone());
            let rx = self
                .launch_script_key(&key, &source, false, true, bridge)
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
                                let key = SetKey::Home(name.clone());
                                self.halt_key(
                                    &key,
                                    RuleSetState::Error,
                                    &format!(
                                        "it did not answer for {} s, as if in an endless loop, and was stopped",
                                        RULES_WATCHDOG_MS / 1000
                                    ),
                                    false,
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
        let key = SetKey::Home(name.to_string());
        self.halt_key(&key, RuleSetState::Stopped, "unloaded", false, bridge);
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
        let key = SetKey::Home(name.to_string());
        self.log_by_key(&key, "stopped by the player");
        self.halt_key(
            &key,
            RuleSetState::Stopped,
            "stopped by the player",
            false,
            bridge,
        );
    }

    pub fn list(&self) -> Vec<RuleSetInfo> {
        self.sets.values().map(Self::describe).collect()
    }

    /// Copies of the peer's shared scripts running (or halted) on this client.
    /// Separate from [`Self::list`]: the local agent neither lists nor replaces them.
    pub fn copies(&self) -> Vec<RuleSetInfo> {
        self.copies.values().map(Self::describe).collect()
    }

    /// Stops a running copy of a peer's shared script on player request, keeping it listed and
    /// emitting `rules-copy` with `on: false, reason: "stopped by player"`.
    pub fn stop_copy(&mut self, name: &str, bridge: &mut dyn RulesWorldBridge) -> bool {
        let running = self
            .copies
            .get(name)
            .is_some_and(|s| s.state == RuleSetState::Running);
        if !running {
            return false;
        }
        let key = SetKey::Copy(name.to_string());
        self.log_by_key(&key, "stopped by player");
        self.halt_key(&key, RuleSetState::Stopped, "stopped by player", false, bridge);
        true
    }

    /// Handles `WorldScript` part reassembly and `WorldScriptEnd`. Returns `true` when consumed;
    /// any other message variant is left for the world store (`false`).
    pub fn handle_message(
        &mut self,
        msg: &WorldMessage,
        bridge: &mut dyn RulesWorldBridge,
    ) -> bool {
        match msg {
            WorldMessage::WorldScript {
                name,
                load,
                part,
                parts,
                text,
            } => {
                if !self.disposed {
                    self.on_script_part(name, *load, *part, *parts, text, bridge);
                }
                true
            }
            WorldMessage::WorldScriptEnd { name } => {
                if !self.disposed && is_valid_world_id(name) {
                    self.incoming.remove(name);
                    self.end_copy(name, bridge);
                }
                true
            }
            _ => false,
        }
    }

    /// Returns and clears queued peer protocol messages (`WorldScript` / `WorldScriptEnd`).
    pub fn drain_outbound_messages(&mut self) -> Vec<WorldMessage> {
        std::mem::take(&mut self.outbound_messages)
    }

    pub fn friend_sets(&self) -> &[String] {
        &self.friend
    }

    pub fn is_empty(&self) -> bool {
        self.none()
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
                // Scripts hear `rules-copy` too: a home script may watch whether its peer copy runs.
                if event.name == RULES_COPY_EVENT && remote {
                    self.note_copy(&event, bridge);
                }
                if self.none() {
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
                if self.none() {
                    return;
                }
                for set in self.sets.values_mut().chain(self.copies.values_mut()) {
                    if let Some(script) = set.script.as_mut() {
                        script.note_cleared();
                    }
                }
            }
            WorldChange::Spawn(entity) => {
                if self.none() {
                    return;
                }
                self.gone_tags.remove(&entity.id);
                for set in self.sets.values_mut().chain(self.copies.values_mut()) {
                    if let Some(script) = set.script.as_mut() {
                        script.note_entity(&entity.id, true);
                    }
                }
            }
            WorldChange::Update { entity, moved } => {
                if self.none() {
                    return;
                }
                self.gone_tags.remove(&entity.id);
                for set in self.sets.values_mut().chain(self.copies.values_mut()) {
                    if let Some(script) = set.script.as_mut() {
                        script.note_entity(&entity.id, moved);
                    }
                }
            }
            WorldChange::Remove { id, tags } => {
                if self.none() {
                    return;
                }
                if !tags.is_empty() {
                    self.gone_tags.insert(id.clone(), tags);
                }
                for set in self.sets.values_mut().chain(self.copies.values_mut()) {
                    if let Some(script) = set.script.as_mut() {
                        script.note_entity(&id, true);
                    }
                }
            }
            WorldChange::Physics => {
                if self.none() {
                    return;
                }
                for set in self.sets.values_mut().chain(self.copies.values_mut()) {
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
                let key = SetKey::Home(name);
                self.log_by_key(
                    &key,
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
                for set in self.sets.values_mut() {
                    set.send_due = set.shared && set.state == RuleSetState::Running;
                }
            } else {
                // Their sets are gone with them, and so is what they ran of ours.
                self.incoming.clear();
                let copy_names: Vec<String> = self.copies.keys().cloned().collect();
                for name in &copy_names {
                    let key = SetKey::Copy(name.clone());
                    self.halt_key(
                        &key,
                        RuleSetState::Stopped,
                        "the friend left",
                        true,
                        bridge,
                    );
                }
                for set in self.sets.values_mut() {
                    set.friend_copy = FriendCopyState::None;
                }
                if !self.friend.is_empty() || !self.copies.is_empty() {
                    self.friend.clear();
                    self.copies.clear();
                    bridge.on_change();
                }
            }
        }
        if here {
            let due_names: Vec<String> = self
                .sets
                .values()
                .filter(|s| s.send_due)
                .map(|s| s.name.clone())
                .collect();
            for name in due_names {
                self.send_script(&name);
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

    // --- Shared scripts: at their home ---

    fn send_script(&mut self, name: &str) {
        let Some(set) = self.sets.get_mut(name) else {
            return;
        };
        set.send_due = false;
        if set.state != RuleSetState::Running {
            return;
        }
        let Some(source) = set.source.clone() else {
            return;
        };
        let load = self.next_load;
        self.next_load = self.next_load.wrapping_add(1).max(1);
        set.load = load;
        set.friend_copy = FriendCopyState::None;
        let first_vars = set.first_vars.clone();
        match pack_script(name, load, &source, &first_vars) {
            Ok(messages) => {
                self.outbound_messages.extend(messages);
            }
            Err(err) => {
                let now_ms = self.now();
                if let Some(set) = self.sets.get_mut(name) {
                    Self::log_to(
                        set,
                        now_ms,
                        &format!("could not be shared: {}", err.message),
                    );
                }
            }
        }
    }

    fn note_copy(&mut self, event: &WorldEvent, bridge: &mut dyn RulesWorldBridge) {
        let Some(data) = event.data.as_ref() else {
            return;
        };
        let (Some(WorldScalar::String(name)), Some(WorldScalar::Bool(on))) =
            (data.get("name"), data.get("on"))
        else {
            return;
        };
        let load = match data.get("load") {
            Some(WorldScalar::Number(n))
                if n.is_finite()
                    && *n >= 1.0
                    && *n <= u32::MAX as f64
                    && n.fract() == 0.0 =>
            {
                *n as u32
            }
            _ => return,
        };
        let reason = match data.get("reason") {
            Some(WorldScalar::String(s)) => Some(s.clone()),
            _ => None,
        };
        let next = if *on {
            FriendCopyState::Running
        } else {
            FriendCopyState::Stopped
        };
        let now_ms = self.now();
        let changed = {
            let Some(set) = self.sets.get_mut(name) else {
                return;
            };
            if !set.shared
                || set.state != RuleSetState::Running
                || set.load == 0
                || load != set.load
            {
                return;
            }
            if next == set.friend_copy {
                return;
            }
            set.friend_copy = next;
            let line = if *on {
                "the copy on the friend's page runs".to_string()
            } else if let Some(r) = reason {
                format!("the copy on the friend's page stopped: {r}")
            } else {
                "the copy on the friend's page stopped".to_string()
            };
            Self::log_to(set, now_ms, &line);
            true
        };
        if changed {
            bridge.on_change();
        }
    }

    // --- Shared scripts: copies of the peer's shared scripts ---

    /// The home side ended or replaced the copy: remove it quietly without emitting `rules-copy`.
    fn end_copy(&mut self, name: &str, bridge: &mut dyn RulesWorldBridge) {
        if !self.copies.contains_key(name) {
            return;
        }
        let key = SetKey::Copy(name.to_string());
        self.halt_key(
            &key,
            RuleSetState::Stopped,
            "ended by the friend's side",
            true,
            bridge,
        );
        self.copies.remove(name);
        bridge.on_change();
    }

    fn on_script_part(
        &mut self,
        name: &str,
        load: u32,
        part: u8,
        parts: u8,
        text: &str,
        bridge: &mut dyn RulesWorldBridge,
    ) {
        if !is_valid_world_id(name)
            || load == 0
            || parts == 0
            || parts as usize > WORLD_SCRIPT_MAX_PARTS
            || part >= parts
        {
            log::warn!("rules: dropped invalid shared script part for {name:?}");
            return;
        }
        if part == 0 {
            if !self.incoming.contains_key(name) && self.incoming.len() >= RULES_MAX_SETS {
                return;
            }
            self.incoming.insert(
                name.to_string(),
                Incoming {
                    load,
                    parts,
                    texts: Vec::new(),
                },
            );
        }
        let Some(inc) = self.incoming.get_mut(name) else {
            return;
        };
        // The channel preserves order, so anything else is not what this side was promised.
        if inc.load != load || inc.parts != parts || inc.texts.len() != part as usize {
            self.incoming.remove(name);
            return;
        }
        inc.texts.push(text.to_string());
        if inc.texts.len() < inc.parts as usize {
            return;
        }
        let finished = self.incoming.remove(name).unwrap();
        // Whatever becomes of the new one, the home side no longer runs the old.
        self.end_copy(name, bridge);
        let res: Result<(), RuleError> = (|| {
            let (script_val, vars_val) = unpack_script_parts(&finished.texts)?;
            let source = check_script(&script_val)?;
            let vars = parse_vars(Some(&vars_val), "vars")?;
            self.start_copy(name, finished.load, source, vars, false, bridge)
        })();
        if let Err(err) = res {
            log::warn!(
                "rules: dropped the friend's shared script {name:?}: {}",
                err.message
            );
        }
    }

    fn start_copy(
        &mut self,
        name: &str,
        load: u32,
        source: String,
        vars: RuleVars,
        resumed: bool,
        bridge: &mut dyn RulesWorldBridge,
    ) -> Result<(), RuleError> {
        if self.copies.len() >= RULES_MAX_SETS {
            let dead_name = self
                .copies
                .values()
                .find(|s| s.state != RuleSetState::Running)
                .map(|s| s.name.clone());
            let Some(evict) = dead_name else {
                return Err(RuleError::limit(format!(
                    "{RULES_MAX_SETS} of the friend's shared scripts run here already"
                )));
            };
            self.copies.remove(&evict);
        }
        let mut copy = self.make_set(name.to_string(), RuleSetKind::Script, vars);
        copy.shared = true;
        copy.home = false;
        copy.load = load;
        copy.source = Some(source.clone());
        self.copies.insert(name.to_string(), copy);
        let key = SetKey::Copy(name.to_string());
        let _ = self.launch_script_key(&key, &source, resumed, false, bridge);
        bridge.on_change();
        Ok(())
    }

    /// Drains all pending asynchronous messages from script sandboxes.
    pub fn poll(&mut self, bridge: &mut dyn RulesWorldBridge) {
        if self.disposed {
            return;
        }
        while let Ok(msg) = self.inbox_rx.try_recv() {
            match msg {
                SandboxInboxMsg::Message { gen, text } => {
                    if let Some(key) = self.find_by_gen(gen) {
                        self.receive_script_message(&key, &text, bridge);
                    }
                }
                SandboxInboxMsg::Failed { gen, reason } => {
                    if let Some(key) = self.find_by_gen(gen) {
                        self.log_by_key(&key, &format!("stopped: {reason}"));
                        self.halt_key(&key, RuleSetState::Error, &reason, false, bridge);
                    }
                }
            }
        }
    }

    fn receive_script_message(
        &mut self,
        key: &SetKey,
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
                    .set_ref(key)
                    .and_then(|s| s.script.as_ref())
                    .is_some_and(|sc| sc.state == ScriptState::Starting);
                if should_init {
                    let (vars_val, shared, home) = self
                        .set_ref(key)
                        .map(|s| {
                            let v = serde_json::to_value(&s.vars).unwrap_or_else(|_| json!({}));
                            (v, s.shared, s.home)
                        })
                        .unwrap_or_else(|| (json!({}), false, true));
                    let init_msg = json!({
                        "t": "init",
                        "peer_id": bridge.local_peer_id(),
                        "shared": shared,
                        "home": home,
                        "vars": vars_val,
                        "entities": bridge.entities(),
                        "physics": bridge.physics(),
                        "players": bridge.players(),
                    });
                    if let Some(script) = self.set_mut(key).and_then(|s| s.script.as_mut()) {
                        script.state = ScriptState::Loading;
                        script.dirty.clear();
                        script.cleared = false;
                        script.physics_dirty = false;
                        script.post(&init_msg);
                    }
                }
            }
            "ready" => {
                let ready_info = if let Some(set) = self.set_mut(key) {
                    if let Some(script) = set.script.as_mut() {
                        if script.state == ScriptState::Loading {
                            script.state = ScriptState::Ready;
                            script
                                .events
                                .insert(0, json!({ "name": "start", "resumed": script.resumed }));
                            Some((
                                script.gen,
                                set.home,
                                set.load,
                                set.state == RuleSetState::Running,
                                Self::describe(set),
                            ))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                } else {
                    None
                };
                if let Some((gen, is_home, load, is_running, info)) = ready_info {
                    if let Some(tx) = self.launching.remove(&gen) {
                        let _ = tx.send(Ok(info));
                    }
                    if !is_home && is_running {
                        Self::tell_home(bridge, key.name(), load, true, None);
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
                self.log_by_key(key, &format!("stopped: {short}"));
                self.halt_key(key, RuleSetState::Error, &short, false, bridge);
            }
            "pong" => {
                let ping_key = obj.get("k").and_then(|v| v.as_str());
                if let Some(script) = self.set_mut(key).and_then(|s| s.script.as_mut()) {
                    if let Some(ping) = &script.ping {
                        if ping_key == Some(ping.key.as_str()) {
                            script.ping = None;
                        }
                    }
                }
            }
            "done" => {
                if let Some(n) = obj.get("n").and_then(|v| v.as_u64()) {
                    if let Some(script) = self.set_mut(key).and_then(|s| s.script.as_mut()) {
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
                self.log_by_key(key, &format!("error: {message}"));
                if let Some(streak) = obj.get("streak").and_then(|v| v.as_f64()) {
                    if streak >= RULES_MAX_ERRORS_IN_A_ROW as f64 {
                        let clipped: String = message.chars().take(300).collect();
                        let reason = format!(
                            "{RULES_MAX_ERRORS_IN_A_ROW} errors in a row; the last: {clipped}"
                        );
                        self.log_by_key(key, &format!("stopped: {reason}"));
                        self.halt_key(key, RuleSetState::Error, &reason, false, bridge);
                    }
                }
            }
            "out" => {
                self.carry_out_script(key, obj, bridge);
            }
            _ => {}
        }
    }

    fn carry_out_script(
        &mut self,
        key: &SetKey,
        msg: &serde_json::Map<String, Value>,
        bridge: &mut dyn RulesWorldBridge,
    ) {
        if let Some(lines) = msg.get("log").and_then(|v| v.as_array()) {
            for line in lines.iter().take(100) {
                let text = match line.as_str() {
                    Some(s) => s.to_string(),
                    None => line.to_string(),
                };
                self.log_by_key(key, &text);
            }
        }
        if msg.get("players").and_then(|v| v.as_bool()) == Some(true) {
            if let Some(script) = self.set_mut(key).and_then(|s| s.script.as_mut()) {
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
                        self.log_by_key(key, &format!("error: {err}"));
                    } else if let Some(set) = self.set_mut(key) {
                        set.vars = checked;
                    }
                }
                Err(err) => {
                    self.log_by_key(key, &format!("error: {}", err.message));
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
                    .set_ref(key)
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
                if let Some(script) = self.set_mut(key).and_then(|s| s.script.as_mut()) {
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
                    if !self.spend_key(key) {
                        Err(RuleError::limit(format!(
                            "more than {RULES_CALLS_PER_SEC} calls in a second; this one was dropped"
                        )))
                    } else {
                        self.perform(key, op, args, bridge)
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
                .set_ref(key)
                .is_some_and(|s| s.state == RuleSetState::Running && s.script.is_some());
            if !still_running {
                return;
            }
        }
        if let Some(script) = self.set_ref(key).and_then(|s| s.script.as_ref()) {
            script.post(&json!({ "t": "results", "results": results }));
        }
    }

    fn perform(
        &mut self,
        key: &SetKey,
        op: RuleOp,
        args: &serde_json::Map<String, Value>,
        bridge: &mut dyn RulesWorldBridge,
    ) -> Result<Value, RuleError> {
        let is_table = self
            .set_ref(key)
            .is_some_and(|s| s.kind == RuleSetKind::Table);
        match op {
            RuleOp::Spawn => {
                let spec = args.get("spec").unwrap_or(&Value::Null);
                let validated = crate::table::validate_entity_spec(spec)?;
                bridge.require_assets(&validated)?;
                let entity = bridge.spawn(&validated)?;
                if is_table {
                    if let Some(set) = self.set_mut(key) {
                        set.poses.insert(entity.id.clone(), (entity.pos, entity.rot));
                    }
                }
                self.gone_tags.remove(&entity.id);
                for set in self.sets.values_mut().chain(self.copies.values_mut()) {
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
                for set in self.sets.values_mut().chain(self.copies.values_mut()) {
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
                for set in self.sets.values_mut().chain(self.copies.values_mut()) {
                    if let Some(script) = set.script.as_mut() {
                        script.note_entity(&id, true);
                    }
                }
                Ok(Value::Bool(true))
            }
            RuleOp::Reset => {
                let id = must_exist(args.get("id"), bridge)?;
                let pose = self.set_ref(key).and_then(|s| s.poses.get(&id).copied());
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
                for set in self.sets.values_mut().chain(self.copies.values_mut()) {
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
                for set in self.sets.values_mut().chain(self.copies.values_mut()) {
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
                let key = SetKey::Home(self.name.to_string());
                let running = self
                    .host
                    .sets
                    .get(self.name)
                    .is_some_and(|s| s.state == RuleSetState::Running);
                if !running || !self.host.spend_key(&key) {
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
                if let Err(err) = self.host.perform(&key, op, &named, self.bridge) {
                    self.host
                        .log_by_key(&key, &format!("{where_path}: {}", err.message));
                }
            }

            fn log(&mut self, line: String) {
                let key = SetKey::Home(self.name.to_string());
                self.host.log_by_key(&key, &line);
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
        let keys = self.all_keys();
        let mut at = 0;
        while at < self.queue.len() && at < MAX_EVENTS_PER_FRAME {
            let queued = self.queue[at].clone();
            let rule_ev = RuleEvent {
                event: queued.event.clone(),
                tags: queued.tags,
                other_tags: queued.other_tags,
            };
            for key in &keys {
                let Some(set) = self.set_mut(key) else {
                    continue;
                };
                if set.state != RuleSetState::Running {
                    continue;
                }
                if let Some(script) = set.script.as_mut() {
                    script.note_event(&queued.event);
                }
                if !key.is_home() {
                    continue;
                }
                let matches: Vec<(usize, WorldEvent)> = set
                    .table
                    .iter()
                    .enumerate()
                    .filter_map(|(i, rule)| {
                        match_event(&rule.when, &rule_ev).map(|seen| (i, seen.event))
                    })
                    .collect();
                let name = key.name();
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
            for set in self.sets.values_mut().chain(self.copies.values_mut()) {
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

    fn flush_script(&mut self, key: &SetKey, tick_sec: f64, bridge: &dyn RulesWorldBridge) {
        let now_ms = self.now();
        let Some(set) = self.set_mut(key) else {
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
        if self.none() {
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
        for key in self.all_keys() {
            self.flush_script(&key, tick_sec, bridge);
            if let Some(set) = self.set_mut(&key) {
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
        for key in self.all_keys() {
            let fail_reason = {
                let Some(set) = self.set_mut(&key) else {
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
                            let ping_key = format!("p-{}-{}", script.gen, script.ping_seq);
                            script.post(&json!({ "t": "ping", "k": ping_key }));
                            script.ping = Some(PendingPing {
                                key: ping_key,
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
                self.log_by_key(&key, &format!("stopped: {reason}"));
                self.halt_key(&key, RuleSetState::Error, &reason, false, bridge);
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
                    shared: set.shared.then_some(true),
                })
                .collect(),
            friend: self.friend.clone(),
            copies: self
                .copies
                .values()
                .map(|copy| SavedCopy {
                    name: copy.name.clone(),
                    load: copy.load,
                    state: copy.state,
                    reason: copy.reason.clone(),
                    script: copy.source.clone().unwrap_or_default(),
                    first_vars: copy.first_vars.clone(),
                    vars: copy.vars.clone(),
                    log: copy.log.iter().cloned().collect(),
                    age_ms: now_ms - copy.loaded_ms,
                })
                .collect(),
        }
    }

    /// Restores saved rule sets and (if a peer is ready) running copies; malformed entries are skipped with a warning.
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
                set.shared = saved.shared == Some(true) && saved.kind == RuleSetKind::Script;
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
                    set.send_due = set.shared;
                    self.install(set, bridge)?;
                    let key = SetKey::Home(name.clone());
                    let _ = self.launch_script_key(&key, &source, true, false, bridge);
                }
                Ok(())
            })();
            if let Err(err) = res {
                log::warn!("rules: could not carry over {:?}: {err}", saved.name);
            }
        }
        // The peer kept running these meanwhile; restart our copy only if the peer is still connected.
        if bridge.peer_ready() {
            for saved in &snapshot.copies {
                if saved.state != RuleSetState::Running {
                    continue;
                }
                let res: Result<(), RuleError> = (|| {
                    let name = check_set_name(&Value::String(saved.name.clone()))?;
                    if saved.load == 0 {
                        return Err(RuleError::invalid("load: must be non-zero"));
                    }
                    let source = check_script(&Value::String(saved.script.clone()))?;
                    let vars_val = serde_json::to_value(&saved.vars)
                        .map_err(|e| RuleError::internal(e.to_string()))?;
                    let first_val = serde_json::to_value(&saved.first_vars)
                        .map_err(|e| RuleError::internal(e.to_string()))?;
                    let vars = parse_vars(Some(&vars_val), "vars")?;
                    let first_vars = parse_vars(Some(&first_val), "vars")?;
                    self.start_copy(&name, saved.load, source, vars, true, bridge)?;
                    let loaded_ms = self.now() - saved.age_ms;
                    if let Some(copy) = self.copies.get_mut(&name) {
                        copy.first_vars = first_vars;
                        let log_start = saved.log.len().saturating_sub(RULES_LOG_LINES);
                        copy.log = saved.log.iter().skip(log_start).cloned().collect();
                        copy.loaded_ms = loaded_ms;
                    }
                    Ok(())
                })();
                if let Err(err) = res {
                    log::warn!("rules: could not carry over the friend's {:?}: {err}", saved.name);
                }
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
        for set in self.sets.values_mut().chain(self.copies.values_mut()) {
            if let Some(mut script) = set.script.take() {
                script.close();
            }
        }
        self.sets.clear();
        self.copies.clear();
        self.incoming.clear();
        self.outbound_messages.clear();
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
