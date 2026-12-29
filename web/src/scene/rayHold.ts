import type * as THREE from 'three';

/**
 * How far (radians, seen from the hand) the ray may stray from where a button went down on a screen
 * before it counts as a drag. Until then the pointer stays put, so a shaking hand still clicks.
 */
export const CLICK_HOLD_RAD = (1.5 * Math.PI) / 180;

/** Whether a ray from `origin` along unit `direction` still points within `maxRad` of `anchor`. */
export function rayHoldsAnchor(
  origin: THREE.Vector3,
  direction: THREE.Vector3,
  anchor: THREE.Vector3,
  maxRad = CLICK_HOLD_RAD,
): boolean {
  const dx = anchor.x - origin.x;
  const dy = anchor.y - origin.y;
  const dz = anchor.z - origin.z;
  const len = Math.hypot(dx, dy, dz);
  if (len === 0) return true;
  return (dx * direction.x + dy * direction.y + dz * direction.z) / len >= Math.cos(maxRad);
}

/**
 * How far (radians, seen from the hand) the ray may move without moving the pointer on a screen: the
 * shake of a hand, which would else jiggle the mouse of the computer that is shown.
 */
export const TREMOR_RAD = (0.3 * Math.PI) / 180;

/**
 * The direction to point in from `origin`: still at `held` while unit `direction` is within TREMOR_RAD of
 * it, else trailing `direction` by that much, so the pointer never jumps. Written into `out`.
 */
export function steadyAim(
  origin: THREE.Vector3,
  direction: THREE.Vector3,
  held: THREE.Vector3,
  out: THREE.Vector3,
): THREE.Vector3 {
  out.subVectors(held, origin).normalize();
  const angle = out.angleTo(direction);
  if (angle > TREMOR_RAD) out.lerp(direction, 1 - TREMOR_RAD / angle).normalize();
  return out;
}
