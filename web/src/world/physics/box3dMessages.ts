/** What the page and the thread that runs Box3D for it (`box3dWorker.ts`) say to each other. */
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { BodyPose, PhysicsConfig, PhysicsContact, WorldBody, WorldShape } from '../types.ts';

/** A change of the room since the last request. Bodies go by a number of the page's, which it never uses again. */
export type Change =
  | { do: 'configure'; config: PhysicsConfig }
  | { do: 'add'; body: number; spec: WorldBody; shape: WorldShape; scale: number; pose: BodyPose }
  | { do: 'remove'; body: number }
  | { do: 'pose'; body: number; pos: Vec3Tuple; rot: QuatTuple }
  /** From wherever the engine has it by then: move it by `by`, and turn it by `turn`. */
  | { do: 'shift'; body: number; by: Vec3Tuple; turn: QuatTuple }
  | { do: 'velocity'; body: number; linvel: Vec3Tuple; angvel: Vec3Tuple }
  | { do: 'impulse'; body: number; impulse: Vec3Tuple };

/** Make these changes, then go on by `seconds`. There is one request at a time. */
export interface StepRequest {
  changes: Change[];
  seconds: number;
}

/** `out = a * b`. */
export function multiply(a: Readonly<QuatTuple>, b: Readonly<QuatTuple>, out: QuatTuple): void {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
}

/** Floats per body in `StepAnswer.states`: body, asleep (0 or 1), position 3, rotation 4, velocity 3, spin 3. */
export const ANSWER_FLOATS = 15;

export interface StepAnswer {
  /** How long the engine itself worked on it. */
  tookMs: number;
  /** The dynamic bodies that moved, and those that came to rest. */
  states: Float32Array<ArrayBuffer>;
  contacts: Array<{ kind: PhysicsContact['kind']; a: number; b: number }>;
}

export type FromWorker = { ready: true } | { failed: string } | { answer: StepAnswer };
/** The first message has the settings to start with. */
export type ToWorker = { start: PhysicsConfig } | { request: StepRequest };
