/**
 * The page's end of one script: keeps the script's copy of the world current, passes it events and
 * ticks, and carries out what it asks for. Everything that comes back is checked here; the script
 * is taken to be able to send anything at all.
 */
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import { WorldError, type WorldEntity, type WorldEvent, type WorldStore } from '../types.ts';
import { buildWorkerSource } from './scriptSource.ts';
import { asScalar, parseVars } from './tableRules.ts';
import {
  MANY_OPS,
  PUPPET_OPS,
  RULES_LOG_LINE_CHARS,
  RULES_MAX_ERRORS_IN_A_ROW,
  RULES_WATCHDOG_BUSY_MS,
  RULES_WATCHDOG_MS,
  WINDOW_OPS,
  type PuppetOp,
  type RulesHostOptions,
  type Sandbox,
  type SandboxFactory,
  type Vars,
} from './types.ts';
import { isObject } from '../../shared/json.ts';

/** Batches on their way that the script has not worked through yet. More would only pile up. */
const MAX_IN_FLIGHT = 2;
/** Events kept for a script that is busy. */
const MAX_WAITING_EVENTS = 1000;
/** The sandbox has not started after this long: something is wrong with the browser, not the script. */
const START_TIMEOUT_MS = 15_000;
/** Poses closer than this to the last ones sent are not sent again: m, and quaternion components. */
const SAME = 1e-4;
const MAX_POSES = 512;
/** The most poses a script is told at once. More take turns, so that a room of thousands in motion costs no frame. */
const POSES_A_BATCH = 500;
/** The script has let go of a body after this many batches in which it did not move it. */
const DRIVING_BATCHES = 2;

/** What a script does with puppets (world/puppets/puppets.ts); defined in types.ts to avoid a circular import. */
export { PUPPET_OPS, type PuppetOp };
/** `world.wake`: prompts the agent whose body a puppet is. */
export const WAKE_OP = 'wake';
export const WAKE_MAX_CHARS = 1000;
export const SCRIPT_OPS = ['spawn', 'update', 'remove', 'physics', 'say', 'emit', 'play', 'stop', WAKE_OP, ...MANY_OPS, ...PUPPET_OPS, ...WINDOW_OPS] as const;
export type ScriptOp = (typeof SCRIPT_OPS)[number];

export interface ScriptSetOptions {
  store: WorldStore;
  source: string;
  vars: Vars;
  /** The script ran before, in the build of the page that this one replaced. */
  resumed: boolean;
  /** Loaded as shared: the other page runs it too. */
  shared: boolean;
  /** This page's agent loaded it. False in the copy of a friend's shared script. */
  home: boolean;
  createSandbox: SandboxFactory;
  players: () => unknown;
  drive: RulesHostOptions['drive'];
  /** Carries out a call. Throws `WorldError`. */
  act: (op: ScriptOp, args: Record<string, unknown>) => unknown;
  log: (line: string) => void;
  onReady: () => void;
  /**
   * It cannot go on. Called once; the set has closed itself by then. `unanswered`: the watchdog stopped it, which
   * is a suspicion and not a fact; `ran` says whether it had started.
   */
  onFailed: (reason: string, unanswered?: { ran: boolean }) => void;
}

const round = (v: number): number => Math.round(v * 1e4) / 1e4;

export class ScriptSet {
  private readonly sandbox: Sandbox;
  private state: 'starting' | 'loading' | 'ready' | 'closed' = 'starting';
  /** Entities to send (or, if they are gone by then, to remove) with the next batch. */
  private readonly dirty = new Set<string>();
  private cleared = false;
  private physicsDirty = false;
  private events: Array<WorldEvent & { resumed?: boolean }> = [];
  private lostEvents = 0;
  /** How many entities the next comparison passes over: it goes on where the last one stopped. */
  private posesFrom = 0;
  private readonly sentPoses = new Map<string, number[]>();
  /**
   * What the script moves itself, by the batch it last did so in. The body glides there a little
   * late; the script reads back what it set, or a motion that builds on the last pose would run
   * slow. Counted in batches the script has finished: one that is behind has not stopped moving it.
   */
  private readonly driving = new Map<string, { pose: number[]; batch: number }>();
  /** Moved by a call, when this many batches had been sent: poses from before the script knew are void. */
  private readonly movedAt = new Map<string, number>();
  private wantsPlayers = false;
  private sent = 0;
  private done = 0;
  /** The time of the last frame, and of the frames the last batches went out in, by number modulo `MAX_IN_FLIGHT`. */
  private frameMs = 0;
  private readonly sentAtMs: number[] = Array.from({ length: MAX_IN_FLIGHT }, () => 0);
  private tickSec = 0;
  /** The script has a handler for "tick". Without one, nothing is sent while nothing happens. */
  private wantsTick = false;
  /** Time of the ticks not sent, for the script's clock. */
  private idleSec = 0;
  /** `store.poseRevision` when the poses were last compared; -1: compare them again. */
  private lastPoseRev = -1;

  /** How long the sandbox has been starting, in time the page ran. */
  private startingMs = 0;
  /**
   * The question the script has yet to answer. `silentMs`: time the page vouches for (pageWatch.ts) since the
   * script last gave any sign of life. `waitedMs`: the same since it was asked.
   */
  private ping: { key: string; silentMs: number; waitedMs: number } | null = null;

  constructor(private readonly opts: ScriptSetOptions) {
    this.sandbox = opts.createSandbox(buildWorkerSource(opts.source), {
      message: (text) => this.receive(text),
      failed: (reason) => this.fail(reason),
    });
  }

  close(): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.sandbox.close();
  }

  private fail(reason: string, unanswered = false): void {
    if (this.state === 'closed') return;
    const ran = this.state === 'ready';
    this.close();
    if (unanswered) this.opts.onFailed(reason, { ran });
    else this.opts.onFailed(reason);
  }

  private post(message: object): void {
    this.sandbox.post(JSON.stringify(message));
  }

  // --- To the script ---

  /** `moved`: by a call, not by the simulation. */
  noteEntity(id: string, moved: boolean): void {
    this.dirty.add(id);
    if (!moved) return;
    this.driving.delete(id);
    if (this.sent > this.done) this.movedAt.set(id, this.sent);
  }

  noteCleared(): void {
    this.posesFrom = 0;
    this.cleared = true;
    this.dirty.clear();
    this.sentPoses.clear();
    this.driving.clear();
    this.movedAt.clear();
  }

  notePhysics(): void {
    this.physicsDirty = true;
  }

  noteEvent(event: WorldEvent): void {
    if (this.events.length < MAX_WAITING_EVENTS) this.events.push(event);
    else this.lostEvents++;
  }

  /**
   * Once per frame. `tickSec` is above 0 when a tick is due: the time since the last one.
   *
   * A script without a "tick" handler gets a batch only when it has something to hear: an event, or
   * a change of the entities, their poses or the physics. Its `world.players()` is then only as fresh
   * as the last event.
   */
  flush(tickSec: number, nowMs: number): void {
    this.frameMs = nowMs;
    if (this.state !== 'ready') return;
    this.tickSec += tickSec;
    const due = this.tickSec > 0;
    if (!due && this.events.length === 0) return;
    // It is still at work on what it got; the rest waits here and arrives as one.
    if (this.sent - this.done >= MAX_IN_FLIGHT) return;
    if (this.lostEvents > 0) {
      this.opts.log(`missed ${this.lostEvents} events: the script is too slow for them`);
      this.lostEvents = 0;
    }
    const { store } = this.opts;
    this.expire();
    const poseRev = store.poseRevision;
    const scan = poseRev === undefined || poseRev !== this.lastPoseRev;
    // While the script drives a body, batches go on: only those it has finished show that it let go.
    const idle = !this.wantsTick && this.events.length === 0 && !this.cleared && !this.physicsDirty && this.driving.size === 0;
    if (idle && !scan && this.dirty.size === 0) return this.skip();
    const { up, gone } = this.takeDirty();
    const from = this.posesFrom;
    const poses = scan ? this.changedPoses() : [];
    // Not all were looked at: again with the next batch, also if nothing has moved since.
    this.lastPoseRev = from > 0 || this.posesFrom > 0 ? -1 : (poseRev ?? -1);
    if (idle && up.length === 0 && gone.length === 0 && poses.length === 0) return this.skip();
    this.sentAtMs[(this.sent + 1) % MAX_IN_FLIGHT] = nowMs;
    const hears = (due && this.wantsTick) || this.events.length > 0;
    this.post({
      t: 'batch',
      n: ++this.sent,
      ...(this.cleared ? { clear: true } : {}),
      up,
      gone,
      poses,
      ...(this.physicsDirty ? { physics: store.physics } : {}),
      ...(hears && this.wantsPlayers ? { players: this.opts.players() } : {}),
      events: this.events,
      ...(this.idleSec > 0 ? { idle: this.idleSec } : {}),
      ...(due ? { dt: this.tickSec } : {}),
    });
    this.cleared = false;
    this.physicsDirty = false;
    this.events = [];
    this.tickSec = 0;
    this.idleSec = 0;
  }

  private skip(): void {
    this.idleSec += this.tickSec;
    this.tickSec = 0;
  }

  private expire(): void {
    for (const [id, { batch }] of this.driving) {
      if (this.done - batch <= DRIVING_BATCHES) continue;
      this.driving.delete(id);
      // It may have come to rest elsewhere than the script put it, while it was not compared.
      this.lastPoseRev = -1;
    }
    for (const [id, batch] of this.movedAt) if (this.done >= batch) this.movedAt.delete(id);
  }

  private takeDirty(): { up: WorldEntity[]; gone: string[] } {
    const up: WorldEntity[] = [];
    const gone: string[] = [];
    for (const id of this.dirty) {
      const entity = this.opts.store.get(id);
      if (entity) {
        const own = this.driving.get(id)?.pose;
        up.push(own ? { ...entity, pos: own.slice(0, 3) as Vec3Tuple, rot: own.slice(3) as QuatTuple } : entity);
        this.sentPoses.set(id, [...entity.pos, ...entity.rot]);
      } else {
        gone.push(id);
        this.sentPoses.delete(id);
      }
    }
    this.dirty.clear();
    return { up, gone };
  }

  /** From where the last batch was full. */
  private changedPoses(): Array<[string, number[]]> {
    const poses: Array<[string, number[]]> = [];
    const from = this.posesFrom;
    this.posesFrom = 0;
    let at = -1;
    for (const { id, pos, rot } of this.opts.store.entities()) {
      if (++at < from || this.driving.has(id)) continue;
      if (poses.length === POSES_A_BATCH) {
        this.posesFrom = at;
        break;
      }
      let last = this.sentPoses.get(id);
      if (last) {
        let same = true;
        for (let i = 0; i < 7 && same; i++) same = Math.abs(last[i] - (i < 3 ? pos[i] : rot[i - 3])) < SAME;
        if (same) continue;
      } else {
        this.sentPoses.set(id, (last = []));
      }
      for (let i = 0; i < 7; i++) last[i] = i < 3 ? pos[i] : rot[i - 3];
      poses.push([id, last.map(round)]);
    }
    return poses;
  }

  /**
   * Every `WATCH_INTERVAL_MS`, on a timer rather than per frame: a hidden page has no frames.
   *
   * `creditMs` is how much of the time since the last look counts against a script that has not answered: none
   * of it while the page stood still or an empty sandbox did not answer either. `timerMs` is the same by the
   * page's timer alone. Wall-clock time is never compared: a page that stalls must not make a script look stuck.
   */
  watch(creditMs: number, timerMs: number): void {
    if (this.state === 'closed') return;
    if (this.state === 'starting') {
      this.startingMs += timerMs;
      if (this.startingMs > START_TIMEOUT_MS) this.fail('the sandbox did not start');
      return;
    }
    if (!this.ping) {
      // Not to be guessed, so that a script cannot answer ahead and then never yield.
      this.ping = { key: `${Math.random()}`, silentMs: 0, waitedMs: 0 };
      this.post({ t: 'ping', k: this.ping.key });
      return;
    }
    this.ping.silentMs += creditMs;
    this.ping.waitedMs += creditMs;
    if (this.ping.silentMs >= RULES_WATCHDOG_MS) {
      this.fail(`it did not answer for ${RULES_WATCHDOG_MS / 1000} s, as if in an endless loop, and was stopped`, true);
    } else if (this.ping.waitedMs >= RULES_WATCHDOG_BUSY_MS) {
      // It works through a backlog, or says so: either way it has not come round to a question for this long.
      this.fail(`it was busy for ${RULES_WATCHDOG_BUSY_MS / 1000} s without coming round to an answer, as if in a loop, and was stopped`, true);
    }
  }

  // --- From the script ---

  private receive(text: string): void {
    if (this.state === 'closed') return;
    let m: unknown;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (!isObject(m)) return;
    // Whatever it says, it is not stuck in one place: a handler ended, or the shim said `busy` between two of them.
    if (this.ping) this.ping.silentMs = 0;
    switch (m.t) {
      case 'up':
        if (this.state === 'starting') this.init();
        break;
      case 'ready':
        if (this.state !== 'loading') return;
        this.state = 'ready';
        this.events.unshift({ name: 'start', resumed: this.opts.resumed });
        this.opts.onReady();
        break;
      case 'failed':
        this.fail(String(m.message).slice(0, RULES_LOG_LINE_CHARS));
        break;
      case 'pong':
        if (m.k === this.ping?.key) this.ping = null;
        break;
      case 'done':
        if (typeof m.n === 'number' && m.n > this.done && m.n <= this.sent) this.done = m.n;
        break;
      case 'error':
        this.opts.log(`error: ${String(m.message)}`);
        if (typeof m.streak === 'number' && m.streak >= RULES_MAX_ERRORS_IN_A_ROW) {
          this.fail(`${RULES_MAX_ERRORS_IN_A_ROW} errors in a row; the last: ${String(m.message).slice(0, 300)}`);
        }
        break;
      case 'out':
        this.carryOut(m);
        break;
    }
  }

  private init(): void {
    const { store, vars, players } = this.opts;
    this.state = 'loading';
    this.dirty.clear();
    this.cleared = false;
    this.physicsDirty = false;
    const entities = [...store.entities()];
    for (const { id, pos, rot } of entities) this.sentPoses.set(id, [...pos, ...rot]);
    this.lastPoseRev = store.poseRevision ?? -1;
    this.post({
      t: 'init',
      peer_id: store.localPeerId,
      shared: this.opts.shared,
      home: this.opts.home,
      vars: Object.fromEntries(vars),
      entities,
      physics: store.physics,
      players: players(),
    });
  }

  private carryOut(m: Record<string, unknown>): void {
    const { opts } = this;
    if (Array.isArray(m.log)) for (const line of m.log.slice(0, 100)) opts.log(String(line));
    if (m.players === true) this.wantsPlayers = true;
    if (typeof m.tick === 'boolean') this.wantsTick = m.tick;
    if (m.vars !== undefined) {
      try {
        const next = parseVars(m.vars);
        opts.vars.clear();
        for (const [name, value] of next) opts.vars.set(name, asScalar(value, name));
      } catch (err) {
        opts.log(`error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (isObject(m.poses)) {
      // They are for the time of the batch it is at work on, however long that took.
      const agoMs = this.sent > this.done ? this.frameMs - this.sentAtMs[(this.done + 1) % MAX_IN_FLIGHT] : 0;
      for (const [id, p] of Object.entries(m.poses).slice(0, MAX_POSES)) {
        if (!Array.isArray(p) || p.length !== 7 || !p.every((v) => typeof v === 'number')) continue;
        if (this.done < (this.movedAt.get(id) ?? 0)) continue;
        if (opts.drive(id, p.slice(0, 3) as Vec3Tuple, p.slice(3) as QuatTuple, agoMs)) {
          this.driving.set(id, { pose: p as number[], batch: this.done + 1 });
        } else {
          // It is somewhere else than the script thinks, in a hand perhaps: say where.
          this.driving.delete(id);
          this.sentPoses.delete(id);
          this.lastPoseRev = -1;
        }
      }
    }
    if (!Array.isArray(m.calls) || m.calls.length === 0) return;
    const results: unknown[] = [];
    for (const entry of m.calls) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'number') continue;
      const [id, op, args] = entry as unknown[];
      try {
        if (!SCRIPT_OPS.includes(op as ScriptOp) || !isObject(args)) throw new WorldError('invalid', `unknown call ${String(op)}`);
        const result = opts.act(op as ScriptOp, args);
        if (result instanceof Promise) {
          // What takes time (a puppet's hand going somewhere) is answered when it is done, if the set still runs.
          const late = (ok: boolean, value: unknown): void => {
            if (this.state !== 'closed') this.post({ t: 'results', results: [[id, ok, value]] });
          };
          result.then((value) => late(true, value), (err: unknown) => late(false, failure(err)));
        } else results.push([id, true, result]);
      } catch (err) {
        results.push([id, false, failure(err)]);
      }
      // A call may have ended the set, or this is what the player did about it.
      if ((this.state as string) === 'closed') return;
    }
    if (results.length > 0) this.post({ t: 'results', results });
  }
}

const failure = (err: unknown): { code: string; message: string } => ({
  code: err instanceof WorldError ? err.code : 'internal',
  message: err instanceof Error ? err.message : String(err),
});
