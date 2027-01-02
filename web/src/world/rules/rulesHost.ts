/**
 * Holds the rule sets of this page: loads and stops them, feeds them what happens in the world,
 * and carries out what they do through the same store calls the agent uses. Nothing a set does
 * may throw into the frame or hold it up.
 *
 * A script loaded as shared has its home here and a copy on the friend's page. The copies this page
 * runs of the friend's shared scripts are kept apart from its own sets (`copies`): the local agent
 * neither lists nor replaces them, and a set of its own may have the same name.
 */
import type { MessageSource } from '../../ui/nearMessages.ts';
import type { OpCaller } from '../../agents/body/agentBodies.ts';
import { createPartJoiner } from '../parts.ts';
import { poseNow, poseOf, type SetPose } from '../sets.ts';
import { receiveWorldMessage, utf8Length } from '../messages.ts';
import {
  WORLD_ID_PATTERN,
  WORLD_MAX_PARAM_CHARS,
  WorldError,
  type EntityPatch,
  type EntitySpec,
  type PhysicsConfig,
  type WorldChange,
  type WorldEvent,
  type WorldScriptMessage,
} from '../types.ts';
import { WATCH_INTERVAL_MS, createPageWatch, describeStall } from './pageWatch.ts';
import { noteRest, readMade, readRest, savedMade, savedRest, standing, toRest, type Resumable } from './resumed.ts';
import { PUPPET_OPS, ScriptSet, WAKE_MAX_CHARS, WAKE_OP, type PuppetOp } from './scriptSet.ts';
import { createSetWindows } from './setWindows.ts';
import { packScript, unpackScript } from './sharedScript.ts';
import { SAY_MAX_CHARS, checkEmit, checkSetName, matchEvent, parseRules, parseVars, runRule, type Rule, type RuleEvent, type RuleOp } from './tableRules.ts';
import { sideOfPeer, type PlayerSide } from '../../ui/guest.ts';
import {
  RULES_CALLS_PER_SEC,
  RULES_COPY_EVENT,
  RULES_EVENT,
  RULES_LIST_LOG_LINES,
  RULES_LOG_LINES,
  RULES_LOG_LINE_CHARS,
  RULES_MAX_CASCADE,
  RULES_MAX_SETS,
  RULES_MAX_SOURCE_BYTES,
  RULES_STALL_RESTART_EVERY_MS,
  RULES_TICK_HZ,
  MANY_OPS,
  RULES_MAX_MANY,
  WINDOW_OPS,
  type ManyOp,
  type FriendCopyState,
  type RuleSetInfo,
  type RuleSetKind,
  type RuleSetState,
  type RulesHost,
  type RulesHostOptions,
  type RulesLoadArgs,
  type RulesSnapshot,
  type Vars,
  type WindowOp,
} from './types.ts';

const TICK_MS = 1000 / RULES_TICK_HZ;
/** Events worked through in one frame. A collapsing tower makes hundreds; more than this is a storm. */
const MAX_EVENTS_PER_FRAME = 500;
const NO_TAGS: readonly string[] = [];
/** Scripts that stop answering within this long of each other did so together: what they share was slow. */
const TOGETHER_MS = 5000;

type SavedPose = RulesSnapshot['sets'][number]['poses'][number];

interface RuleSet extends Resumable {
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
  /** The player who last pressed, took or let go of something while it ran (`noteActor`). */
  actor?: PlayerSide;
  /** Where `reset` puts things: as they were when the set was loaded, or spawned by it. A set moved since takes them along. */
  poses: Map<string, SetPose>;
  log: string[];
  lastLine: string;
  repeats: number;
  loadedMs: number;
  /** Calls in the current second, and how many were refused. */
  windowMs: number;
  calls: number;
  dropped: number;
  /** A script whose copy the friend's page runs too. */
  shared: boolean;
  /** Loaded by this page's agent. False for the copy of a friend's shared script. */
  home: boolean;
  /** The agent of this page that loaded it, whose yeses its puppet ops need; without one, a player did, or it is a copy of the friend's. */
  by?: OpCaller | undefined;
  /** Which sending of the script the copy belongs to; 0 before the first. */
  load: number;
  /** At home: the friend's page has yet to be sent the script. */
  sendDue: boolean;
  friendCopy: FriendCopyState;
  /** It stopped with an error and was started once more after a reload of the page: a second error stays. */
  retried: boolean;
  /** When the watchdog stopped it and it has not been started again since; -1: it did not. */
  unansweredMs: number;
  /** When it was last started again because the page had stalled; -1: never. */
  stallRestartMs: number;
}

interface QueuedEvent extends RuleEvent {
  /** How many rules, one triggering the next, led to it within this frame. */
  depth: number;
}

export function createRulesHost(options: RulesHostOptions): RulesHost {
  const { store } = options;
  const now = options.now ?? (() => performance.now());
  const sets = new Map<string, RuleSet>();
  const windows = createSetWindows<RuleSet>(options.window, now);
  /** Copies of the friend's shared scripts, by name. A name here and in `sets` are two different sets. */
  const copies = new Map<string, RuleSet>();
  /** Parts of the friend's shared scripts, by name, until the last one has come. */
  const incoming = createPartJoiner(RULES_MAX_SETS);
  /** Not from 1: a copy that outlived a reload of its home must not be taken for one of the new page's. */
  let nextLoad = 1 + Math.floor(Math.random() * 1e9);
  function* all(): IterableIterator<RuleSet> {
    yield* sets.values();
    yield* copies.values();
  }
  const none = (): boolean => sets.size === 0 && copies.size === 0;
  let queue: QueuedEvent[] = [];
  /** Tags of entities removed since the queue was last worked through: a `leave` may still name them. */
  const goneTags = new Map<string, readonly string[]>();
  let friend: string[] = [];
  let friendHere = false;
  let announceDue = false;
  /** The set whose rule is running, and how deep in a cascade. */
  let acting: RuleSet | null = null;
  /** The thing the event that rule answers is about. */
  let actingOn: string | undefined;
  let depth = 0;
  let lastFrameMs = -1;
  let sinceTickMs = 0;
  let tickPhaseMs = 0;
  let watchTimer: ReturnType<typeof setInterval> | null = null;
  const pageWatch = createPageWatch({ createControl: options.createControl, hidden: options.hidden });
  /** Scripts started again in this look of the watchdog, with why: the player is told once for all of them. */
  let revived: { names: string[]; why: string } | null = null;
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

  /**
   * Where a set's words come from, so that only a player near it is told: what the script named, else what the
   * event it is answering was about, else the set's own things. Undefined: it has nothing in the room.
   */
  function saidAbout(set: RuleSet, at: unknown, about: unknown): MessageSource | undefined {
    const tag = `g-${set.name}`;
    const own = [...store.entities()].filter((e) => set.made.has(e.id) || e.tags?.includes(tag)).map((e) => e.id);
    const named = [at, about].find((id): id is string => typeof id === 'string' && !!store.get(id));
    if (named !== undefined) return { things: [named], mine: own.length > 0 ? own : [named] };
    return own.length > 0 ? { things: own } : undefined;
  }

  /** What a rule or script asks for, done as an agent's call would be. Throws `WorldError`. */
  function perform(set: RuleSet, op: RuleOp, args: Record<string, unknown>): unknown {
    switch (op) {
      case 'spawn': {
        // One that starts over builds its things again: they are there, as they were left.
        const there = standing(set, args.spec, store);
        if (there) return there;
        options.requireAssets?.(args.spec);
        const entity = store.spawn(args.spec as EntitySpec);
        set.made.add(entity.id);
        if (set.kind === 'table') set.poses.set(entity.id, poseOf(entity, store));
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
        store.update(id, { ...poseNow(pose, store), linvel: [0, 0, 0], angvel: [0, 0, 0] });
        return true;
      }
      case 'physics':
        store.setPhysics(args.physics as PhysicsConfig);
        return store.physics;
      case 'say': {
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!text || text.length > SAY_MAX_CHARS) throw new WorldError('invalid', `say: must be text of 1 to ${SAY_MAX_CHARS} characters`);
        options.say(text, saidAbout(set, args.at, args.about ?? actingOn));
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

  /** One call for many things. At the first that is refused it ends; those before it stay done. */
  function many(set: RuleSet, op: ManyOp, args: Record<string, unknown>): number {
    const what = op === 'spawn_many' ? args.specs : args.ids;
    if (!Array.isArray(what) || what.length > RULES_MAX_MANY) throw new WorldError('invalid', `${op}: needs a list of at most ${RULES_MAX_MANY}`);
    for (const one of what) perform(set, op === 'spawn_many' ? 'spawn' : 'remove', op === 'spawn_many' ? { spec: one } : { id: one });
    return what.length;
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

  /** A button pressed or a thing taken or let go: what a set does next is signed by that player. A puppet is none. */
  function noteActor({ peer_id, data }: WorldEvent): void {
    if (peer_id === undefined || data?.puppet !== undefined) return;
    for (const set of all()) set.actor = sideOfPeer(peer_id, store.localPeerId);
  }

  function onChange(change: WorldChange): void {
    if (change.kind === 'event' && change.event.name === RULES_EVENT) {
      if (change.remote) noteFriend(change.event);
      return;
    }
    // Scripts hear this one too: a home copy may want to know that the other one runs.
    if (change.kind === 'event' && change.event.name === RULES_COPY_EVENT && change.remote) noteCopy(change.event);
    // Joining replaced this side's world, and until then nothing sent from here arrived.
    if (change.kind === 'reset' && change.remote) announceDue = true;
    if (none()) return;
    switch (change.kind) {
      case 'event':
        noteActor(change.event);
        enqueue(change.event);
        return;
      case 'spawn':
      case 'update':
        goneTags.delete(change.entity.id);
        for (const set of all()) {
          set.script?.noteEntity(change.entity.id, change.kind === 'spawn' || !!(change.patch.pos ?? change.patch.rot));
        }
        return;
      case 'remove':
        if (change.entity.tags) goneTags.set(change.entity.id, change.entity.tags);
        for (const set of all()) {
          set.script?.noteEntity(change.entity.id, true);
          // Another thing under that id later rests where it is made.
          set.rest.delete(change.entity.id);
        }
        return;
      case 'reset':
        for (const set of all()) set.script?.noteCleared();
        return;
      case 'physics':
        for (const set of all()) set.script?.notePhysics();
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
    actingOn = event?.id;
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
      actingOn = undefined;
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
      for (const set of all()) {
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
      for (const set of all()) if (set.state === 'running') log(set, `missed ${lost} events: too many in one frame`);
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
      if (here) {
        announceDue = true;
        for (const set of sets.values()) set.sendDue = set.shared && set.state === 'running';
      } else {
        // Their sets are gone with them, and so is what they ran of ours.
        incoming.clear();
        for (const copy of copies.values()) halt(copy, 'stopped', 'the friend left', true);
        for (const set of sets.values()) set.friendCopy = 'none';
        if (friend.length > 0 || copies.size > 0) {
          friend = [];
          copies.clear();
          changed();
        }
      }
    }
    if (here) for (const set of sets.values()) if (set.sendDue) sendScript(set);
    if (!announceDue || !here) return;
    announceDue = false;
    for (const set of sets.values()) if (set.state === 'running') announce(set.name, true);
  }

  // --- Shared scripts: at their home ---

  /** Gives the friend's page the script, from its start: a copy it has of an earlier sending ends. */
  function sendScript(set: RuleSet): void {
    set.sendDue = false;
    if (!options.send || set.state !== 'running' || set.source === undefined) return;
    set.load = nextLoad++;
    set.friendCopy = 'none';
    try {
      for (const message of packScript(set.name, set.load, set.source, Object.fromEntries(set.firstVars))) options.send(message);
    } catch (err) {
      log(set, `could not be shared: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The friend's page says what became of its copy. Checked like anything else from the other side. */
  function noteCopy({ data }: WorldEvent): void {
    if (typeof data?.name !== 'string' || typeof data.on !== 'boolean') return;
    const set = sets.get(data.name);
    if (!set?.shared || set.state !== 'running' || set.load === 0 || data.load !== set.load) return;
    const next: FriendCopyState = data.on ? 'running' : 'stopped';
    if (next === set.friendCopy) return;
    set.friendCopy = next;
    log(set, data.on ? 'the copy on the friend\'s page runs' : `the copy on the friend's page stopped${typeof data.reason === 'string' ? `: ${data.reason}` : ''}`);
    changed();
  }

  // --- Shared scripts: the friend's, of which this page runs a copy ---

  function tellHome(copy: RuleSet, on: boolean): void {
    const data: NonNullable<WorldEvent['data']> = { name: copy.name, load: copy.load, on };
    if (!on && copy.reason !== undefined) data.reason = [...copy.reason].slice(0, WORLD_MAX_PARAM_CHARS).join('');
    try {
      store.emit({ name: RULES_COPY_EVENT, data }, true);
    } catch (err) {
      console.warn('[rules] Could not tell the friend:', err);
    }
  }

  /** The home side ended or replaced it: nothing is left of it here, and nothing is said. */
  function endCopy(name: string): void {
    const copy = copies.get(name);
    if (!copy) return;
    halt(copy, 'stopped', 'ended by the friend\'s side', true);
    copies.delete(name);
    changed();
  }

  function onPart(m: Extract<WorldScriptMessage, { type: 'world_script' }>): void {
    const payload = incoming.add(m.name, m.load, m);
    if (payload === null) return;
    // Whatever becomes of the new one, the home side no longer runs the old.
    endCopy(m.name);
    try {
      const { script, vars } = unpackScript(payload);
      startCopy(m.name, m.load, checkScript(script), parseVars(vars), false);
    } catch (err) {
      console.warn(`[rules] Dropped the friend's shared script "${m.name}":`, err instanceof Error ? err.message : err);
    }
  }

  function startCopy(name: string, load: number, source: string, vars: Vars, resumed: boolean): RuleSet {
    if (copies.size >= RULES_MAX_SETS) {
      const dead = [...copies.values()].find((s) => s.state !== 'running');
      if (!dead) throw new WorldError('limit', `${RULES_MAX_SETS} of the friend's shared scripts run here already`);
      copies.delete(dead.name);
    }
    const copy = make(name, 'script', vars);
    copy.shared = true;
    copy.home = false;
    copy.load = load;
    copy.source = source;
    copies.set(name, copy);
    // Nobody waits for it: what goes wrong is in its state, and the home side is told.
    launch(copy, source, resumed).then(() => copy.state === 'running' && tellHome(copy, true), () => undefined);
    changed();
    return copy;
  }

  // --- Coming and going ---

  function make(name: string, kind: RuleSetKind, vars: Vars): RuleSet {
    return {
      name, kind, state: 'running', vars, firstVars: new Map(vars), table: [], timers: new Map(), startDue: false, script: null,
      poses: new Map(), made: new Set(), before: new Set(), rest: new Map(), log: [], lastLine: '', repeats: 0, loadedMs: now(), windowMs: -Infinity, calls: 0, dropped: 0,
      shared: false, home: true, load: 0, sendDue: false, friendCopy: 'none', retried: false, unansweredMs: -1, stallRestartMs: -1,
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
        shared: set.shared,
        home: set.home,
        createSandbox: options.createSandbox,
        players: options.players,
        drive: (id, pos, rot, agoMs) => {
          const moved = options.drive(id, pos, rot, agoMs);
          // Shown a little behind: it still stands where it stood before this first move.
          // Written down at once, once for each thing: a page that goes without saying so (the browser closed, the
          // headset asleep) leaves the thing in the middle of its way, and its script would start from there.
          if (moved && noteRest(set, id, store)) changed();
          return moved;
        },
        act: (op, args) => {
          if (!spend(set)) throw new WorldError('limit', LIMIT_MESSAGE);
          if (op === WAKE_OP) {
            if (!options.wake) throw new WorldError('unavailable', 'this page wakes no agents');
            const text = typeof args.text === 'string' ? args.text.trim() : '';
            if (!text || text.length > WAKE_MAX_CHARS) throw new WorldError('invalid', `wake: the text must be 1 to ${WAKE_MAX_CHARS} characters`);
            if (typeof args.puppet !== 'string') throw new WorldError('invalid', 'wake: name the puppet that is the agent\'s body');
            return options.wake(set.name, args.puppet, text, set.actor);
          }
          if ((PUPPET_OPS as readonly string[]).includes(op)) {
            if (!options.puppet) throw new WorldError('unavailable', 'this page has no puppets');
            return options.puppet(op as PuppetOp, args, set.by);
          }
          if ((WINDOW_OPS as readonly string[]).includes(op)) return windows.act(set, op as WindowOp, args);
          if ((MANY_OPS as readonly string[]).includes(op)) return many(set, op as ManyOp, args);
          return perform(set, op as RuleOp, args);
        },
        log: (line) => log(set, line),
        onReady: () => {
          launching.delete(set);
          resolve(describe(set));
        },
        onFailed: (reason, unanswered) => {
          if (unanswered) return onUnanswered(set, reason, unanswered.ran);
          log(set, `stopped: ${reason}`);
          halt(set, 'error', reason);
          // Nobody asked for this start, so nobody is waiting to be told: the player reads it.
          if (set.retried) options.say(`${set.name} was started again after the page reloaded, and stopped again: ${reason}`);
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

  /** Starts a script over that ran in the page or build before. Nobody waits for it: what goes wrong is in its state and log. */
  function resume(set: RuleSet, source: string): void {
    toRest(set, store);
    launch(set, source, true).catch(() => undefined);
  }

  /** Scripts that have not said yet that they run, with what tells their loader otherwise. */
  const launching = new Map<RuleSet, (err: WorldError) => void>();

  function watch(): void {
    const { creditMs, timerMs } = pageWatch.look(now());
    let any = false;
    for (const set of [...all()]) {
      if (set.state !== 'running' || !set.script) continue;
      any = true;
      set.script.watch(creditMs, timerMs);
    }
    if (revived) {
      const { names, why } = revived;
      revived = null;
      options.say(`${names.join(', ')} ${names.length > 1 ? 'were' : 'was'} started again: ${why}.`);
    }
    if (any || watchTimer === null) return;
    clearInterval(watchTimer);
    watchTimer = null;
    pageWatch.rest();
  }

  // --- A script that did not answer: its own loop, or a page that stalled? ---

  const mayRevive = (set: RuleSet, nowMs: number): boolean =>
    set.source !== undefined && (set.stallRestartMs < 0 || nowMs - set.stallRestartMs >= RULES_STALL_RESTART_EVERY_MS);

  /**
   * The watchdog gave a script up. That is a suspicion: where the page itself stalled just before, or other scripts
   * stopped answering at the same moment, the script is started again, once, and the player is told. One that had
   * its second start within the last minute, or that stops with nothing else slow, stays stopped with its error.
   */
  function onUnanswered(set: RuleSet, reason: string, ran: boolean): void {
    const nowMs = now();
    const stall = pageWatch.recent(nowMs);
    const others = [...all()].filter((s) => s !== set && s.state === 'error' && s.unansweredMs >= 0 && nowMs - s.unansweredMs <= TOGETHER_MS);
    const why = stall ? describeStall(stall) : others.length > 0 ? `${[set, ...others].length} scripts stopped answering at the same moment, as when the page or the computer is slow` : null;
    // One that never got going has a loader waiting to be told, and nothing of a run to lose.
    if (why === null || !ran || !mayRevive(set, nowMs)) {
      const told = why === null ? reason
        : !ran ? `${reason}; ${why}, which may be why`
        : `${reason}; ${why}, but it had been started again for that less than ${RULES_STALL_RESTART_EVERY_MS / 1000} s before, so it was left stopped`;
      log(set, `stopped: ${told}`);
      set.unansweredMs = nowMs;
      halt(set, 'error', told);
      if (set.retried) options.say(`${set.name} was started again after the page reloaded, and stopped again: ${told}`);
      return;
    }
    halt(set, 'error', reason);
    for (const again of [set, ...others.filter((s) => mayRevive(s, nowMs))]) revive(again, why, nowMs);
  }

  /** Starts a script that the watchdog stopped once more, with its variables as they are and told `resumed`. */
  function revive(set: RuleSet, why: string, nowMs: number): void {
    set.state = 'running';
    delete set.reason;
    set.unansweredMs = -1;
    set.stallRestartMs = nowMs;
    log(set, `it did not answer, but ${why}: started again`);
    const started = launch(set, set.source!, true);
    if (set.home) {
      started.catch(() => undefined);
      announce(set.name, true);
      set.sendDue = set.shared;
    } else {
      started.then(() => set.state === 'running' && tellHome(set, true), () => undefined);
    }
    (revived ??= { names: [], why }).names.push(set.name);
    changed();
  }

  /**
   * Ends a set that runs and says so to everyone who should know: of a set of this page the friend's
   * side, which ends its copy; of a copy its home, unless `quiet` (the home side ended it itself).
   */
  function halt(set: RuleSet, state: 'stopped' | 'error', reason: string, quiet = false): void {
    if (set.state !== 'running') return;
    set.state = state;
    set.reason = reason;
    set.script?.close();
    set.script = null;
    windows.end(set);
    set.timers.clear();
    const refuse = launching.get(set);
    launching.delete(set);
    refuse?.(new WorldError('invalid', `the script does not run: ${reason}`));
    if (!set.home) {
      if (!quiet) tellHome(set, false);
    } else {
      announce(set.name, false);
      set.sendDue = false;
      if (set.shared && set.load !== 0 && options.peerReady()) options.send?.({ type: 'world_script_end', name: set.name });
    }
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
      ...(set.shared && set.home ? { shared: true as const, friend_copy: set.friendCopy } : {}),
    };
  }

  function rememberPoses(set: RuleSet): void {
    for (const entity of store.entities()) set.poses.set(entity.id, poseOf(entity, store));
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
    if (args.shared !== undefined && typeof args.shared !== 'boolean') throw new WorldError('invalid', 'shared: must be true or false');
    if (args.shared === true && args.script === undefined) {
      throw new WorldError('invalid', 'shared: only a script can be shared; a table of rules runs on your player\'s page alone');
    }
    if (args.script !== undefined) {
      const source = checkScript(args.script);
      // Refused now rather than left unshared without a word.
      if (args.shared === true) packScript(name, 1, source, Object.fromEntries(vars));
      const set = make(name, 'script', vars);
      set.by = loadedBy(args);
      set.source = source;
      set.shared = args.shared === true;
      // Sent from `update`, like the names: by then a friend who is just arriving can take it.
      set.sendDue = set.shared;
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
    pageStalls: () => pageWatch.list(now()),
    friendSets: () => friend,
    copies: () => [...copies.values()].map(describe),

    stopCopy(name) {
      const copy = copies.get(name);
      if (!copy || copy.state !== 'running') return;
      log(copy, 'stopped by the player');
      halt(copy, 'stopped', 'stopped by the player');
    },

    handleMessage(message) {
      const type = (message as { type?: unknown } | null)?.type;
      if (type !== 'world_script' && type !== 'world_script_end') return false;
      if (disposed) return true;
      receiveWorldMessage<WorldScriptMessage>(message, (m) => {
        if (m.type === 'world_script') {
          onPart(m);
        } else {
          incoming.drop(m.name);
          endCopy(m.name);
        }
      });
      return true;
    },

    update(nowMs) {
      if (disposed) return;
      followFriend();
      if (none()) {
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
      for (const set of all()) {
        if (set.state === 'running') set.script?.flush(tickSec, nowMs);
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
        poses: [...set.poses].map(([id, { pos, rot, anchor }]) => (anchor ? [id, pos, rot, anchor] : [id, pos, rot]) as SavedPose),
        made: savedMade(set),
        rest: savedRest(set),
        log: [...set.log],
        age_ms: now() - set.loadedMs,
        ...(set.shared ? { shared: true } : {}),
        ...(set.by ? { by: set.by } : {}),
        ...(set.retried ? { retried: true } : {}),
      })),
      friend: [...friend],
      copies: [...copies.values()].map((copy) => ({
        name: copy.name,
        load: copy.load,
        state: copy.state,
        ...(copy.reason === undefined ? {} : { reason: copy.reason }),
        script: copy.source ?? '',
        first_vars: Object.fromEntries(copy.firstVars),
        vars: Object.fromEntries(copy.vars),
        log: [...copy.log],
        age_ms: now() - copy.loadedMs,
      })),
    }),

    restore(snapshot: RulesSnapshot, how = {}) {
      friend = snapshot.friend.slice(0, RULES_MAX_SETS);
      for (const saved of snapshot.sets) {
        try {
          const set = make(checkSetName(saved.name), saved.kind, parseVars(saved.vars));
          set.firstVars = parseVars(saved.first_vars);
          set.log = saved.log.slice(-RULES_LOG_LINES);
          set.loadedMs = now() - saved.age_ms;
          set.poses = new Map(saved.poses.map(([id, pos, rot, anchor]) => [id, { pos, rot, ...(anchor ? { anchor } : {}) }]));
          // A build before this one kept no list: what carries the set's own tag is taken to be its making.
          set.before = saved.made ? readMade(saved.made) : new Set([...store.entities()].filter((e) => e.tags?.includes(`g-${saved.name}`)).map((e) => e.id));
          set.rest = readRest(saved.rest);
          set.rules = saved.rules;
          if (saved.script !== undefined) set.source = saved.script;
          if (saved.by) set.by = loadedBy(saved.by);
          set.shared = saved.shared === true && saved.kind === 'script';
          const table = saved.kind === 'table' && saved.state === 'running' ? parseRules(saved.rules, set.firstVars) : [];
          // The page was reloaded, and the error may have been that of a slow moment: one more start, and no
          // more than one, so that a script that really is broken does not start again with every reload.
          const again = how.reloaded === true && saved.state === 'error' && saved.kind === 'script' && saved.retried !== true;
          set.retried = again || saved.retried === true;
          install(set);
          if (again) {
            const before = saved.reason ?? 'an error';
            log(set, `started once more after the page was reloaded; it had stopped: ${before}`);
            resume(set, checkScript(saved.script));
          } else if (saved.state !== 'running') {
            set.state = saved.state;
            if (saved.reason !== undefined) set.reason = saved.reason;
          } else if (saved.kind === 'table') {
            begin(set, table, true);
          } else {
            resume(set, checkScript(saved.script));
          }
        } catch (err) {
          console.warn(`[rules] Could not carry over "${saved.name}":`, err);
        }
      }
      // The friend's page went on running these meanwhile; this page's part of them starts over.
      // Only with the friend still there, and only those that ran: the rest has nothing left to stop.
      for (const saved of options.peerReady() ? (snapshot.copies ?? []) : []) {
        if (saved.state !== 'running') continue;
        try {
          const copy = startCopy(checkSetName(saved.name), saved.load, checkScript(saved.script), parseVars(saved.vars), true);
          copy.firstVars = parseVars(saved.first_vars);
          copy.log = saved.log.slice(-RULES_LOG_LINES);
          copy.loadedMs = now() - saved.age_ms;
        } catch (err) {
          console.warn(`[rules] Could not carry over the friend's "${saved.name}":`, err);
        }
      }
      announceDue = true;
      changed();
    },

    get disposed() {
      return disposed;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      if (watchTimer !== null) clearInterval(watchTimer);
      watchTimer = null;
      pageWatch.rest();
      for (const refuse of launching.values()) refuse(new WorldError('invalid', 'the page is closing or was updated'));
      launching.clear();
      for (const set of all()) set.script?.close();
      sets.clear();
      copies.clear();
      incoming.clear();
      queue = [];
    },
  };
}

/** The agent a set is loaded by, from the fields its ops carry; undefined where the player started it. */
function loadedBy({ by, convo }: { by?: unknown; convo?: unknown }): OpCaller | undefined {
  if (typeof by !== 'string' && typeof convo !== 'string') return undefined;
  return { ...(typeof by === 'string' ? { by } : {}), ...(typeof convo === 'string' ? { convo } : {}) };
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
