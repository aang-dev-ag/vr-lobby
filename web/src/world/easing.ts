/**
 * Hides corrections of a simulated body. The engine's body is put where the friend's side says it
 * is, thirty times a second; shown as it is, each of these is a small jump. So what is shown keeps
 * an offset from the engine's body, which takes up every correction and then fades: the body is
 * seen to drift to the right place, without a jump in its place or in its speed.
 */
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import type { BodyPose } from './types.ts';

/** How fast the offset fades (a critically damped spring, per second): half is gone after 0.14 s. */
const RATE = 12;
/** A correction beyond this is shown as the jump it is. */
const JUMP_M = 1.5;
/**
 * A change of speed up to this is taken up as well. More is a hit, which is to be seen as one, or
 * gravity between two packets on a body that its owner's side holds up: taken up again and again,
 * that would show it hanging below its place.
 */
const HIT_MPS = 0.2;
/** Nobody sees less than this. */
const DONE_M = 5e-4;
const DONE_MPS = 5e-3;
const DONE_ROT = 1e-3;

type Moving = Pick<BodyPose, 'pos' | 'rot' | 'linvel'>;

/** `out = a * b`, or `a * conjugate(b)`. `out` may be either. */
function multiply(a: Readonly<QuatTuple>, b: Readonly<QuatTuple>, out: QuatTuple, conjugate = false): void {
  const [ax, ay, az, aw] = a;
  const s = conjugate ? -1 : 1;
  const bx = b[0] * s;
  const by = b[1] * s;
  const bz = b[2] * s;
  const bw = b[3];
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
}

export class Easing {
  /** There is an offset to show. */
  active = false;
  private readonly offset: Vec3Tuple = [0, 0, 0];
  private readonly speed: Vec3Tuple = [0, 0, 0];
  private readonly turn: QuatTuple = [0, 0, 0, 1];

  clear(): void {
    this.active = false;
    for (let i = 0; i < 3; i++) this.offset[i] = this.speed[i] = this.turn[i] = 0;
    this.turn[3] = 1;
  }

  /** The engine's body was put from one pose and speed to another: it is still shown where it was, going on as it did. */
  shift(from: Readonly<Moving>, to: Readonly<Moving>): void {
    const { offset, speed, turn } = this;
    const [x, y, z] = to.linvel;
    if (Math.hypot(from.linvel[0] - x, from.linvel[1] - y, from.linvel[2] - z) <= HIT_MPS) {
      for (let i = 0; i < 3; i++) speed[i] += from.linvel[i] - to.linvel[i];
    }
    for (let i = 0; i < 3; i++) offset[i] += from.pos[i] - to.pos[i];
    if (!(Math.hypot(offset[0], offset[1], offset[2]) <= JUMP_M)) {
      this.clear();
      return;
    }
    multiply(turn, from.rot, turn);
    multiply(turn, to.rot, turn, true);
    const sign = turn[3] < 0 ? -1 : 1;
    for (let i = 0; i < 4; i++) turn[i] *= sign;
    this.active = true;
  }

  /** Lets the offset fade for `dt` seconds. */
  step(dt: number): void {
    if (!this.active) return;
    const { offset, speed, turn } = this;
    const fade = Math.exp(-RATE * dt);
    for (let i = 0; i < 3; i++) {
      const pull = (speed[i] + RATE * offset[i]) * dt;
      offset[i] = (offset[i] + pull) * fade;
      speed[i] = (speed[i] - RATE * pull) * fade;
    }
    let len = 0;
    for (let i = 0; i < 4; i++) {
      turn[i] = turn[i] * fade + (i === 3 ? 1 - fade : 0);
      len += turn[i] * turn[i];
    }
    len = Math.sqrt(len) || 1;
    for (let i = 0; i < 4; i++) turn[i] /= len;
    const gone =
      Math.hypot(offset[0], offset[1], offset[2]) < DONE_M &&
      Math.hypot(speed[0], speed[1], speed[2]) < DONE_MPS &&
      Math.hypot(turn[0], turn[1], turn[2]) < DONE_ROT;
    if (gone) this.clear();
  }

  /** Where a body at `pose` is shown. */
  apply(pose: Readonly<Pick<BodyPose, 'pos' | 'rot'>>, pos: Vec3Tuple, rot: QuatTuple): void {
    for (let i = 0; i < 3; i++) pos[i] = pose.pos[i] + this.offset[i];
    multiply(this.turn, pose.rot, rot);
  }

  /** From now on the body is where it was shown: a hand took it, or its poses are played back. */
  settle(pose: BodyPose): void {
    if (this.active) this.apply(pose, pose.pos, pose.rot);
    this.clear();
  }
}
