import { debugEvent, provideDebugView } from '../../diag/debugLog.ts';
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import { parseWorldMessage } from '../messages.ts';
import {
  WORLD_BOUNDS_M,
  WORLD_ID_PATTERN,
  WORLD_MAX_ACTOR_NAME_CHARS,
  WORLD_MAX_ACTORS,
  WorldError,
  type WorldActor,
  type WorldActorMessage,
  type WorldActorState,
} from '../types.ts';

/**
 * Puppets: heads in the room that agents and scripts move (docs/EMBODIED-AGENTS.md, protocol/world.md §8). A puppet
 * knows nothing of who moves it. Each side has its own, moves them itself and tells the other side how they stand;
 * the other side only shows them. Which conversation a puppet is the body of, if any, is the page's to know
 * (`main.ts`); here that is only the mark `agent`. Free of the DOM and three.js: `puppetView.ts` draws what this holds.
 */

/** How fast an actor glides when its agent does not say, and the range it may ask for, in m/s. */
export const ACTOR_SPEED = { min: 0.1, max: 3, default: 1 } as const;
/** How high an actor's eyes may be above the floor, in metres. */
export const ACTOR_HEIGHT = { min: 0.3, max: 2.5 } as const;
/** How far it turns in a second, in radians. */
const TURN_RAD_S = 3.5;
/** While it moves or turns, the other side is told this often. */
export const ACTOR_SEND_MS = 100;
/**
 * A puppet that does not change is told of again this often, whole. The other side's page may have lost what it knew
 * without saying so (it updated itself live from a build that did not hand its puppets over), and has no way to ask.
 */
export const ACTOR_RETELL_MS = 5000;
/** How long the eyes stay lit after a picture. */
export const ACTOR_LOOK_MS = 900;
/** A `moveTo` answers by then, wherever its actor is. */
export const ACTOR_MOVE_WAIT_MS = 12_000;
/** The other side's puppets follow what was last heard this fast (1/s): most of the way within a quarter of a second. */
const FOLLOW_PER_S = 10;
const ARRIVED_M = 0.005;
const FACING_RAD = 0.01;
/** A head that follows a point leaves it be while it is this near to it: what it follows is never quite still. */
const GAZE_STILL_RAD = 0.002;

export const HANDS = ['left', 'right'] as const;
export type HandName = (typeof HANDS)[number];
/** How far a hand gets from the shoulders, which are `SHOULDER_DROP_M` below the eyes. */
export const HAND_REACH_M = 0.7;
const SHOULDER_DROP_M = 0.2;
/** How fast a hand goes, in m/s. */
const HAND_SPEED = 6;
/** A hand this close to the middle of a thing takes it. */
const TAKE_M = 0.03;
/** To take or put something it stands this far from it, level. */
const STAND_OFF_M = 0.45;
/** How fast it throws when it is not told, and at most, in m/s. */
export const THROW_SPEED = { max: 10 } as const;
/** A hand that catches is quicker than one that reaches, in m/s. */
const CATCH_HAND_SPEED = 12;
/** A flying thing this close to a catching hand is caught: at 5 m/s it goes 8 cm in a frame. */
const CATCH_M = 0.12;
/** Slower than this a thing is not flying, in m/s. */
const FLYING_MPS = 0.5;
/** How far ahead a flight is worked out, in seconds, and in steps of what. */
const AHEAD_S = 1.5;
const AHEAD_STEP_S = 1 / 60;
/** What a puppet let go of is not caught again by it for this long, in seconds. */
const OWN_THROW_S = 0.6;
export const CATCH_MAX_ENTITIES = 16;
/** A grab or a put answers by then. */
export const HAND_WAIT_MS = 12_000;

/** What hands need of the world: the page gives this, so that puppets stay apart from the store and the physics. */
export interface HandWorld {
  /** Where the entity is, whether it can be taken, and whether the player has it in a hand. Null: there is none. */
  thing(id: string): { pos: Vec3Tuple; rot: QuatTuple; grabbable: boolean; inPlayersHand: boolean; /** Physics moves it, and it is in nobody's hand. */ free?: boolean } | null;
  /** The ids of the entities with this tag. */
  tagged?(tag: string): string[];
  /** As `WorldRuntime`. */
  grab(id: string): boolean;
  moveHeld(id: string, pos: Vec3Tuple, rot: QuatTuple): void;
  release(id: string, linvel: Vec3Tuple, angvel: Vec3Tuple): void;
  isHeld(id: string): boolean;
  /** Tells both sides' rules: `grab` or `release` of `entity` by `puppet`. */
  emit(name: 'grab' | 'release', entity: string, puppet: string, linvel?: Vec3Tuple, caught?: boolean): void;
  /** Metres a second squared, downwards. */
  gravity(): number;
}

interface Hand {
  /** Where it is, in the room. */
  pos: Vec3Tuple;
  /** Where it is held out to; null: by its side, or in front of it with something in it. */
  target: Vec3Tuple | null;
  /** By its side, and carried along with the body. */
  home: boolean;
  hold: { id: string; rot: QuatTuple } | null;
  /** It is on its way to meet something that flies. */
  catching: boolean;
}

/** What a puppet catches by itself. */
export interface CatchOrder {
  /** These entities, */
  entities?: string[];
  /** and those with this tag. */
  tag?: string;
  /** Only with this hand. */
  hand?: HandName;
  /** It may go to where a thing comes down, */
  move: boolean;
  /** at up to this, in m/s. */
  speed: number;
}

/** Something a hand is on its way to do. */
interface Task {
  hand: HandName;
  /** `take`: the entity. `put`: where. */
  kind: 'take' | 'put';
  entity: string;
  at: Vec3Tuple | null;
  waitedMs: number;
  done: (result: HandResult | WorldError) => void;
}

export interface HandResult {
  hand: HandName;
  /** What it has in it now. */
  holding: string | null;
  /** What it let go of. */
  released?: string;
}

export interface ThrowResult extends HandResult {
  velocity: Vec3Tuple;
  /** False: the target is further than it can throw; it threw as far as it could. */
  reaches: boolean;
}

const sub = (a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dist = (a: Vec3Tuple, b: Vec3Tuple): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** `v` turned by `q`. */
function rotate(v: Vec3Tuple, q: QuatTuple): Vec3Tuple {
  const [x, y, z] = v;
  const [qx, qy, qz, qw] = q;
  const [tx, ty, tz] = [2 * (qy * z - qz * y), 2 * (qz * x - qx * z), 2 * (qx * y - qy * x)];
  return [x + qw * tx + (qy * tz - qz * ty), y + qw * ty + (qz * tx - qx * tz), z + qw * tz + (qx * ty - qy * tx)];
}

/** The turn about the vertical that is in `q`: hands stay level when the head nods. */
function yawOf(q: QuatTuple): QuatTuple {
  const f = rotate([0, 0, -1], q);
  const yaw = Math.atan2(-f[0], -f[2]);
  return [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
}

/** Where a hand is when it does nothing, or carries something (`full`). */
export function handRest(pos: Vec3Tuple, rot: QuatTuple, hand: HandName, full = false): Vec3Tuple {
  const side = hand === 'left' ? -1 : 1;
  const off = rotate(full ? [side * 0.12, -0.2, -0.26] : [side * 0.17, -0.27, -0.05], yawOf(rot));
  return [pos[0] + off[0], pos[1] + off[1], pos[2] + off[2]];
}

/** Both hands of a puppet as they are drawn: as told, or else by its sides. */
export function handsOf(actor: WorldActor): [Vec3Tuple, Vec3Tuple] {
  return actor.hands ?? [handRest(actor.pos, actor.rot, 'left'), handRest(actor.pos, actor.rot, 'right')];
}

/**
 * How to let go of something at `from` for it to come down at `to`: the flatter of the two arcs at `speed`, or at
 * the least speed that gets there when none is given. `reaches`: false when `most` is not enough, and this is
 * the furthest throw towards it.
 */
export function throwVelocity(from: Vec3Tuple, to: Vec3Tuple, gravity: number, speed: number | undefined, most: number): { velocity: Vec3Tuple; reaches: boolean } {
  const [dx, dy, dz] = sub(to, from);
  const d = Math.hypot(dx, dz);
  const far = Math.hypot(d, dy);
  if (far < 1e-6) return { velocity: [0, 0, 0], reaches: true };
  if (gravity < 1e-6) {
    const v = Math.min(most, speed ?? 2);
    return { velocity: [(dx / far) * v, (dy / far) * v, (dz / far) * v], reaches: true };
  }
  const least = Math.sqrt(gravity * (dy + far));
  if (d < 1e-6) {
    // Straight up or down.
    const up = dy > 0 ? Math.min(most, Math.max(speed ?? 0, Math.sqrt(2 * gravity * dy) * 1.02)) : 0;
    return { velocity: [0, up, 0], reaches: dy <= 0 || up * up >= 2 * gravity * dy };
  }
  // A little over the least, so that rounding does not leave it short.
  const v = Math.min(most, Math.max(speed ?? 0, least * 1.02));
  const reaches = v >= least;
  const root = reaches ? Math.sqrt(Math.max(0, v ** 4 - gravity * (gravity * d * d + 2 * dy * v * v))) : 0;
  const angle = reaches ? Math.atan2(v * v - root, gravity * d) : Math.PI / 4;
  const flat = v * Math.cos(angle);
  return { velocity: [(dx / d) * flat, v * Math.sin(angle), (dz / d) * flat], reaches };
}

export interface PuppetSpec {
  /** Without one it is `p1`, `p2`, … */
  id?: string;
  name?: string;
  /** Its eyes. */
  pos: unknown;
  rot?: QuatTuple;
  /** A point to face from the start, in place of `rot`. */
  look_at?: unknown;
  /** It is the body of an agent. */
  agent?: boolean;
  /** Optional `#rrggbb` shell colour for an agent's body. */
  color?: string;
}

export interface MoveResult {
  /** Where its eyes are now. */
  pos: Vec3Tuple;
  /** False: it is still on its way (`eta_s`), or was sent elsewhere or put away meanwhile. */
  arrived: boolean;
  eta_s?: number;
}

interface Own {
  actor: WorldActor;
  /** What its agent does; `looking` is laid over it for a moment. */
  base: Exclude<WorldActorState, 'looking'>;
  lookingUntilMs: number;
  goal: { pos: Vec3Tuple; speed: number; waitedMs: number; done: ((result: MoveResult) => void) | null } | null;
  /** Where it turns to. */
  facing: QuatTuple | null;
  /**
   * Laid over where it looks, for a while (`setGaze`). `at`: the point its head follows; null: it is on its way back.
   * `under`: how it would be turned without this, which goes on turning as it is told and is what it returns to.
   */
  gaze: { at: Vec3Tuple | null; under: QuatTuple } | null;
  /** Something the other side has not heard of yet. */
  dirty: boolean;
  sentMs: number;
  hands: Record<HandName, Hand>;
  task: Task | null;
  catches: CatchOrder | null;
  /** It is on its way to where something comes down. */
  chasing: boolean;
  /** What it let go of, and for how many seconds more it leaves that alone. */
  letGo: Map<string, number>;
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

export class Puppets {
  private readonly own = new Map<string, Own>();
  private nextId = 1;
  private readonly theirs = new Map<string, Theirs>();
  private peerAway = false;

  /**
   * `send`: to the other side, if there is one. `onChange`: an actor came, went or was renamed, here or there.
   * `world`: what hands take hold of; without it puppets have hands that take nothing.
   */
  constructor(private readonly opts: { send: (message: WorldActorMessage) => void; onChange?: () => void; world?: HandWorld }) {
    provideDebugView('puppets', () =>
      this.shown().map(({ actor, own }) => ({ puppet: actor.id, name: actor.name, own, body: actor.agent === true, state: actor.state, pos: actor.pos.map((v) => Math.round(v * 100) / 100) })),
    );
  }

  // --- This side's.

  has(id: string): boolean {
    return this.own.has(id);
  }

  get(id: string): WorldActor | null {
    return this.own.get(id)?.actor ?? null;
  }

  /** This side's, in the order they came. */
  list(): WorldActor[] {
    return [...this.own.values()].map((o) => o.actor);
  }

  /** Puts a puppet in the room. Throws when its id is taken, or there are too many. */
  spawn(spec: PuppetSpec): WorldActor {
    let { id } = spec;
    if (id === undefined) {
      do id = `p${this.nextId++}`;
      while (this.own.has(id));
    } else if (typeof id !== 'string' || !WORLD_ID_PATTERN.test(id)) {
      throw new WorldError('invalid', 'id must be 1-48 characters of a-z, 0-9, "-" and "_", starting with a letter or digit');
    }
    if (this.own.has(id)) throw new WorldError('exists', `there is a puppet "${id}" already`);
    if (this.own.size >= WORLD_MAX_ACTORS) throw new WorldError('limit', `at most ${WORLD_MAX_ACTORS} puppets can be in the room at once; remove one first`);
    const pos = atEyeHeight(checkPoint(spec.pos, 'pos'));
    let rot = normalised(spec.rot ?? [0, 0, 0, 1]);
    if (spec.look_at !== undefined) {
      const at = checkPoint(spec.look_at, 'look_at');
      rot = lookRotation([at[0] - pos[0], at[1] - pos[1], at[2] - pos[2]]) ?? rot;
    }
    const color = typeof spec.color === 'string' && /^#[0-9a-f]{6}$/i.test(spec.color) ? spec.color.toLowerCase() : undefined;
    const actor: WorldActor = { id, name: nameOf(spec.name ?? id), pos, rot, state: 'idle', ...(spec.agent ? { agent: true as const } : {}), ...(color ? { color } : {}) };
    const hand = (name: HandName): Hand => ({ pos: handRest(pos, rot, name), target: null, home: true, hold: null, catching: false });
    const o: Own = {
      actor,
      base: 'idle',
      lookingUntilMs: -Infinity,
      goal: null,
      facing: null,
      gaze: null,
      dirty: false,
      sentMs: -Infinity,
      hands: { left: hand('left'), right: hand('right') },
      task: null,
      catches: null,
      chasing: false,
      letGo: new Map(),
    };
    this.own.set(id, o);
    debugEvent('puppet.made', { puppet: id, name: actor.name, body: actor.agent === true });
    this.tell(o, -Infinity);
    this.opts.onChange?.();
    return actor;
  }

  remove(id: string): boolean {
    const o = this.own.get(id);
    if (!o) return false;
    this.endMove(o, false);
    this.endTask(o, new WorldError('not_found', `the puppet "${id}" was taken away`));
    for (const name of HANDS) this.drop(o, name, [0, 0, 0]);
    this.own.delete(id);
    debugEvent('puppet.removed', { puppet: id, name: o.actor.name, body: o.actor.agent === true });
    this.opts.send({ type: 'world_actor_gone', id: o.actor.id });
    this.opts.onChange?.();
    return true;
  }

  /** Takes away those that are nobody's body. Returns how many there were. */
  clear(): number {
    const loose = this.list().filter((a) => !a.agent);
    for (const a of loose) this.remove(a.id);
    return loose.length;
  }

  rename(id: string, name: string): void {
    const o = this.own.get(id);
    const next = nameOf(name);
    if (!o || o.actor.name === next) return;
    o.actor = { ...o.actor, name: next };
    o.dirty = true;
    this.opts.onChange?.();
  }

  /** What the agent whose body it is does now. */
  setState(id: string, state: Exclude<WorldActorState, 'looking'>): void {
    const o = this.own.get(id);
    if (o) o.base = state;
  }

  /** Updates the optional `#rrggbb` body colour (undefined restores the default). */
  setColor(id: string, color: string | undefined): void {
    const o = this.own.get(id);
    const next = typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : undefined;
    if (!o || o.actor.color === next) return;
    if (next) o.actor = { ...o.actor, color: next };
    else {
      const { color: _color, ...rest } = o.actor;
      o.actor = rest;
    }
    o.dirty = true;
    this.opts.onChange?.();
  }

  /** Marks it as still at work, or not. */
  setBusy(id: string, busy: boolean): void {
    const o = this.own.get(id);
    if (!o || (o.actor.busy === true) === busy) return;
    const { busy: _busy, ...rest } = o.actor;
    o.actor = busy ? { ...rest, busy: true } : rest;
    o.dirty = true;
  }

  /** A picture is taken from its eyes now: they light up for a moment, for both players to see. */
  looked(id: string, nowMs: number): void {
    const o = this.own.get(id);
    if (o) o.lookingUntilMs = nowMs + ACTOR_LOOK_MS;
  }

  /**
   * Sends it gliding to where its eyes are to be, turned the way it goes. Answers when it is there, when it was
   * sent elsewhere or taken away, or after `ACTOR_MOVE_WAIT_MS` while still on its way.
   */
  moveTo(id: string, pos: unknown, speed: unknown = ACTOR_SPEED.default): Promise<MoveResult> {
    const o = this.need(id);
    const to = atEyeHeight(checkPoint(pos, 'pos'));
    if (typeof speed !== 'number' || !(speed >= ACTOR_SPEED.min && speed <= ACTOR_SPEED.max)) {
      throw new WorldError('invalid', `speed must be ${ACTOR_SPEED.min} to ${ACTOR_SPEED.max} metres a second`);
    }
    this.endMove(o, false);
    this.endTask(o, new WorldError('unavailable', 'it was sent elsewhere meanwhile'));
    const from = o.actor.pos;
    // Level, so that it does not nod at every step up or down.
    const way = lookRotation([to[0] - from[0], 0, to[2] - from[2]]);
    if (way) o.facing = way;
    return new Promise((done) => {
      o.goal = { pos: to, speed, waitedMs: 0, done };
    });
  }

  /** Turns its head towards a point in the room. */
  lookAt(id: string, point: unknown): WorldActor {
    const o = this.need(id);
    const at = checkPoint(point, 'at');
    const from = o.actor.pos;
    const facing = lookRotation([at[0] - from[0], at[1] - from[1], at[2] - from[2]]);
    if (!facing) throw new WorldError('invalid', 'that is where its eyes are: there is no direction to look in');
    o.facing = facing;
    return o.actor;
  }

  /** Puts it somewhere at once, for a script that moves it every tick. Ends a move and a turn that were under way. */
  setPose(id: string, pos: unknown, rot?: unknown): WorldActor {
    const o = this.need(id);
    const to = atEyeHeight(checkPoint(pos, 'pos'));
    // Under a gaze it is what lies under that is put: the head stays on what it follows.
    let turn = o.gaze?.under ?? o.actor.rot;
    if (rot !== undefined) {
      if (!Array.isArray(rot) || rot.length !== 4 || !rot.every((n) => typeof n === 'number' && Number.isFinite(n)) || Math.abs(Math.hypot(...(rot as number[])) - 1) > 0.1) {
        throw new WorldError('invalid', 'rot must be a unit quaternion [x, y, z, w]');
      }
      turn = normalised(rot as QuatTuple);
    }
    this.endMove(o, false);
    this.endTask(o, new WorldError('unavailable', 'it was put elsewhere meanwhile'));
    o.facing = null;
    if (o.gaze) o.gaze.under = turn;
    o.actor = { ...o.actor, pos: to, rot: o.gaze ? o.actor.rot : turn };
    o.dirty = true;
    return o.actor;
  }

  /**
   * Has its head follow a point for a while, on top of whatever it does: call it with where the point is now as
   * often as that changes. Null ends it, and the head turns back to how it would be had this never been: where it
   * was told to look meanwhile (`lookAt`, `moveTo`, `setPose`) was kept underneath and stands. It moves nothing but
   * the head, and is for the page itself (eye contact with the player who speaks to it), not for agents or scripts.
   * False: there is no such puppet of this side's.
   */
  setGaze(id: string, at: Vec3Tuple | null): boolean {
    const o = this.own.get(id);
    if (!o) return false;
    if (at === null) {
      if (o.gaze) o.gaze.at = null;
    } else if (at.every((n) => Number.isFinite(n))) {
      if (o.gaze) o.gaze.at = [at[0], at[1], at[2]];
      else o.gaze = { at: [at[0], at[1], at[2]], under: o.actor.rot };
    }
    return true;
  }

  /** Whether its head follows a point now (`setGaze`); false too while it turns back. */
  gazing(id: string): boolean {
    return this.own.get(id)?.gaze?.at != null;
  }

  // --- This side's hands.

  /** What each hand of a puppet has in it. */
  holding(id: string): Partial<Record<HandName, string>> {
    const o = this.own.get(id);
    const out: Partial<Record<HandName, string>> = {};
    if (o) for (const name of HANDS) if (o.hands[name].hold) out[name] = o.hands[name].hold!.id;
    return out;
  }

  /**
   * Takes an entity into a hand: goes to it if it is out of reach, holds the hand out, and takes it. Answers when
   * it has it; throws at once for what cannot be, and later when it got away or took too long.
   */
  grab(id: string, entity: unknown, hand?: unknown): Promise<HandResult> {
    const o = this.need(id);
    const world = this.world();
    if (typeof entity !== 'string') throw new WorldError('invalid', 'entity must be the id of an entity');
    const thing = world.thing(entity);
    if (!thing) throw new WorldError('not_found', `there is no entity "${entity}"`);
    if (!thing.grabbable) throw new WorldError('invalid', `"${entity}" is not grabbable: set grabbable on it first`);
    if (thing.inPlayersHand) throw new WorldError('unavailable', `the player holds "${entity}"`);
    const name = handName(hand) ?? ([...HANDS].reverse().find((h) => !o.hands[h].hold && o.task?.hand !== h) as HandName | undefined);
    if (!name) throw new WorldError('unavailable', 'both its hands are full: release one first');
    if (o.hands[name].hold) throw new WorldError('unavailable', `its ${name} hand holds "${o.hands[name].hold!.id}": release that first`);
    return this.begin(o, { hand: name, kind: 'take', entity, at: null });
  }

  /**
   * Lets go of what a hand holds, where it is, or at `at`: it goes there if that is out of reach, holds the hand
   * out, and lets go without a push.
   */
  release(id: string, hand?: unknown, at?: unknown): Promise<HandResult> {
    const o = this.need(id);
    const name = this.full(o, hand);
    if (at === undefined || at === null) {
      this.endTask(o, new WorldError('unavailable', 'it was told to let go meanwhile'));
      return Promise.resolve({ hand: name, holding: null, released: this.drop(o, name, [0, 0, 0])! });
    }
    return this.begin(o, { hand: name, kind: 'put', entity: o.hands[name].hold!.id, at: checkPoint(at, 'at') });
  }

  /** Throws what a hand holds for it to come down at `at`, turned that way. `speed`: m/s; without it, as little as gets there. */
  throwAt(id: string, at: unknown, hand?: unknown, speed?: unknown): ThrowResult {
    const o = this.need(id);
    const name = this.full(o, hand);
    const to = checkPoint(at, 'at');
    if (speed !== undefined && (typeof speed !== 'number' || !(speed > 0 && speed <= THROW_SPEED.max))) {
      throw new WorldError('invalid', `speed must be above 0 and at most ${THROW_SPEED.max} metres a second`);
    }
    this.endTask(o, new WorldError('unavailable', 'it was told to throw meanwhile'));
    const from = o.hands[name].pos;
    const { velocity, reaches } = throwVelocity(from, to, this.world().gravity(), speed as number | undefined, THROW_SPEED.max);
    const way = lookRotation([to[0] - o.actor.pos[0], 0, to[2] - o.actor.pos[2]]);
    if (way) o.facing = way;
    return { hand: name, holding: null, released: this.drop(o, name, velocity)!, velocity, reaches };
  }

  /**
   * Holds a hand out to a point, as far as it reaches, and what it holds with it: to point at something, or for a
   * script that steers the hand every tick. `at` null: back to its side.
   */
  reach(id: string, at: unknown, hand?: unknown): WorldActor {
    const o = this.need(id);
    const name = handName(hand) ?? 'right';
    if (o.task?.hand === name) this.endTask(o, new WorldError('unavailable', 'its hand was sent elsewhere meanwhile'));
    const h = o.hands[name];
    h.target = at === null || at === undefined ? null : checkPoint(at, 'at');
    h.home = false;
    return o.actor;
  }

  /**
   * What a puppet catches by itself from now on: a thing of these that flies within reach of a free hand is met by
   * that hand and taken. With `move` the puppet goes to where one comes down, if it gets there in time at `speed`.
   * Null: nothing any more. Returns the order as it stands.
   */
  setCatch(id: string, order: { entities?: unknown; tag?: unknown; hand?: unknown; move?: unknown; speed?: unknown } | null): CatchOrder | null {
    const o = this.need(id);
    this.world();
    if (o.chasing) this.endMove(o, false);
    o.chasing = false;
    if (order === null) return (o.catches = null);
    const { entities, tag, move = false, speed = ACTOR_SPEED.default } = order;
    if (entities !== undefined && (!Array.isArray(entities) || entities.length > CATCH_MAX_ENTITIES || !entities.every((e) => typeof e === 'string' && WORLD_ID_PATTERN.test(e)))) {
      throw new WorldError('invalid', `entities must be at most ${CATCH_MAX_ENTITIES} ids of entities`);
    }
    if (tag !== undefined && (typeof tag !== 'string' || !WORLD_ID_PATTERN.test(tag))) throw new WorldError('invalid', 'tag must be a tag as entities have them');
    if (!(entities as string[] | undefined)?.length && tag === undefined) throw new WorldError('invalid', 'say what to catch: entities, a tag, or both');
    if (typeof move !== 'boolean') throw new WorldError('invalid', 'move must be true or false');
    if (typeof speed !== 'number' || !(speed >= ACTOR_SPEED.min && speed <= ACTOR_SPEED.max)) {
      throw new WorldError('invalid', `speed must be ${ACTOR_SPEED.min} to ${ACTOR_SPEED.max} metres a second`);
    }
    const hand = handName(order.hand);
    return (o.catches = {
      ...(entities && (entities as string[]).length > 0 ? { entities: [...(entities as string[])] } : {}),
      ...(tag === undefined ? {} : { tag: tag as string }),
      ...(hand ? { hand } : {}),
      move,
      speed,
    });
  }

  /** What a puppet catches by itself, if anything. */
  catchOf(id: string): CatchOrder | null {
    return this.own.get(id)?.catches ?? null;
  }

  /** Where each thing that somebody catches was a frame ago, and how fast it goes. */
  private readonly flights = new Map<string, { pos: Vec3Tuple; vel: Vec3Tuple; frame: number }>();
  private frame = 0;

  /** How fast a thing goes now, from where it was a frame ago: whoever simulates it, and without asking the engine. */
  private velocityOf(id: string, pos: Vec3Tuple, dtSec: number): Vec3Tuple | null {
    const had = this.flights.get(id);
    if (had?.frame === this.frame) return had.vel;
    const fresh = had?.frame === this.frame - 1 && dtSec > 0;
    const vel: Vec3Tuple = fresh ? [(pos[0] - had.pos[0]) / dtSec, (pos[1] - had.pos[1]) / dtSec, (pos[2] - had.pos[2]) / dtSec] : [0, 0, 0];
    this.flights.set(id, { pos: [...pos], vel, frame: this.frame });
    return fresh ? vel : null;
  }

  /** One frame of catching: finds the thing that can be met soonest, and sends a hand, or the puppet, to meet it. */
  private watch(o: Own, dtSec: number): void {
    for (const [id, left] of o.letGo) {
      if (left > dtSec) o.letGo.set(id, left - dtSec);
      else o.letGo.delete(id);
    }
    const world = this.opts.world;
    const order = o.catches;
    for (const name of HANDS) {
      const h = o.hands[name];
      if (h.catching) h.target = null;
      h.catching = false;
    }
    const chased = o.chasing;
    o.chasing = false;
    const stop = (): void => {
      if (chased) o.goal = null;
    };
    // Where it was sent it goes: it runs after a thing only when it has nowhere else to be.
    const mayGo = order?.move === true && (!o.goal || chased);
    if (!order || !world || o.task) return stop();
    const free = HANDS.filter((name) => !o.hands[name].hold && o.hands[name].target === null && (!order.hand || order.hand === name));
    if (free.length === 0) return stop();
    const ids = new Set([...(order.entities ?? []), ...(order.tag ? (world.tagged?.(order.tag) ?? []) : [])]);
    const gravity = world.gravity();
    const from = shoulders(o.actor.pos);
    let best: { id: string; t: number; at: Vec3Tuple; hand: HandName; go: Vec3Tuple | null } | null = null;
    for (const id of ids) {
      const thing = world.thing(id);
      if (!thing || !thing.grabbable || !thing.free || thing.inPlayersHand) continue;
      const vel = this.velocityOf(id, thing.pos, dtSec);
      if (o.letGo.has(id) || !vel) continue;
      // In a hand already, whatever it does: taken.
      const near = free.find((name) => dist(o.hands[name].pos, thing.pos) <= CATCH_M);
      if (near && Math.hypot(...vel) >= FLYING_MPS && world.grab(id)) {
        o.hands[near].hold = { id, rot: thing.rot };
        world.emit('grab', id, o.actor.id, undefined, true);
        return stop();
      }
      if (Math.hypot(...vel) < FLYING_MPS) continue;
      for (let t = AHEAD_STEP_S; t <= AHEAD_S && (!best || t < best.t); t += AHEAD_STEP_S) {
        const at: Vec3Tuple = [thing.pos[0] + vel[0] * t, thing.pos[1] + vel[1] * t - 0.5 * gravity * t * t, thing.pos[2] + vel[2] * t];
        if (at[1] < 0.03) break; // On the floor by then: what it does after is not known.
        const off = dist(from, at);
        // The hand that gets there first, if one does.
        const hand = free.filter((name) => dist(o.hands[name].pos, at) <= CATCH_HAND_SPEED * t + CATCH_M / 2).sort((a, b) => dist(o.hands[a].pos, at) - dist(o.hands[b].pos, at))[0];
        if (off <= HAND_REACH_M && hand) {
          best = { id, t, at, hand, go: null };
          break;
        }
        if (!mayGo) continue;
        // Out of reach from here: where it would have to stand, and whether it gets there by then.
        const short = off - (HAND_REACH_M - 0.15);
        if (short > order.speed * t) continue;
        const k = Math.max(0, short) / off;
        const go = atEyeHeight([o.actor.pos[0] + (at[0] - from[0]) * k, o.actor.pos[1] + (at[1] - from[1]) * k, o.actor.pos[2] + (at[2] - from[2]) * k]);
        if (dist(shoulders(go), at) > HAND_REACH_M) continue; // Too high or too low for it.
        best = { id, t, at, hand: hand ?? free[0], go };
        break;
      }
    }
    if (!best) return stop();
    const h = o.hands[best.hand];
    h.catching = true;
    h.home = false;
    h.target = best.at;
    if (best.go) {
      o.chasing = true;
      if (!o.goal || dist(o.goal.pos, best.go) > 0.03) o.goal = { pos: best.go, speed: order.speed, waitedMs: 0, done: null };
    } else stop();
  }

  /** The player took `entity` into their own hand: a puppet that held it no longer does. */
  taken(entity: string): void {
    for (const o of this.own.values()) {
      for (const name of HANDS) if (o.hands[name].hold?.id === entity) o.hands[name].hold = null;
      if (o.task?.entity === entity) this.endTask(o, new WorldError('unavailable', `the player took "${entity}"`));
    }
  }

  private world(): HandWorld {
    if (!this.opts.world) throw new WorldError('unavailable', 'there is nothing here for hands to take');
    return this.opts.world;
  }

  /** The hand that is meant, which must hold something. */
  private full(o: Own, hand: unknown): HandName {
    const name = handName(hand) ?? ([...HANDS].reverse().find((h) => o.hands[h].hold) as HandName | undefined);
    if (!name || !o.hands[name].hold) throw new WorldError('unavailable', name ? `its ${name} hand is empty` : 'its hands are empty');
    return name;
  }

  private begin(o: Own, task: Omit<Task, 'waitedMs' | 'done'>): Promise<HandResult> {
    this.endTask(o, new WorldError('unavailable', 'it was told to do something else meanwhile'));
    this.endMove(o, false);
    return new Promise((resolve, reject) => {
      o.task = { ...task, waitedMs: 0, done: (r) => (r instanceof WorldError ? reject(r) : resolve(r)) };
    });
  }

  private endTask(o: Own, result: HandResult | WorldError): void {
    const { task } = o;
    if (!task) return;
    o.task = null;
    o.goal = null;
    // An empty hand goes back to its side; a full one stays where it was held out.
    if (!o.hands[task.hand].hold) o.hands[task.hand].target = null;
    task.done(result);
  }

  /** Lets go of what the hand holds, with that push. Returns what it was. */
  private drop(o: Own, name: HandName, linvel: Vec3Tuple): string | null {
    const h = o.hands[name];
    const { hold } = h;
    if (!hold) return null;
    h.hold = null;
    h.target = null;
    const world = this.opts.world;
    o.letGo.set(hold.id, OWN_THROW_S);
    if (world?.isHeld(hold.id)) {
      world.release(hold.id, linvel, [0, 0, 0]);
      world.emit('release', hold.id, o.actor.id, linvel);
    }
    return hold.id;
  }

  /** One frame of what a hand is on its way to do. */
  private work(o: Own, dtSec: number): void {
    const { task } = o;
    const world = this.opts.world;
    if (!task || !world) return;
    const h = o.hands[task.hand];
    let to = task.at;
    if (task.kind === 'take') {
      const thing = world.thing(task.entity);
      if (!thing || !thing.grabbable) return this.endTask(o, new WorldError('not_found', `"${task.entity}" is gone, or no longer grabbable`));
      if (thing.inPlayersHand) return this.endTask(o, new WorldError('unavailable', `the player took "${task.entity}"`));
      to = thing.pos;
    } else if (h.hold?.id !== task.entity) {
      return this.endTask(o, new WorldError('unavailable', `it no longer holds "${task.entity}"`));
    }
    task.waitedMs += dtSec * 1000;
    if (task.waitedMs >= HAND_WAIT_MS) return this.endTask(o, new WorldError('unavailable', 'it did not get there in 12 seconds'));
    const at = to!;
    if (dist(shoulders(o.actor.pos), at) > HAND_REACH_M - 0.05) {
      // Out of reach: a step short of it, its eyes a little above, coming from where it is now.
      const [dx, dz] = [o.actor.pos[0] - at[0], o.actor.pos[2] - at[2]];
      const flat = Math.hypot(dx, dz) || 1;
      const stand = atEyeHeight([at[0] + (dx / flat) * STAND_OFF_M, at[1] + 0.35, at[2] + (dz / flat) * STAND_OFF_M]);
      if (!o.goal || dist(o.goal.pos, stand) > 0.05) {
        o.goal = { pos: stand, speed: ACTOR_SPEED.default, waitedMs: 0, done: null };
        const way = lookRotation([at[0] - o.actor.pos[0], 0, at[2] - o.actor.pos[2]]);
        if (way) o.facing = way;
      }
      return;
    }
    o.goal = null;
    h.target = at;
    h.home = false;
    if (dist(h.pos, at) > TAKE_M) return;
    if (task.kind === 'put') return this.endTask(o, { hand: task.hand, holding: null, released: this.drop(o, task.hand, [0, 0, 0])! });
    // From another of this side's puppets it changes hands without being let go of.
    for (const other of this.own.values()) for (const name of HANDS) if (other.hands[name].hold?.id === task.entity) other.hands[name].hold = null;
    if (!world.grab(task.entity)) return this.endTask(o, new WorldError('unavailable', `"${task.entity}" could not be taken: the friend has it`));
    h.hold = { id: task.entity, rot: world.thing(task.entity)?.rot ?? [0, 0, 0, 1] };
    h.target = null;
    world.emit('grab', task.entity, o.actor.id);
    this.endTask(o, { hand: task.hand, holding: task.entity });
  }

  /** One frame of the hands themselves: each goes to where it is wanted, and takes along what it holds. */
  private moveHands(o: Own, dtSec: number): void {
    const { pos, rot } = o.actor;
    const world = this.opts.world;
    let away = false;
    for (const name of HANDS) {
      const h = o.hands[name];
      if (h.hold && !world?.isHeld(h.hold.id)) h.hold = null; // The friend took it, or it is gone.
      const from = shoulders(pos);
      let want = h.target ?? handRest(pos, rot, name, h.hold !== null);
      const far = dist(from, want);
      if (far > HAND_REACH_M) want = [from[0] + ((want[0] - from[0]) / far) * HAND_REACH_M, from[1] + ((want[1] - from[1]) / far) * HAND_REACH_M, from[2] + ((want[2] - from[2]) / far) * HAND_REACH_M];
      const left = dist(h.pos, want);
      const stride = (h.catching ? CATCH_HAND_SPEED : HAND_SPEED) * dtSec;
      // By its side it is part of the body; on its way it has a speed, on top of being taken along.
      const next: Vec3Tuple = h.home || left <= stride ? [...want] : [h.pos[0] + ((want[0] - h.pos[0]) / left) * stride, h.pos[1] + ((want[1] - h.pos[1]) / left) * stride, h.pos[2] + ((want[2] - h.pos[2]) / left) * stride];
      // A body that goes faster than its hands drags them along.
      const out = dist(from, next);
      if (out > HAND_REACH_M + 0.05) for (let i = 0; i < 3; i++) next[i] = from[i] + ((next[i] - from[i]) / out) * (HAND_REACH_M + 0.05);
      if (next[0] !== h.pos[0] || next[1] !== h.pos[1] || next[2] !== h.pos[2]) {
        h.pos = next;
        o.dirty = true;
      }
      h.home = h.target === null && !h.hold && (h.home || left <= stride);
      if (!h.home) away = true;
      if (h.hold) world?.moveHeld(h.hold.id, h.pos, h.hold.rot);
    }
    const had = o.actor.hands !== undefined;
    if (away) o.actor = { ...o.actor, hands: [o.hands.left.pos, o.hands.right.pos] };
    else if (had) {
      const { hands: _hands, ...rest } = o.actor;
      o.actor = rest;
      o.dirty = true;
    }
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
      if (this.theirs.delete(m.id)) {
        debugEvent('puppet.removed', { puppet: m.id, friends: true });
        this.opts.onChange?.();
      }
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
      debugEvent('puppet.made', { puppet: m.id, name: actor.name, body: actor.agent === true, friends: true });
      this.opts.onChange?.();
    }
    return true;
  }

  /** The other side is gone, and its puppets with it. */
  peerClosed(): void {
    if (this.theirs.size === 0) return;
    debugEvent('puppet.removed', { puppets: [...this.theirs.keys()], friends: true, why: 'the friend left' });
    this.theirs.clear();
    this.opts.onChange?.();
  }

  // --- Both.

  /**
   * The other side cannot be reached for now: its puppets are not shown, and are kept for when it is again. One
   * that is gone for good is `peerClosed`'s.
   */
  setPeerAway(away: boolean): void {
    if (this.peerAway === away) return;
    this.peerAway = away;
    if (this.theirs.size > 0) this.opts.onChange?.();
  }

  /** Every puppet as it is to be drawn now, and whether it is this side's. */
  shown(): Array<{ actor: WorldActor; own: boolean }> {
    const theirs = this.peerAway ? [] : [...this.theirs.values()];
    return [...[...this.own.values()].map((o) => ({ actor: o.actor, own: true })), ...theirs.map((t) => ({ actor: t.shown, own: false }))];
  }

  /** Call once a frame. */
  update(dtSec: number, nowMs: number): void {
    this.frame++;
    for (const o of this.own.values()) {
      this.work(o, dtSec);
      this.watch(o, dtSec);
      this.step(o, dtSec);
      this.moveHands(o, dtSec);
      const state = nowMs < o.lookingUntilMs ? 'looking' : o.base;
      if (state !== o.actor.state) {
        o.actor = { ...o.actor, state };
        // What it does is told at once: a flash that comes late says nothing.
        this.tell(o, nowMs);
      } else if ((o.dirty && nowMs - o.sentMs >= ACTOR_SEND_MS) || nowMs - o.sentMs >= ACTOR_RETELL_MS) this.tell(o, nowMs);
    }
    const t = 1 - Math.exp(-FOLLOW_PER_S * Math.max(0, dtSec));
    for (const their of this.theirs.values()) {
      const { actor, shown } = their;
      their.shown = {
        ...actor,
        pos: mix(shown.pos, actor.pos, t),
        rot: slerp(shown.rot, actor.rot, t),
        // A hand that was by its side comes from there.
        ...(actor.hands ? { hands: [0, 1].map((i) => mix(handsOf(shown)[i], actor.hands![i], t)) as [Vec3Tuple, Vec3Tuple] } : {}),
      };
      if (!actor.hands) delete their.shown.hands;
    }
  }

  /** The other side's are forgotten and this side's stand still; nothing is sent. For a page that hands over or closes. */
  dispose(): void {
    for (const o of this.own.values()) {
      this.endMove(o, false);
      this.endTask(o, new WorldError('unavailable', 'the page is closing'));
      for (const name of HANDS) this.drop(o, name, [0, 0, 0]);
    }
    this.own.clear();
    this.theirs.clear();
  }

  private need(id: string): Own {
    const o = this.own.get(id);
    if (!o) throw new WorldError('not_found', `there is no puppet "${id}" of this player's`);
    return o;
  }

  private step(o: Own, dtSec: number): void {
    let { pos } = o.actor;
    const { gaze } = o;
    // What it is told turns it as ever; under a gaze that is kept below, and the head has its own way.
    let rot = gaze ? gaze.under : o.actor.rot;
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
    if (gaze) {
      gaze.under = rot;
      // From where its eyes are now, so that it keeps on the point while it goes somewhere.
      const want = gaze.at ? (lookRotation(sub(gaze.at, pos)) ?? o.actor.rot) : rot;
      const left = angleBetween(o.actor.rot, want);
      if (left <= FACING_RAD) {
        // On it: the same rotation as before unless it moved, so that a head that is still tells nothing.
        rot = gaze.at ? (left > GAZE_STILL_RAD ? want : o.actor.rot) : rot;
        if (!gaze.at) o.gaze = null;
      } else rot = slerp(o.actor.rot, want, Math.min(1, (TURN_RAD_S * dtSec) / left));
    }
    if (pos !== o.actor.pos || rot !== o.actor.rot) {
      o.actor = { ...o.actor, pos, rot };
      o.dirty = true;
    }
    if (goal && pos === goal.pos) this.endMove(o, true);
  }

  private endMove(o: Own, arrived: boolean): void {
    const { goal } = o;
    o.chasing = false;
    o.goal = null;
    goal?.done?.({ pos: o.actor.pos, arrived });
  }

  private tell(o: Own, nowMs: number): void {
    o.dirty = false;
    o.sentMs = nowMs;
    this.opts.send({ type: 'world_actor', ...o.actor });
  }
}

const mix = (a: Vec3Tuple, b: Vec3Tuple, t: number): Vec3Tuple => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
export const shoulders = (pos: Vec3Tuple): Vec3Tuple => [pos[0], pos[1] - SHOULDER_DROP_M, pos[2]];

function handName(hand: unknown): HandName | undefined {
  if (hand === undefined || hand === null) return undefined;
  if (hand !== 'left' && hand !== 'right') throw new WorldError('invalid', 'hand must be "left" or "right"');
  return hand;
}

function nameOf(name: string): string {
  return [...name.trim()].slice(0, WORLD_MAX_ACTOR_NAME_CHARS).join('') || 'Agent';
}
