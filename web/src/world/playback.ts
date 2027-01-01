/**
 * Playing back what the other side simulates: when each of its packets was sent, as well as that
 * can be told, and the recent poses of a body by those times.
 */
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { WORLD_STATE_HZ, type BodyPose, type BodyState } from './types.ts';

/** The other side's bodies are shown this far in the past, so there is usually a next pose to move to. */
export const PLAYBACK_DELAY_MS = 100;
export const STATE_INTERVAL_MS = 1000 / WORLD_STATE_HZ;
/** Moving further than this beyond what its speed explains is a teleport, not motion. */
export const SNAP_M = 1;
/** How long a body keeps going by its last velocity when packets stop. */
const EXTRAPOLATE_MS = 100;
/** The part of a packet's being early or late that is taken for a change of the connection. */
const TIMELINE_FOLLOW = 0.1;
/** A packet is never taken to have been held back for longer than this, */
const TIMELINE_MAX_LATE_MS = 40;
/** or to have come this much sooner than others do: none comes before it was sent. */
const TIMELINE_MAX_EARLY_MS = 15;
/** After a pause this long, or so many packets lost, the times start over. */
const TIMELINE_RESET_MS = 250;
const TIMELINE_MAX_LOST = 7;

/**
 * Packets carry no time, and come unevenly: the network holds some back, and a busy page reads them
 * late. Played back by when they came, a body that flies evenly speeds up and slows down. But they
 * are numbered and sent at an even rate (`backdate` in worldRuntime.ts), so their times are, too.
 */
export class PacketTimeline {
  private seq = -1;
  private stampMs = 0;
  private cameMs = -Infinity;
  private split = false;

  /** The time of packet `seq`, which came at `nowMs`, on this page's clock. `split`: full, so more were sent with it. */
  stamp(seq: number, nowMs: number, split = false): number {
    const ahead = ((seq - this.seq + 0x8000) & 0xffff) - 0x8000;
    const known = this.seq >= 0 && nowMs - this.cameMs <= TIMELINE_RESET_MS && Math.abs(ahead) <= TIMELINE_MAX_LOST;
    const due = this.stampMs + ahead * STATE_INTERVAL_MS;
    // It was overtaken by a later one.
    if (known && ahead <= 0) return due;
    let stamp = nowMs;
    if (known && !split && !this.split) {
      stamp = due + (nowMs - due) * TIMELINE_FOLLOW;
      stamp = Math.max(nowMs - TIMELINE_MAX_LATE_MS, Math.min(nowMs + TIMELINE_MAX_EARLY_MS, stamp));
    }
    this.seq = seq;
    this.split = split;
    this.stampMs = stamp;
    this.cameMs = nowMs;
    return stamp;
  }
}

/** How unlike the straight way a speed may be (as a part of that way) for the curve through both to be taken. */
const CURVE_MAX = 0.5;

/**
 * How far to leave the straight line between two poses at part `t` of the way, for one axis: the
 * cubic that has the body's speed at either end. `bendA` and `bendB` are what the two speeds would
 * have carried it over the whole way, less the way itself.
 */
export function bend(t: number, bendA: number, bendB: number): number {
  const s = 1 - t;
  return t * s * (s * bendA - t * bendB);
}

/** Whether the speed at one end fits the way taken: not where the body was hit, stopped or set going in between. */
export function fits(bx: number, by: number, bz: number, way: number): boolean {
  return Math.hypot(bx, by, bz) <= CURVE_MAX * way;
}

interface Sample {
  timeMs: number;
  pos: Vec3Tuple;
  rot: QuatTuple;
  linvel: Vec3Tuple;
  sleeping: boolean;
}

const BUFFER_SIZE = 16;

/** Recent poses of one body the other side simulates. Allocates only when created. */
export class PoseBuffer {
  private readonly samples: Sample[] = Array.from({ length: BUFFER_SIZE }, () => ({
    timeMs: 0,
    pos: [0, 0, 0],
    rot: [0, 0, 0, 1],
    linvel: [0, 0, 0],
    sleeping: false,
  }));
  private head = 0;
  private count = 0;

  get size(): number {
    return this.count;
  }

  private at(i: number): Sample {
    return this.samples[(this.head - this.count + i + BUFFER_SIZE) % BUFFER_SIZE];
  }

  clear(): void {
    this.count = 0;
  }

  /** Where the newest pose has the body at `timeMs`, going on by its speed for a short while. False without one. */
  latest(timeMs: number, out: BodyPose): boolean {
    if (this.count === 0) return false;
    const { timeMs: at } = this.at(this.count - 1);
    this.sample(Math.max(at, Math.min(at + 2 * STATE_INTERVAL_MS, timeMs)), out);
    return true;
  }

  push(timeMs: number, state: Pick<BodyState, 'pos' | 'rot' | 'linvel' | 'sleeping'>): void {
    let time = timeMs;
    if (this.count > 0) {
      const last = this.at(this.count - 1);
      // It was resting until now: start moving from there now, not since the last packet.
      if (time - last.timeMs > PLAYBACK_DELAY_MS * 1.5) last.timeMs = time - STATE_INTERVAL_MS;
      time = Math.max(time, last.timeMs + 1);
    }
    const s = this.samples[this.head];
    this.head = (this.head + 1) % BUFFER_SIZE;
    this.count = Math.min(BUFFER_SIZE, this.count + 1);
    s.timeMs = time;
    for (let i = 0; i < 3; i++) {
      s.pos[i] = state.pos[i];
      s.linvel[i] = state.linvel[i];
    }
    for (let i = 0; i < 4; i++) s.rot[i] = state.rot[i];
    s.sleeping = state.sleeping;
  }

  /** Writes the pose at `timeMs` into `out`; true once there is nothing further to play. */
  sample(timeMs: number, out: BodyPose): boolean {
    if (this.count === 0) return true;
    let i = this.count - 1;
    while (i > 0 && this.at(i).timeMs > timeMs) i--;
    const a = this.at(i);
    const b = i + 1 < this.count ? this.at(i + 1) : null;
    if (!b || timeMs <= a.timeMs) {
      const past = a.sleeping ? 0 : Math.max(0, timeMs - a.timeMs);
      const ahead = Math.min(past, EXTRAPOLATE_MS) / 1000;
      for (let k = 0; k < 3; k++) {
        out.pos[k] = a.pos[k] + a.linvel[k] * ahead;
        out.linvel[k] = past > EXTRAPOLATE_MS ? 0 : a.linvel[k];
      }
      for (let k = 0; k < 4; k++) out.rot[k] = a.rot[k];
      out.sleeping = a.sleeping;
      return !b && timeMs >= a.timeMs && (a.sleeping || past > EXTRAPOLATE_MS);
    }
    const span = b.timeMs - a.timeMs;
    const dx = b.pos[0] - a.pos[0];
    const dy = b.pos[1] - a.pos[1];
    const dz = b.pos[2] - a.pos[2];
    const speed = Math.max(
      Math.hypot(a.linvel[0], a.linvel[1], a.linvel[2]),
      Math.hypot(b.linvel[0], b.linvel[1], b.linvel[2]),
    );
    const way = Math.hypot(dx, dy, dz);
    const t = way > SNAP_M + (speed * 2 * span) / 1000 ? 1 : (timeMs - a.timeMs) / span;
    const s = 1 - t;
    const sec = span / 1000;
    const curved =
      fits(a.linvel[0] * sec - dx, a.linvel[1] * sec - dy, a.linvel[2] * sec - dz, way) &&
      fits(b.linvel[0] * sec - dx, b.linvel[1] * sec - dy, b.linvel[2] * sec - dz, way);
    for (let k = 0; k < 3; k++) {
      const d = b.pos[k] - a.pos[k];
      out.pos[k] = a.pos[k] * s + b.pos[k] * t;
      if (curved) out.pos[k] += bend(t, a.linvel[k] * sec - d, b.linvel[k] * sec - d);
      out.linvel[k] = a.linvel[k] * s + b.linvel[k] * t;
    }
    const same = a.rot[0] * b.rot[0] + a.rot[1] * b.rot[1] + a.rot[2] * b.rot[2] + a.rot[3] * b.rot[3];
    const u = same < 0 ? -t : t;
    let len = 0;
    for (let k = 0; k < 4; k++) {
      out.rot[k] = a.rot[k] * s + b.rot[k] * u;
      len += out.rot[k] * out.rot[k];
    }
    len = Math.sqrt(len) || 1;
    for (let k = 0; k < 4; k++) out.rot[k] /= len;
    out.sleeping = false;
    return false;
  }
}
