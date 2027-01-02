/**
 * What a puppet perceives: the things, players and puppets near it, where they are from its point of
 * view, how they move, and what is flying towards it. For a rule script that steers a puppet each
 * tick, and for an agent that wants to know before it acts: neither should have to work this out
 * from positions (docs/EMBODIED-AGENTS.md §5).
 *
 * It reads and changes nothing. Speeds come from where a thing was a frame ago, so they are only
 * known while somebody is asking: `Senses.track` is called each frame, and does its work for a few
 * seconds after the last question.
 */
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import { WorldError } from '../types.ts';

/** How far a puppet perceives when the question does not say, and at most. */
export const SENSE_RADIUS_M = { default: 3, max: 20 } as const;
/** How many things one answer holds when the question does not say, and at most. The nearest come first. */
export const SENSE_MAX = { default: 12, max: 32 } as const;
/** Slower than this a thing is at rest: physics lets things tremble. */
export const SENSE_MOVING_MPS = 0.05;
/** How far ahead a flight is followed to see where it comes nearest. */
export const SENSE_AHEAD_S = 1.5;
/** For this long after a question the speeds of things are kept up to date. */
export const SENSE_TRACK_MS = 3000;
/** A question waits this long for speeds, of real time: a page in the background draws no frames. */
export const SENSE_WAIT_MS = 500;

/** In whose hand a thing is. */
export type Holder = { player: 'mine' | 'friend' } | { puppet: string };

export interface SensedThing {
  id: string;
  pos: Vec3Tuple;
  tags?: readonly string[];
  grabbable: boolean;
  /** Physics moves it. */
  dynamic: boolean;
  held_by?: Holder;
}

export interface SensedBeing {
  pos: Vec3Tuple;
}

export interface SenseQuestion {
  radius?: unknown;
  tag?: unknown;
  max?: unknown;
}

export interface Sight {
  /** Metres from the puppet's eyes. */
  dist: number;
  /** Degrees to the side of where it faces: 0 ahead, 90 to its right, -90 to its left, ±180 behind. */
  bearing: number;
}

export interface ThingSeen extends Sight {
  id: string;
  pos: Vec3Tuple;
  tags?: readonly string[];
  grabbable?: true;
  held_by?: Holder;
  /** A hand of the puppet gets to it from where the puppet stands. */
  in_reach: boolean;
  /** Metres a second. Left out while it is at rest. */
  vel?: Vec3Tuple;
  speed?: number;
  /** It flies, and this is where and when it comes nearest to the puppet's shoulders. */
  nearest?: { in_s: number; at: Vec3Tuple; dist: number; in_reach: boolean };
}

const round = (n: number): number => Math.round(n * 1000) / 1000;
const round3 = (v: readonly number[]): Vec3Tuple => [round(v[0]), round(v[1]), round(v[2])];
const dist = (a: readonly number[], b: readonly number[]): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Where a puppet with this rotation faces, on the floor: [x, z]. */
export function facing(rot: QuatTuple): [number, number] {
  const [x, y, z, w] = rot;
  // -Z turned by the rotation, without its height.
  const fx = -2 * (x * z + w * y);
  const fz = -(1 - 2 * (x * x + y * y));
  const len = Math.hypot(fx, fz);
  // `+ 0`: no minus zero in what a script reads.
  return len < 1e-6 ? [0, -1] : [fx / len + 0, fz / len + 0];
}

/** How far `at` is from `eyes`, and how far to the side of `face`. */
export function sight(eyes: Vec3Tuple, face: [number, number], at: readonly number[]): Sight {
  const dx = at[0] - eyes[0];
  const dz = at[2] - eyes[2];
  const ahead = dx * face[0] + dz * face[1];
  const right = dx * -face[1] + dz * face[0];
  const flat = Math.hypot(dx, dz);
  return { dist: round(dist(eyes, at)), bearing: flat < 1e-6 ? 0 : Math.round((Math.atan2(right, ahead) * 180) / Math.PI) + 0 };
}

/**
 * Where a thing that flies comes nearest to `from` in the next `SENSE_AHEAD_S`, before it reaches the floor.
 * As the catching of `Puppets` reckons: its speed now and gravity, nothing else.
 */
export function nearestPass(pos: Vec3Tuple, vel: Vec3Tuple, from: Vec3Tuple, gravity: number): { in_s: number; at: Vec3Tuple; dist: number } {
  let best = { in_s: 0, at: pos, dist: dist(pos, from) };
  for (let t = 0.05; t <= SENSE_AHEAD_S + 1e-9; t += 0.05) {
    const at: Vec3Tuple = [pos[0] + vel[0] * t, pos[1] + vel[1] * t - 0.5 * gravity * t * t, pos[2] + vel[2] * t];
    if (at[1] < 0.03) break;
    const d = dist(at, from);
    if (d < best.dist) best = { in_s: t, at, dist: d };
  }
  return { in_s: round(best.in_s), at: round3(best.at), dist: round(best.dist) };
}

function limit(value: unknown, { default: fallback, max }: { default: number; max: number }, what: string): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new WorldError('invalid', `${what} has to be a number above 0`);
  return Math.min(value, max);
}

/** How far the question asks to perceive. */
export const radiusOf = (question: SenseQuestion): number => limit(question.radius, SENSE_RADIUS_M, 'radius');

export interface SenseInput {
  /** The puppet's eyes and rotation. */
  pos: Vec3Tuple;
  rot: QuatTuple;
  /** Where its shoulders are, and how far a hand goes from there. */
  shoulders: Vec3Tuple;
  reach: number;
  /** What it holds, which is not among what it perceives. */
  holding: readonly string[];
  things: Iterable<SensedThing>;
  gravity: number;
}

/** Remembers where things were, to know how they move. */
export class Senses {
  private readonly was = new Map<string, { pos: Vec3Tuple; vel: Vec3Tuple }>();
  private wantedUntilMs = -Infinity;
  private nowMs = 0;
  /** How many frames in a row it has watched: a speed takes two. */
  private frames = 0;
  private waiting: Array<() => void> = [];

  /** Each frame. While somebody asked lately: notes where every thing is, and how fast it got there. */
  track(things: Iterable<SensedThing>, dtSec: number, nowMs: number): void {
    this.nowMs = nowMs;
    if (nowMs > this.wantedUntilMs) {
      this.was.clear();
      this.frames = 0;
      return;
    }
    const seen = new Set<string>();
    for (const { id, pos } of things) {
      seen.add(id);
      const had = this.was.get(id);
      const vel: Vec3Tuple = had && dtSec > 0 ? [(pos[0] - had.pos[0]) / dtSec, (pos[1] - had.pos[1]) / dtSec, (pos[2] - had.pos[2]) / dtSec] : [0, 0, 0];
      this.was.set(id, { pos: [...pos], vel });
    }
    for (const id of this.was.keys()) if (!seen.has(id)) this.was.delete(id);
    if (++this.frames >= 2) for (const done of this.waiting.splice(0)) done();
  }

  /** Resolves once speeds are known: at once while they are being kept, else two frames on, or without them if no frame comes. */
  ready(): Promise<void> {
    this.wantedUntilMs = this.nowMs + SENSE_TRACK_MS;
    if (this.frames >= 2) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiting = this.waiting.filter((w) => w !== done);
        resolve();
      }, SENSE_WAIT_MS);
      this.waiting.push(done);
    });
  }

  /** Nobody will be told: the page lets go of the world. */
  clear(): void {
    this.was.clear();
    this.frames = 0;
    for (const done of this.waiting.splice(0)) done();
  }

  /** What the puppet perceives now. Throws on a question that makes no sense. */
  things(input: SenseInput, question: SenseQuestion = {}): { things: ThingSeen[]; more: number } {
    const radius = radiusOf(question);
    const max = Math.floor(limit(question.max, SENSE_MAX, 'max'));
    if (question.tag !== undefined && question.tag !== null && typeof question.tag !== 'string') throw new WorldError('invalid', 'tag has to be text');
    const tag = typeof question.tag === 'string' ? question.tag : null;
    const face = facing(input.rot);
    const found: ThingSeen[] = [];
    for (const thing of input.things) {
      if (input.holding.includes(thing.id)) continue;
      if (tag !== null && !thing.tags?.includes(tag)) continue;
      const seen = sight(input.pos, face, thing.pos);
      if (seen.dist > radius) continue;
      const vel = this.was.get(thing.id)?.vel ?? [0, 0, 0];
      const speed = Math.hypot(...vel);
      const moving = speed >= SENSE_MOVING_MPS;
      const flies = moving && thing.dynamic && thing.held_by === undefined;
      const pass = flies ? nearestPass(thing.pos, vel, input.shoulders, input.gravity) : null;
      found.push({
        id: thing.id,
        pos: round3(thing.pos),
        ...seen,
        ...(thing.tags?.length ? { tags: thing.tags } : {}),
        ...(thing.grabbable ? { grabbable: true as const } : {}),
        ...(thing.held_by !== undefined ? { held_by: thing.held_by } : {}),
        in_reach: dist(thing.pos, input.shoulders) <= input.reach,
        ...(moving ? { vel: round3(vel), speed: round(speed) } : {}),
        // Only what comes closer is worth telling of.
        ...(pass && pass.in_s > 0 ? { nearest: { ...pass, in_reach: pass.dist <= input.reach } } : {}),
      });
    }
    found.sort((a, b) => a.dist - b.dist);
    return { things: found.slice(0, max), more: Math.max(0, found.length - max) };
  }
}
