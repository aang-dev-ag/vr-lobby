import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { parseWorldMessage } from './messages.ts';
import {
  WORLD_BOUNDS_M,
  WORLD_MAX_ACTOR_NAME_CHARS,
  WORLD_MAX_ACTORS,
  WorldError,
  type WorldActor,
  type WorldActorMessage,
  type WorldActorState,
} from './types.ts';

/**
 * Agents with a head in the room (docs/EMBODIED-AGENTS.md, protocol/world.md §8). Each side has its own, moves
 * them itself and tells the other side how they stand; the other side only shows them. Free of the DOM and
 * three.js: `actorView.ts` draws what this holds.
 */

/** How fast an actor glides when its agent does not say, and the range it may ask for, in m/s. */
export const ACTOR_SPEED = { min: 0.1, max: 3, default: 1 } as const;
/** How high an actor's eyes may be above the floor, in metres. */
export const ACTOR_HEIGHT = { min: 0.3, max: 2.5 } as const;
/** How far it turns in a second, in radians. */
const TURN_RAD_S = 3.5;
/** While it moves or turns, the other side is told this often. */
export const ACTOR_SEND_MS = 100;
/** How long the eyes stay lit after a picture. */
export const ACTOR_LOOK_MS = 900;
/** A `moveTo` answers by then, wherever its actor is. */
export const ACTOR_MOVE_WAIT_MS = 12_000;
/** The other side's actors follow what was last heard this fast (1/s): most of the way within a quarter of a second. */
const FOLLOW_PER_S = 10;
const ARRIVED_M = 0.005;
const FACING_RAD = 0.01;

/** The conversation an actor is the body of: the key of its window, `''` for the one window there is without several. */
export type ActorKey = string;
const KEY = /^(c\d{1,9})?$/;
const idOf = (key: ActorKey): string => key || 'main';

export interface MoveResult {
  /** Where its eyes are now. */
  pos: Vec3Tuple;
  /** False: it is still on its way (`eta_s`), or was sent elsewhere or put away meanwhile. */
  arrived: boolean;
  eta_s?: number;
}

interface Own {
  key: ActorKey;
  actor: WorldActor;
  /** What its agent does; `looking` is laid over it for a moment. */
  base: Exclude<WorldActorState, 'looking'>;
  lookingUntilMs: number;
  goal: { pos: Vec3Tuple; speed: number; waitedMs: number; done: ((result: MoveResult) => void) | null } | null;
  /** Where it turns to. */
  facing: QuatTuple | null;
  /** Something the other side has not heard of yet. */
  dirty: boolean;
  sentMs: number;
}

interface Theirs {
  /** As last heard. */
  actor: WorldActor;
  /** As shown: on its way there. */
  shown: WorldActor;
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const dot4 = (a: QuatTuple, b: QuatTuple): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];

function normalised(q: QuatTuple): QuatTuple {
  const len = Math.hypot(...q) || 1;
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

/** The rotation whose -Z points along `dir` with +Y up, or null for no direction at all. */
export function lookRotation(dir: Vec3Tuple): QuatTuple | null {
  const flat = Math.hypot(dir[0], dir[2]);
  if (flat < 1e-6 && Math.abs(dir[1]) < 1e-6) return null;
  const yaw = flat < 1e-6 ? 0 : Math.atan2(-dir[0], -dir[2]);
  // Not quite straight up or down: a head does not turn over.
  const pitch = clamp(Math.atan2(dir[1], flat), -1.3, 1.3);
  const [sy, cy, sp, cp] = [Math.sin(yaw / 2), Math.cos(yaw / 2), Math.sin(pitch / 2), Math.cos(pitch / 2)];
  return [cy * sp, sy * cp, -sy * sp, cy * cp];
}

/** From `a` towards `b` by `t` of the way (0..1), the short way round. */
export function slerp(a: QuatTuple, b: QuatTuple, t: number): QuatTuple {
  let cos = dot4(a, b);
  const to: QuatTuple = cos < 0 ? [-b[0], -b[1], -b[2], -b[3]] : b;
  cos = Math.abs(cos);
  if (cos > 0.9995) return normalised([a[0] + (to[0] - a[0]) * t, a[1] + (to[1] - a[1]) * t, a[2] + (to[2] - a[2]) * t, a[3] + (to[3] - a[3]) * t]);
  const angle = Math.acos(clamp(cos, -1, 1));
  const [wa, wb] = [Math.sin((1 - t) * angle) / Math.sin(angle), Math.sin(t * angle) / Math.sin(angle)];
  return [a[0] * wa + to[0] * wb, a[1] * wa + to[1] * wb, a[2] * wa + to[2] * wb, a[3] * wa + to[3] * wb];
}

/** The angle between two rotations, in radians. */
export function angleBetween(a: QuatTuple, b: QuatTuple): number {
  return 2 * Math.acos(clamp(Math.abs(dot4(a, b)), 0, 1));
}

function checkPoint(v: unknown, what: string): Vec3Tuple {
  if (!Array.isArray(v) || v.length !== 3 || !v.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= WORLD_BOUNDS_M)) {
    throw new WorldError('invalid', `${what} must be [x, y, z] in metres, each within ±${WORLD_BOUNDS_M}`);
  }
  return [v[0], v[1], v[2]];
}

const atEyeHeight = (pos: Vec3Tuple): Vec3Tuple => [pos[0], clamp(pos[1], ACTOR_HEIGHT.min, ACTOR_HEIGHT.max), pos[2]];

export class Actors {
  private readonly own = new Map<ActorKey, Own>();
  private readonly theirs = new Map<string, Theirs>();

  /** `send`: to the other side, if there is one. `onChange`: an actor came, went or was renamed, here or there. */
  constructor(private readonly opts: { send: (message: WorldActorMessage) => void; onChange?: () => void }) {}

  // --- This side's.

  has(key: ActorKey): boolean {
    return this.own.has(key);
  }

  get(key: ActorKey): WorldActor | null {
    return this.own.get(key)?.actor ?? null;
  }

  keys(): ActorKey[] {
    return [...this.own.keys()];
  }

  /** Gives the conversation `key` a body with its eyes at `pos`. Throws when it has one, or there are too many. */
  add(key: ActorKey, name: string, pos: Vec3Tuple, rot: QuatTuple): WorldActor {
    if (!KEY.test(key)) throw new WorldError('invalid', 'not a conversation');
    if (this.own.has(key)) throw new WorldError('exists', 'this conversation has a body already');
    if (this.own.size >= WORLD_MAX_ACTORS) throw new WorldError('limit', `at most ${WORLD_MAX_ACTORS} agents can have a body at once`);
    const actor: WorldActor = { id: idOf(key), name: nameOf(name), pos: atEyeHeight(checkPoint(pos, 'pos')), rot: normalised(rot), state: 'idle' };
    this.own.set(key, { key, actor, base: 'idle', lookingUntilMs: -Infinity, goal: null, facing: null, dirty: false, sentMs: -Infinity });
    this.tell(this.own.get(key)!, -Infinity);
    this.opts.onChange?.();
    return actor;
  }

  remove(key: ActorKey): boolean {
    const o = this.own.get(key);
    if (!o) return false;
    this.endMove(o, false);
    this.own.delete(key);
    this.opts.send({ type: 'world_actor_gone', id: o.actor.id });
    this.opts.onChange?.();
    return true;
  }

  rename(key: ActorKey, name: string): void {
    const o = this.own.get(key);
    const next = nameOf(name);
    if (!o || o.actor.name === next) return;
    o.actor = { ...o.actor, name: next };
    o.dirty = true;
    this.opts.onChange?.();
  }

  /** What its agent is doing now. */
  setState(key: ActorKey, state: Exclude<WorldActorState, 'looking'>): void {
    const o = this.own.get(key);
    if (o) o.base = state;
  }

  /** It takes a picture now: its eyes light up for a moment, for both players to see. */
  looked(key: ActorKey, nowMs: number): void {
    const o = this.own.get(key);
    if (o) o.lookingUntilMs = nowMs + ACTOR_LOOK_MS;
  }

  /**
   * Sends it gliding to where its eyes are to be, turned the way it goes. Answers when it is there, when it was
   * sent elsewhere or put away, or after `ACTOR_MOVE_WAIT_MS` while still on its way.
   */
  moveTo(key: ActorKey, pos: unknown, speed: unknown = ACTOR_SPEED.default): Promise<MoveResult> {
    const o = this.need(key);
    const to = atEyeHeight(checkPoint(pos, 'pos'));
    if (typeof speed !== 'number' || !(speed >= ACTOR_SPEED.min && speed <= ACTOR_SPEED.max)) {
      throw new WorldError('invalid', `speed must be ${ACTOR_SPEED.min} to ${ACTOR_SPEED.max} metres a second`);
    }
    this.endMove(o, false);
    const from = o.actor.pos;
    // Level, so that it does not nod at every step up or down.
    const way = lookRotation([to[0] - from[0], 0, to[2] - from[2]]);
    if (way) o.facing = way;
    return new Promise((done) => {
      o.goal = { pos: to, speed, waitedMs: 0, done };
    });
  }

  /** Turns its head towards a point in the room. */
  lookAt(key: ActorKey, point: unknown): WorldActor {
    const o = this.need(key);
    const at = checkPoint(point, 'at');
    const from = o.actor.pos;
    const facing = lookRotation([at[0] - from[0], at[1] - from[1], at[2] - from[2]]);
    if (!facing) throw new WorldError('invalid', 'that is where its eyes are: there is no direction to look in');
    o.facing = facing;
    return o.actor;
  }

  /** The other side is new, or back: it hears of every actor again. */
  peerJoined(): void {
    for (const o of this.own.values()) this.tell(o, o.sentMs);
  }

  // --- The other side's.

  /** True when the message was about an actor, valid or not; any other is not for here. */
  handleMessage(message: unknown): boolean {
    const type = (message as { type?: unknown } | null)?.type;
    if (type !== 'world_actor' && type !== 'world_actor_gone') return false;
    let m: WorldActorMessage;
    try {
      m = parseWorldMessage(message) as WorldActorMessage;
    } catch {
      return true;
    }
    if (m.type === 'world_actor_gone') {
      if (this.theirs.delete(m.id)) this.opts.onChange?.();
      return true;
    }
    const { type: _type, ...actor } = m;
    const had = this.theirs.get(m.id);
    if (had) {
      const renamed = had.actor.name !== actor.name;
      had.actor = actor;
      if (renamed) this.opts.onChange?.();
    } else if (this.theirs.size < WORLD_MAX_ACTORS) {
      this.theirs.set(m.id, { actor, shown: { ...actor } });
      this.opts.onChange?.();
    }
    return true;
  }

  /** The other side is gone, and its actors with it. */
  peerClosed(): void {
    if (this.theirs.size === 0) return;
    this.theirs.clear();
    this.opts.onChange?.();
  }

  // --- Both.

  /** Every actor as it is to be drawn now: this side's with the key of their conversation, the other side's without. */
  shown(): Array<{ actor: WorldActor; key?: ActorKey }> {
    return [...[...this.own.values()].map((o) => ({ actor: o.actor, key: o.key })), ...[...this.theirs.values()].map((t) => ({ actor: t.shown }))];
  }

  /** Call once a frame. */
  update(dtSec: number, nowMs: number): void {
    for (const o of this.own.values()) {
      this.step(o, dtSec);
      const state = nowMs < o.lookingUntilMs ? 'looking' : o.base;
      if (state !== o.actor.state) {
        o.actor = { ...o.actor, state };
        // What it does is told at once: a flash that comes late says nothing.
        this.tell(o, nowMs);
      } else if (o.dirty && nowMs - o.sentMs >= ACTOR_SEND_MS) this.tell(o, nowMs);
    }
    const t = 1 - Math.exp(-FOLLOW_PER_S * Math.max(0, dtSec));
    for (const their of this.theirs.values()) {
      const { actor, shown } = their;
      their.shown = {
        ...actor,
        pos: [shown.pos[0] + (actor.pos[0] - shown.pos[0]) * t, shown.pos[1] + (actor.pos[1] - shown.pos[1]) * t, shown.pos[2] + (actor.pos[2] - shown.pos[2]) * t],
        rot: slerp(shown.rot, actor.rot, t),
      };
    }
  }

  /** The other side's are forgotten and this side's stand still; nothing is sent. For a page that hands over or closes. */
  dispose(): void {
    for (const o of this.own.values()) this.endMove(o, false);
    this.own.clear();
    this.theirs.clear();
  }

  private need(key: ActorKey): Own {
    const o = this.own.get(key);
    if (!o) {
      throw new WorldError('unavailable', 'you have no body in the room: the player gives a conversation one with the Body button of its window, and can take it away again');
    }
    return o;
  }

  private step(o: Own, dtSec: number): void {
    let { pos, rot } = o.actor;
    if (o.facing) {
      const left = angleBetween(rot, o.facing);
      rot = left <= FACING_RAD ? o.facing : slerp(rot, o.facing, Math.min(1, (TURN_RAD_S * dtSec) / left));
      if (left <= FACING_RAD) o.facing = null;
    }
    const { goal } = o;
    if (goal) {
      const d: Vec3Tuple = [goal.pos[0] - pos[0], goal.pos[1] - pos[1], goal.pos[2] - pos[2]];
      const left = Math.hypot(...d);
      const stride = goal.speed * dtSec;
      if (left <= Math.max(stride, ARRIVED_M)) {
        pos = goal.pos;
      } else {
        pos = [pos[0] + (d[0] / left) * stride, pos[1] + (d[1] / left) * stride, pos[2] + (d[2] / left) * stride];
        goal.waitedMs += dtSec * 1000;
        if (goal.done && goal.waitedMs >= ACTOR_MOVE_WAIT_MS) {
          goal.done({ pos, arrived: false, eta_s: Math.round(((left - stride) / goal.speed) * 10) / 10 });
          goal.done = null;
        }
      }
    }
    if (pos !== o.actor.pos || rot !== o.actor.rot) {
      o.actor = { ...o.actor, pos, rot };
      o.dirty = true;
    }
    if (goal && pos === goal.pos) this.endMove(o, true);
  }

  private endMove(o: Own, arrived: boolean): void {
    const { goal } = o;
    o.goal = null;
    goal?.done?.({ pos: o.actor.pos, arrived });
  }

  private tell(o: Own, nowMs: number): void {
    o.dirty = false;
    o.sentMs = nowMs;
    this.opts.send({ type: 'world_actor', ...o.actor });
  }
}

function nameOf(name: string): string {
  return [...name.trim()].slice(0, WORLD_MAX_ACTOR_NAME_CHARS).join('') || 'Agent';
}
