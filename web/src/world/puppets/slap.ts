/**
 * A slap on a puppet's head: a hand of this player's that reaches the head while going fast towards it. Speed is
 * what tells it from a touch or a reach past. Each page watches its own player's hands only.
 */
import * as THREE from 'three';
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { HandPose } from '../../xr/hands.ts';

/** From the middle of the head (0.1 m in radius) to the middle of the palm. */
export const SLAP_REACH_M = 0.17;
/** How fast the hand has to close in on the head, metres a second. */
export const SLAP_MIN_SPEED = 0.9;
/** Faster than a hand goes: the tracking jumped. */
export const SLAP_MAX_SPEED = 8;
/** One swing counts once. */
export const SLAP_AGAIN_MS = 700;
/** Two looks further apart than this say nothing about speed. */
const MAX_GAP_MS = 100;

export interface SlapTarget {
  id: string;
  own: boolean;
  pos: Vec3Tuple;
}

export class SlapDetector {
  /** By hand and puppet: how far apart they were, and when. */
  private readonly seen = new Map<string, { distance: number; atMs: number }>();
  private readonly slapped = new Map<string, number>();

  /**
   * `hands`: the palms, in the frame the puppets are in, in the same order every time; null for one that is not
   * tracked. The puppets that were slapped since the last look.
   */
  update(hands: ReadonlyArray<Vec3Tuple | null>, puppets: readonly SlapTarget[], nowMs: number): SlapTarget[] {
    const hit: SlapTarget[] = [];
    for (const puppet of puppets) {
      const name = `${puppet.own ? 'own' : 'their'}:${puppet.id}`;
      hands.forEach((hand, i) => {
        const key = `${i}:${name}`;
        if (!hand) return void this.seen.delete(key);
        const distance = Math.hypot(hand[0] - puppet.pos[0], hand[1] - puppet.pos[1], hand[2] - puppet.pos[2]);
        // Far ones are not kept: a hand that arrives from there is seen here first.
        if (distance > SLAP_REACH_M * 4) return void this.seen.delete(key);
        const before = this.seen.get(key);
        this.seen.set(key, { distance, atMs: nowMs });
        if (distance > SLAP_REACH_M || !before) return;
        const gap = nowMs - before.atMs;
        if (gap <= 0 || gap > MAX_GAP_MS) return;
        const speed = ((before.distance - distance) * 1000) / gap;
        if (speed < SLAP_MIN_SPEED || speed > SLAP_MAX_SPEED) return;
        if (nowMs - (this.slapped.get(name) ?? -Infinity) < SLAP_AGAIN_MS) return;
        this.slapped.set(name, nowMs);
        hit.push(puppet);
      });
    }
    return hit;
  }
}

/** The knuckle of the middle finger in `HandPose.joints`, which leaves the wrist out. */
const PALM_JOINT = 10;
const palm = new THREE.Vector3();
const turn = new THREE.Quaternion();

/** Where a hand strikes with: the palm where the hand has joints, else the controller. In the hand's own frame of poses. */
export function palmOf({ wristPos, wristQuat, joints }: HandPose): { pos: Vec3Tuple; rot: QuatTuple } {
  if (!joints) return { pos: wristPos, rot: wristQuat };
  palm.fromArray(joints, PALM_JOINT * 3).applyQuaternion(turn.fromArray(wristQuat));
  return { pos: [wristPos[0] + palm.x, wristPos[1] + palm.y, wristPos[2] + palm.z], rot: wristQuat };
}
