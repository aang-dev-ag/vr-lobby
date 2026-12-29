import * as THREE from 'three';
import type { HandPose } from '../xr/hands.ts';

/** Joint 9 of the hand's 25 is the index finger's tip; the wrist, which `joints` leaves out, is the first. */
const INDEX_TIP = (9 - 1) * 3;

const tips = [new THREE.Vector3(), new THREE.Vector3()];
const turn = new THREE.Quaternion();

/** What a hand of this side can touch with now. `hand` and `controller` are in the tracking frame and in the room's. */
export interface TouchSource {
  /** It holds something, or wears the open menu: it touches nothing. */
  busy: boolean;
  hand: HandPose | null;
  /** Where the controller is, in the room frame; null without one. */
  controller: THREE.Vector3 | null;
}

/**
 * The tip of the index finger, or of the controller, of the left and the right hand, in the room frame; null for one
 * there is nothing to touch with. `rig`: from the tracking frame to the room's. The vectors are used anew each time.
 */
export function touchPoints(rig: THREE.Matrix4, sources: readonly TouchSource[]): Array<THREE.Vector3 | null> {
  return sources.map(({ busy, hand, controller }, i) => {
    if (busy) return null;
    const { joints } = hand ?? {};
    if (!hand || !joints) return controller ? tips[i].copy(controller) : null;
    const tip = tips[i].set(joints[INDEX_TIP], joints[INDEX_TIP + 1], joints[INDEX_TIP + 2]).applyQuaternion(turn.set(...hand.wristQuat));
    tip.x += hand.wristPos[0];
    tip.y += hand.wristPos[1];
    tip.z += hand.wristPos[2];
    return tip.applyMatrix4(rig);
  });
}
