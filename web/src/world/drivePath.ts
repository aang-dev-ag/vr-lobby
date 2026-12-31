/**
 * The way a body takes through the poses a rule script gives it (`WorldRuntime.drive`).
 *
 * A script gives a pose at up to 30 Hz and frames come faster, at a rate 30 does not divide: at 72
 * frames a second two and three frames lie between two poses in turn, and each pose is as far from
 * the last as the script's time went on. Going to each pose over a fixed time shows that as a body
 * that speeds up and slows down several times a second. So the poses are kept with the time they
 * came at and the body is shown where it was a short time ago, between the two poses around that
 * time: its speed on the screen is then the script's.
 */
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';

/**
 * How far behind its newest pose a driven body is shown. Longer than the longest time between two
 * poses of a script that ticks on time (41.7 ms at 72 frames a second), or it would wait for the
 * next one.
 */
export const DRIVE_DELAY_SEC = 0.045;
/** Poses kept: those of the delay and the one before them, also at 120 frames a second. */
const KEYS = 4;

interface Key {
  pos: Vec3Tuple;
  rot: QuatTuple;
  /** On the path's own clock, in seconds. */
  at: number;
}

export class DrivePath {
  /** The first `count` are in use, oldest first; made once, as poses come 30 times a second. */
  private readonly keys: Key[] = Array.from({ length: KEYS }, () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], at: 0 }));
  private count = 0;
  /** Counts the time the body is driven. */
  private clock = 0;

  /** Forgets the poses: the body was moved by something else. */
  clear(): void {
    this.count = 0;
  }

  /** Puts the body at a pose at once. */
  reset(pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void {
    this.count = 0;
    this.add(pos, rot, this.clock - DRIVE_DELAY_SEC);
  }

  /** A new pose from the script. `nowPos` and `nowRot` are where the body is shown now. */
  push(pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>, nowPos: Readonly<Vec3Tuple>, nowRot: Readonly<QuatTuple>): void {
    const shownAt = this.clock - DRIVE_DELAY_SEC;
    const last = this.count > 0 ? this.keys[this.count - 1] : null;
    // It has arrived at the last pose and waited there: it sets out from where it is.
    if (!last || shownAt >= last.at) {
      this.count = 0;
      this.add(nowPos, nowRot, shownAt);
    } else if (last.at >= this.clock) {
      // A second pose within one frame replaces the first.
      this.count--;
    }
    this.add(pos, rot, this.clock);
  }

  /**
   * Goes on by `dt` seconds and writes where the body is to be shown into `pos` and `rot`, which
   * are left as they are while there is no pose.
   */
  step(dt: number, pos: Vec3Tuple, rot: QuatTuple): void {
    this.clock += dt;
    const { keys } = this;
    if (this.count === 0) return;
    const at = this.clock - DRIVE_DELAY_SEC;
    while (this.count > 2 && keys[1].at <= at) this.dropOldest();
    let i = 0;
    while (i + 2 < this.count && keys[i + 1].at <= at) i++;
    const a = keys[i];
    const b = this.count > i + 1 ? keys[i + 1] : a;
    const span = b.at - a.at;
    const k = span > 0 ? Math.min(1, Math.max(0, (at - a.at) / span)) : 1;
    for (let n = 0; n < 3; n++) pos[n] = k === 1 ? b.pos[n] : a.pos[n] + (b.pos[n] - a.pos[n]) * k;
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

  private add(pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>, at: number): void {
    if (this.count === KEYS) this.dropOldest();
    const key = this.keys[this.count++];
    for (let n = 0; n < 3; n++) key.pos[n] = pos[n];
    for (let n = 0; n < 4; n++) key.rot[n] = rot[n];
    key.at = at;
  }

  private dropOldest(): void {
    const { keys } = this;
    const first = keys[0];
    for (let n = 1; n < this.count; n++) keys[n - 1] = keys[n];
    keys[--this.count] = first;
  }
}
