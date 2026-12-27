/**
 * Holds the rule sets of this page: loads and stops them, feeds them what happens in the world,
 * and carries out what they do through the same store calls the agent uses. Nothing a set does
 * may throw into the frame or hold it up.
 */
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import { utf8Length } from '../messages.ts';
import {
  WORLD_ID_PATTERN,
  WorldError,
  type EntityPatch,
  type EntitySpec,
  type PhysicsConfig,
  type WorldChange,
  type WorldEvent,
} from '../types.ts';
import { ScriptSet, WATCH_INTERVAL_MS } from './scriptSet.ts';
import { SAY_MAX_CHARS, checkEmit, checkSetName, matchEvent, parseRules, parseVars, runRule, type Rule, type RuleEvent, type RuleOp } from './tableRules.ts';
import {
  RULES_CALLS_PER_SEC,
  RULES_EVENT,
  RULES_LIST_LOG_LINES,
  RULES_LOG_LINES,
  RULES_LOG_LINE_CHARS,
  RULES_MAX_CASCADE,
  RULES_MAX_SETS,
  RULES_MAX_SOURCE_BYTES,
  RULES_TICK_HZ,
  type RuleSetInfo,
  type RuleSetKind,
  type RuleSetState,
  type RulesHost,
  type RulesHostOptions,
  type RulesLoadArgs,
  type RulesSnapshot,
  type Vars,
} from './types.ts';

const TICK_MS = 1000 / RULES_TICK_HZ;
/** Events worked through in one frame. A collapsing tower makes hundreds; more than this is a storm. */
const MAX_EVENTS_PER_FRAME = 500;
const NO_TAGS: readonly string[] = [];

type Pose = [pos: Vec3Tuple, rot: QuatTuple];

interface RuleSet {
  name: string;
  kind: RuleSetKind;
  state: RuleSetState;
  reason?: string;
  vars: Vars;
  /** As given, for a live update: rules are checked against the variables they were written for. */
  firstVars: Vars;
  rules?: unknown;
  source?: string;
  table: Rule[];
  /** Seconds until each `timer` rule, by rule index. */
  timers: Map<number, number>;
  startDue: boolean;
  script: ScriptSet | null;
  /** Where `reset` puts things: as they were when the set was loaded, or spawned by it. */
  poses: Map<string, Pose>;
  log: string[];
  lastLine: string;
  repeats: number;
  loadedMs: number;
  /** Calls in the current second, and how many were refused. */
  windowMs: number;
  calls: number;
  dropped: number;
}

interface QueuedEvent extends RuleEvent {
  /** How many rules, one triggering the next, led to it within this frame. */
  depth: number;
}

export function createRulesHost(options: RulesHostOptions): RulesHost {
  const { store } = options;
  const now = options.now ?? (() => performance.now());
  const sets = new Map<string, RuleSet>();
  let queue: QueuedEvent[] = [];
  /** Tags of entities removed since the queue was last worked through: a `leave` may still name them. */
  const goneTags = new Map<string, readonly string[]>();
  let friend: string[] = [];
  let friendHere = false;
  let announceDue = false;
  /** The set whose rule is running, and how deep in a cascade. */
  let acting: RuleSet | null = null;
  let depth = 0;
  let lastFrameMs = -1;
  let sinceTickMs = 0;
  let tickPhaseMs = 0;
  let watchTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const changed = (): void => options.onChange?.();

  // --- Per set ---

  function log(set: RuleSet, line: string): void {
    const short = line.length > RULES_LOG_LINE_CHARS ? `${line.slice(0, RULES_LOG_LINE_CHARS)}…` : line;
    const stamp = `[${((now() - set.loadedMs) / 1000).toFixed(1)}s] ${short}`;
    if (short === set.lastLine && set.log.length > 0) {
      // A rule that fails in every frame should not push out why it began.
      set.log[set.log.length - 1] = `${stamp} (×${++set.repeats})`;
      return;
    }
    set.lastLine = short;
    set.repeats = 1;
    set.log.push(stamp);
    if (set.log.length > RULES_LOG_LINES) set.log.shift();
  }

  /** Counts a store call. False if the set has made too many this second. */
  function spend(set: RuleSet): boolean {
    const nowMs = now();
    if (nowMs - set.windowMs >= 1000) {
      noteDropped(set);
      set.windowMs = nowMs;
      set.calls = 0;
    }
    if (set.calls >= RULES_CALLS_PER_SEC) {
      set.dropped++;
      return false;
    }
    set.calls++;
    return true;
  }

  function noteDropped(set: RuleSet): void {
    if (set.dropped === 0) return;
    log(set, `dropped ${set.dropped} calls: a set may make ${RULES_CALLS_PER_SEC} a second`);
    set.dropped = 0;
  }

  const LIMIT_MESSAGE = `more than ${RULES_CALLS_PER_SEC} calls in a second; this one was dropped`;

  function mustExist(id: unknown): string {
    if (typeof id !== 'string' || !store.get(id)) throw new WorldError('not_found', `there is no entity ${JSON.stringify(id)}`);
    return id;
  }

  /** What a rule or script asks for, done as an agent's call would be. Throws `WorldError`. */
  function perform(set: RuleSet, op: RuleOp, args: Record<string, unknown>): unknown {
    switch (op) {
      case 'spawn': {
        options.requireAssets?.(args.spec);
        const entity = store.spawn(args.spec as EntitySpec);
        if (set.kind === 'table') set.poses.set(entity.id, [[...entity.pos], [...entity.rot]]);
        return entity;
      }
      case 'update':
        options.requireAssets?.(args.patch);
        return store.update(String(args.id), args.patch as EntityPatch);
      case 'remove':
        if (!store.remove(mustExist(args.id))) throw new WorldError('not_found', `there is no entity ${JSON.stringify(args.id)}`);
        return true;
      case 'reset': {
        const id = mustExist(args.id);
        const pose = set.poses.get(id);
        if (!pose) throw new WorldError('not_found', `"${id}" was not there when the set was loaded, so it has no place to go back to; use update with a pos`);
        store.update(id, { pos: [...pose[0]], rot: [...pose[1]], linvel: [0, 0, 0], angvel: [0, 0, 0] });
        return true;
      }
      case 'physics':
        store.setPhysics(args.physics as PhysicsConfig);
        return store.physics;
      case 'say': {
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!text || text.length > SAY_MAX_CHARS) throw new WorldError('invalid', `say: must be text of 1 to ${SAY_MAX_CHARS} characters`);
        options.say(text);
        return true;
      }
      case 'emit':
        store.emit(checkEmit(args.event), true);
        return true;
      case 'play':
      case 'stop':
        store.emit({ name: op, id: mustExist(args.id) }, true);
        return true;
    }
  }

  /** An action of a table rule; `args` is what stands next to its name. */
  function actFromTable(set: RuleSet, op: RuleOp, args: unknown, where: string): void {
    // A rule before this one may have stopped the set, through whoever listens to the store.
    if (set.state !== 'running' || !spend(set)) return;
    const named: Record<string, unknown> =
      op === 'spawn' ? { spec: args }
      : op === 'update' ? (args as Record<string, unknown>)
      : op === 'physics' ? { physics: args }
      : op === 'say' ? { text: args }
      : op === 'emit' ? { event: args }
      : { id: args };
    try {
      perform(set, op, named);
    } catch (err) {
      log(set, `${where}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // --- Events ---

  const tagsOf = (id: string | undefined): readonly string[] =>
    id === undefined ? NO_TAGS : (store.get(id)?.tags ?? goneTags.get(id) ?? NO_TAGS);

  function onChange(change: WorldChange): void {
    if (change.kind === 'event' && change.event.name === RULES_EVENT) {
      if (change.remote) noteFriend(change.event);
      return;
    }
    // Joining replaced this side's world, and until then nothing sent from here arrived.
    if (change.kind === 'reset' && change.remote) announceDue = true;
    if (sets.size === 0) return;
    switch (change.kind) {
      case 'event':
        enqueue(change.event);
        return;
      case 'spawn':
      case 'update':
        goneTags.delete(change.entity.id);
        for (const set of sets.values()) {
          set.script?.noteEntity(change.entity.id, change.kind === 'spawn' || !!(change.patch.pos ?? change.patch.rot));
        }
        return;
      case 'remove':
        if (change.entity.tags) goneTags.set(change.entity.id, change.entity.tags);
        for (const set of sets.values()) set.script?.noteEntity(change.entity.id, true);
        return;
      case 'reset':
        for (const set of sets.values()) set.script?.noteCleared();
        return;
      case 'physics':
        for (const set of sets.values()) set.script?.notePhysics();
    }
  }

  function enqueue(event: WorldEvent): void {
    const next = acting ? depth + 1 : 0;
    if (next > RULES_MAX_CASCADE) {
      log(acting!, `"${event.name}" was not passed on: rules triggered each other more than ${RULES_MAX_CASCADE} deep in one frame`);
      return;
    }
    if (queue.length >= 2 * MAX_EVENTS_PER_FRAME) return; // Frames have stopped, or this is a storm.
    queue.push({ event, tags: tagsOf(event.id), otherTags: tagsOf(event.other), depth: next });
  }

  function run(set: RuleSet, index: number, event: WorldEvent | null, atDepth: number): void {
    acting = set;
    depth = atDepth;
    try {
      runRule(set.table[index], index, event, {
        vars: set.vars,
        act: (op, args, where) => actFromTable(set, op, args, where),
        log: (line) => log(set, line),
      });
    } catch (err) {
      // Not expected, and no reason to take the frame down.
      log(set, `rules[${index}]: ${err instanceof Error ? err.message : String(err)}`);
      console.error('[rules]', err);
    } finally {
      acting = null;
      depth = 0;
    }
  }

  function runEvents(): void {
    if (queue.length === 0) {
      if (goneTags.size > 0) goneTags.clear();
      return;
    }
    // Rules add to the queue while it is worked through.
    let at = 0;
    for (; at < queue.length && at < MAX_EVENTS_PER_FRAME; at++) {
      const e = queue[at];
      for (const set of sets.values()) {
        if (set.state !== 'running') continue;
        set.script?.noteEvent(e.event);
        for (let i = 0; i < set.table.length && set.state === 'running'; i++) {
          const seen = matchEvent(set.table[i].when, e);
          if (seen) run(set, i, seen.event, e.depth);
        }
      }
    }
    if (at < queue.length) {
      const lost = queue.length - at;
      for (const set of sets.values()) if (set.state === 'running') log(set, `missed ${lost} events: too many in one frame`);
    }
    queue = [];
    goneTags.clear();
  }

  function runTimers(set: RuleSet, dtSec: number): void {
    for (const [index, left] of set.timers) {
      const every = set.table[index].when.every_s!;
      let next = left - dtSec;
      if (next <= 0) {
        run(set, index, null, 0);
        // On time on average, without catching up after a pause.
        next = next > -every ? next + every : every;
      }
      if (set.state === 'running') set.timers.set(index, next);
    }
  }

  // --- The friend's side ---

  function announce(name: string, on: boolean): void {
    try {
      store.emit({ name: RULES_EVENT, data: { name, on } }, true);
    } catch (err) {
      console.warn('[rules] Could not tell the friend:', err);
    }
  }

  /** Only names, only for show: checked like anything else from the other side. */
  function noteFriend({ data }: WorldEvent): void {
    if (typeof data?.name !== 'string' || !WORLD_ID_PATTERN.test(data.name) || typeof data.on !== 'boolean') return;
    const { name, on } = data;
    if (friend.includes(name) === on) return;
    if (on && friend.length >= RULES_MAX_SETS) return;
    friend = on ? [...friend, name] : friend.filter((n) => n !== name);
    changed();
  }

  function followFriend(): void {
    const here = options.peerReady();
    if (here !== friendHere) {
      friendHere = here;
      if (here) announceDue = true;
      else if (friend.length > 0) {
        friend = [];
        changed();
      }
    }
    if (!announceDue || !here) return;
    announceDue = false;
    for (const set of sets.values()) if (set.state === 'running') announce(set.name, true);
  }

  // --- Coming and going ---

  function make(name: string, kind: RuleSetKind, vars: Vars): RuleSet {
    return {
      name, kind, state: 'running', vars, firstVars: new Map(vars), table: [], timers: new Map(), startDue: false, script: null,
      poses: new Map(), log: [], lastLine: '', repeats: 0, loadedMs: now(), windowMs: -Infinity, calls: 0, dropped: 0,
    };
  }

  /** Starts a table, whose rules have been checked. */
  function begin(set: RuleSet, table: Rule[], resumed: boolean): void {
    set.table = table;
    table.forEach(({ when }, i) => {
      if (when.event === 'timer') set.timers.set(i, when.every_s!);
    });
    set.startDue = !resumed;
  }

  /** Starts a script. The promise settles when it runs, or rejects with why it does not. */
  function launch(set: RuleSet, source: string, resumed: boolean): Promise<RuleSetInfo> {
    return new Promise((resolve, reject) => {
      launching.set(set, reject);
      const start = (): ScriptSet => new ScriptSet({
        store,
        source,
        vars: set.vars,
        resumed,
        createSandbox: options.createSandbox,
        players: options.players,
        drive: options.drive,
        act: (op, args) => {
          if (!spend(set)) throw new WorldError('limit', LIMIT_MESSAGE);
          return perform(set, op, args);
        },
        log: (line) => log(set, line),
        onReady: () => {
          launching.delete(set);
          resolve(describe(set));
        },
        onFailed: (reason) => {
          log(set, `stopped: ${reason}`);
          halt(set, 'error', reason);
        },
      });
      try {
        set.script = start();
      } catch (err) {
        halt(set, 'error', `the sandbox could not be made: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      watchTimer ??= setInterval(watch, WATCH_INTERVAL_MS);
    });
  }

  /** Scripts that have not said yet that they run, with what tells their loader otherwise. */
  const launching = new Map<RuleSet, (err: WorldError) => void>();

  function watch(): void {
    const nowMs = now();
    let any = false;
    for (const set of [...sets.values()]) {
      if (set.state !== 'running' || !set.script) continue;
      any = true;
      set.script.watch(nowMs);
    }
    if (any || watchTimer === null) return;
    clearInterval(watchTimer);
    watchTimer = null;
  }

  /** Ends a set that runs and says so to everyone who should know. */
  function halt(set: RuleSet, state: 'stopped' | 'error', reason: string): void {
    if (set.state !== 'running') return;
    set.state = state;
    set.reason = reason;
    set.script?.close();
    set.script = null;
    set.timers.clear();
    const refuse = launching.get(set);
    launching.delete(set);
    refuse?.(new WorldError('invalid', `the script does not run: ${reason}`));
    announce(set.name, false);
    changed();
  }

  function describe(set: RuleSet): RuleSetInfo {
    return {
      name: set.name,
      kind: set.kind,
      state: set.state,
      ...(set.reason === undefined ? {} : { reason: set.reason }),
      vars: Object.fromEntries(set.vars),
      log: set.log.slice(-RULES_LIST_LOG_LINES),
    };
  }

  function rememberPoses(set: RuleSet): void {
    for (const { id, pos, rot } of store.entities()) set.poses.set(id, [[...pos], [...rot]]);
  }

  /** Puts a set in its place: over one of the same name, or over a dead one if there is no room. */
  function install(set: RuleSet): void {
    const old = sets.get(set.name);
    if (old) {
      halt(old, 'stopped', 'replaced by a new version');
      sets.delete(set.name);
    } else if (sets.size >= RULES_MAX_SETS) {
      const dead = [...sets.values()].find((s) => s.state !== 'running');
      if (!dead) {
        throw new WorldError('limit', `there are ${RULES_MAX_SETS} rule sets running (${[...sets.keys()].join(', ')}); unload one first`);
      }
      sets.delete(dead.name);
    }
    sets.set(set.name, set);
  }

  function load(args: RulesLoadArgs): RuleSetInfo | Promise<RuleSetInfo> {
    // All of it is checked before the old set of that name goes.
    const name = checkSetName(args.name);
    if ((args.rules === undefined) === (args.script === undefined)) {
      throw new WorldError('invalid', 'give either "rules" (a table) or "script" (JavaScript), not both');
    }
    const vars = parseVars(args.vars);
    if (args.script !== undefined) {
      const source = checkScript(args.script);
      const set = make(name, 'script', vars);
      set.source = source;
      install(set);
      const running = launch(set, source, false);
      announce(name, true);
      changed();
      return running;
    }
    const table = parseRules(args.rules, vars);
    for (const [i, rule] of table.entries()) {
      for (const [k, action] of rule.actions.entries()) {
        if (action.kind === 'reset' && !action.templated && !store.get(action.args as string) && !spawnsIt(table, action.args as string)) {
          throw new WorldError('not_found', `rules[${i}].do[${k}].reset: there is no entity ${JSON.stringify(action.args)}; spawn it before you load the rules, so that they know its place`);
        }
      }
    }
    const set = make(name, 'table', vars);
    set.rules = structuredClone(args.rules);
    install(set);
    rememberPoses(set);
    begin(set, table, false);
    announce(name, true);
    changed();
    return describe(set);
  }

  const unsubscribe = store.subscribe(onChange);

  return {
    load,

    unload(name) {
      const set = sets.get(name);
      if (!set) return false;
      halt(set, 'stopped', 'unloaded');
      sets.delete(name);
      changed();
      return true;
    },

    stop(name) {
      const set = sets.get(name);
      if (!set || set.state !== 'running') return;
      log(set, 'stopped by the player');
      halt(set, 'stopped', 'stopped by the player');
    },

    list: () => [...sets.values()].map(describe),
    friendSets: () => friend,

    update(nowMs) {
      if (disposed) return;
      followFriend();
      if (sets.size === 0) {
        lastFrameMs = -1;
        return;
      }
      const dtMs = lastFrameMs < 0 ? 0 : Math.max(0, nowMs - lastFrameMs);
      lastFrameMs = nowMs;
      for (const set of sets.values()) {
        if (set.state !== 'running' || set.kind !== 'table') continue;
        if (set.startDue) {
          set.startDue = false;
          set.table.forEach((rule, i) => {
            if (rule.when.event === 'start' && set.state === 'running') run(set, i, null, 0);
          });
        }
        if (set.timers.size > 0) runTimers(set, dtMs / 1000);
      }
      runEvents();
      sinceTickMs += dtMs;
      let tickSec = 0;
      tickPhaseMs += dtMs;
      if (tickPhaseMs >= TICK_MS) {
        // What is left over counts towards the next one, or 72 frames a second would give 24 ticks.
        tickPhaseMs %= TICK_MS;
        tickSec = sinceTickMs / 1000;
        sinceTickMs = 0;
      }
      for (const set of sets.values()) {
        if (set.state === 'running') set.script?.flush(tickSec);
        if (set.dropped > 0 && now() - set.windowMs >= 1000) noteDropped(set);
      }
    },

    snapshot: () => ({
      sets: [...sets.values()].map((set) => ({
        name: set.name,
        kind: set.kind,
        state: set.state,
        ...(set.reason === undefined ? {} : { reason: set.reason }),
        ...(set.rules === undefined ? {} : { rules: set.rules }),
        ...(set.source === undefined ? {} : { script: set.source }),
        first_vars: Object.fromEntries(set.firstVars),
        vars: Object.fromEntries(set.vars),
        poses: [...set.poses].map(([id, [pos, rot]]) => [id, pos, rot] as [string, Vec3Tuple, QuatTuple]),
        log: [...set.log],
        age_ms: now() - set.loadedMs,
      })),
      friend: [...friend],
    }),

    restore(snapshot: RulesSnapshot) {
      friend = snapshot.friend.slice(0, RULES_MAX_SETS);
      for (const saved of snapshot.sets) {
        try {
          const set = make(checkSetName(saved.name), saved.kind, parseVars(saved.vars));
          set.firstVars = parseVars(saved.first_vars);
          set.log = saved.log.slice(-RULES_LOG_LINES);
          set.loadedMs = now() - saved.age_ms;
          set.poses = new Map(saved.poses.map(([id, pos, rot]) => [id, [pos, rot]]));
          set.rules = saved.rules;
          set.source = saved.script;
          const table = saved.kind === 'table' && saved.state === 'running' ? parseRules(saved.rules, set.firstVars) : [];
          install(set);
          if (saved.state !== 'running') {
            set.state = saved.state;
            set.reason = saved.reason;
          } else if (saved.kind === 'table') {
            begin(set, table, true);
          } else {
            // Nobody waits for it: what goes wrong is in its state and log.
            launch(set, checkScript(saved.script), true).catch(() => undefined);
          }
        } catch (err) {
          console.warn(`[rules] Could not carry over "${saved.name}":`, err);
        }
      }
      announceDue = true;
      changed();
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      if (watchTimer !== null) clearInterval(watchTimer);
      watchTimer = null;
      for (const refuse of launching.values()) refuse(new WorldError('invalid', 'the page is closing or was updated'));
      launching.clear();
      for (const set of sets.values()) set.script?.close();
      sets.clear();
      queue = [];
    },
  };
}

function spawnsIt(table: Rule[], id: string): boolean {
  return table.some((rule) => rule.actions.some((a) => a.kind === 'spawn' && (a.templated || (a.args as EntitySpec).id === id)));
}

function checkScript(v: unknown): string {
  if (typeof v !== 'string' || v.trim() === '') throw new WorldError('invalid', 'script: must be JavaScript as text');
  const bytes = utf8Length(v);
  if (bytes > RULES_MAX_SOURCE_BYTES) {
    throw new WorldError('limit', `script is ${bytes} bytes; at most ${RULES_MAX_SOURCE_BYTES} are allowed`);
  }
  return v;
}
