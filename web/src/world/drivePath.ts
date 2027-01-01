/**
 * The way a body takes through the poses a rule script gives it (`WorldRuntime.drive`).
 *
 * A script gives a pose at up to 30 Hz and frames come faster, at a rate 30 does not divide: at 72
 * frames a second two and three frames lie between two poses in turn, and each pose is as far from
 * the last as the script's time went on. Going to each pose over a fixed time shows that as a body
 * that speeds up and slows down several times a second. So the poses are kept with the time they
 * are for and the body is shown where it was a short time ago, between the two poses around that
 * time: its speed on the screen is then the script's. The way between two poses is bent by the one
 * before them, or a ball in flight would turn a corner at every pose.
 *
 * A script runs on a thread of its own and its answer may come a frame late. The pose still counts
 * for the time it was asked for, and while a script is late the body is shown a little further behind.
 */
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { bend, fits } from './playback.ts';

/**
 * How far behind its newest pose a driven body is shown. Longer than the longest time between two
 * poses of a script that ticks on time (41.7 ms at 72 frames a second), or it would wait for the
 * next one.
 */
export const DRIVE_DELAY_SEC = 0.045;
/** The most that late answers add to it. */
const LATE_MAX_SEC = 0.06;
/** How much slower the body is shown to fall back that far, and how much faster to catch up again. */
const FALL_BACK = 0.08;
const CATCH_UP = 0.03;
/** It takes about this long to get there, more and more gently. */
const EASE_SEC = 0.12;
/** How long a late answer counts: the lateness allowed for halves in this time. */
const LATE_HALF_SEC = 2;
/** Poses kept: those of the longest delay and the two before them. */
const KEYS = 8;

/** Two times closer than this are the same one. */
const SAME_SEC = 1e-6;
/** The shortest time in which a body that waited goes to its next pose. */
const LEAST_SEC = 0.01;

interface Key {
  pos: Vec3Tuple;
  rot: QuatTuple;
  /** On the path's own clock, in seconds. */
  at: number;
  /** A pose of the script, not the place the body waited at before its first one. */
  given: boolean;
}

export class DrivePath {
  /** The first `count` are in use, oldest first; made once, as poses come 30 times a second. */
  private readonly keys: Key[] = Array.from({ length: KEYS }, () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], at: 0, given: false }));
  private count = 0;
  /** Counts the time the body is driven. */
  private clock = 0;
  /** The time on that clock that is shown. */
  private shown = -DRIVE_DELAY_SEC;
  /** How late answers have lately been. */
  private late = 0;

  /** Forgets the poses: the body was moved by something else. */
  clear(): void {
    this.count = 0;
  }

  /** Puts the body at a pose at once. */
  reset(pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void {
    this.count = 0;
    this.add(pos, rot, this.shown, true);
  }

  /**
   * A new pose from the script, for `agoSec` before the last frame. `nowPos` and `nowRot` are where
   * the body is shown now.
   */
  push(pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>, nowPos: Readonly<Vec3Tuple>, nowRot: Readonly<QuatTuple>, agoSec = 0): void {
    const ago = Math.min(LATE_MAX_SEC, Math.max(0, agoSec));
    const at = this.clock - ago;
    this.late = Math.max(this.late, ago);
    const last = this.count > 0 ? this.keys[this.count - 1] : null;
    // It has arrived at the last pose and waited there: it sets out from where it is.
    if (!last || this.shown >= last.at) {
      this.count = 0;
      this.add(nowPos, nowRot, Math.min(this.shown, at - LEAST_SEC), false);
    } else if (last.at >= at - SAME_SEC) {
      // A second pose for one frame replaces the first.
      this.count--;
    }
    this.add(pos, rot, at, true);
  }

  /**
   * Goes on by `dt` seconds and writes where the body is to be shown into `pos` and `rot`, which
   * are left as they are while there is no pose.
   */
  step(dt: number, pos: Vec3Tuple, rot: QuatTuple): void {
    this.clock += dt;
    this.late *= 2 ** (-dt / LATE_HALF_SEC);
    const off = this.clock - DRIVE_DELAY_SEC - this.late - (this.shown + dt);
    this.shown += dt + Math.max(-FALL_BACK * dt, Math.min(CATCH_UP * dt, (off * dt) / EASE_SEC));
    const { keys } = this;
    if (this.count === 0) return;
    const at = this.shown;
    // Not yet as far behind as late answers need: it goes on by its speed for what is missing.
    const spare = Math.max(0, -off);
    // The one before the two around that time stays, for the bend.
    while (this.count > 3 && keys[2].at <= at) this.dropOldest();
    let i = 0;
    while (i + 2 < this.count && keys[i + 1].at <= at) i++;
    const a = keys[i];
    const b = this.count > i + 1 ? keys[i + 1] : a;
    const span = b.at - a.at;
    const k = span > 0 ? Math.min(1, Math.max(0, (at - a.at) / span)) : 1;
    for (let n = 0; n < 3; n++) pos[n] = k === 1 ? b.pos[n] : a.pos[n] + (b.pos[n] - a.pos[n]) * k;
    if (i > 0 && k > 0 && k < 1) bendFrom(keys[i - 1], a, b, k, pos);
    // The way from where it waited says nothing of its speed: it may be long, and is gone in a moment.
    const over = a.given ? Math.min(at - b.at, spare) : 0;
    if (over > 0 && span > 0) for (let n = 0; n < 3; n++) pos[n] += ((b.pos[n] - a.pos[n]) / span) * over;
    // The short way round, and of length one again.
    const same = a.rot[0] * b.rot[0] + a.rot[1] * b.rot[1] + a.rot[2] * b.rot[2] + a.rot[3] * b.rot[3];
    const u = same < 0 ? -k : k;
    let len = 0;
    for (let n = 0; n < 4; n++) {
      rot[n] = a.rot[n] * (1 - k) + b.rot[n] * u;
      len += rot[n] * rot[n];
    }
    len = Math.sqrt(len) || 1;
    for (let n = 0; n < 4; n++) rot[n] /= len;
  }

  private add(pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>, at: number, given: boolean): void {
    if (this.count === KEYS) this.dropOldest();
    const key = this.keys[this.count++];
    for (let n = 0; n < 3; n++) key.pos[n] = pos[n];
    for (let n = 0; n < 4; n++) key.rot[n] = rot[n];
    key.at = at;
    key.given = given;
  }

  private dropOldest(): void {
    const { keys } = this;
    const first = keys[0];
    for (let n = 1; n < this.count; n++) keys[n - 1] = keys[n];
    keys[--this.count] = first;
  }
}

/** Bends the straight way from `a` to `b` into the curve of even acceleration through the pose before them as well. */
function bendFrom(before: Key, a: Key, b: Key, k: number, pos: Vec3Tuple): void {
  const ratio = (b.at - a.at) / (a.at - before.at);
  const part = 1 / (1 + ratio);
  // What the speed at `a` would carry it over, less the way it goes; at `b` it is as much the other way.
  const x = bendAt(before, a, b, ratio, part, 0);
  const y = bendAt(before, a, b, ratio, part, 1);
  const z = bendAt(before, a, b, ratio, part, 2);
  if (!fits(x, y, z, Math.hypot(b.pos[0] - a.pos[0], b.pos[1] - a.pos[1], b.pos[2] - a.pos[2]))) return;
  pos[0] += bend(k, x, -x);
  pos[1] += bend(k, y, -y);
  pos[2] += bend(k, z, -z);
}

function bendAt(before: Key, a: Key, b: Key, ratio: number, part: number, n: number): number {
  const way = b.pos[n] - a.pos[n];
  return ((a.pos[n] - before.pos[n]) * ratio - way) * ratio * part;
}
