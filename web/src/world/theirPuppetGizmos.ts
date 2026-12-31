/**
 * The friend's puppets speak here (voiceShare.ts): each has a gizmo for its mute and volume. They are the
 * friend's to move.
 */
import * as THREE from 'three';
import { soundLevels } from '../audio/soundLevels.ts';
import type { Movable } from '../ui/movable.ts';

export interface TheirPuppet {
  id: string;
  name: string;
  pos: readonly number[];
}

/** Around the eyes, what a ray has to meet for the gizmo to show. */
const BODY_M = 0.19;
/** Above the eyes, over the name. */
const LIFT_M = 0.3;

export const theirPuppetKey = (id: string): string => `puppet:their:${id}`;

export function theirPuppetGizmos(puppets: () => readonly TheirPuppet[]): () => Movable[] {
  const made = new Map<string, Movable>();
  const ray = new THREE.Ray();
  const sphere = new THREE.Sphere(new THREE.Vector3(), BODY_M);
  const hit = new THREE.Vector3();
  const gizmo = (id: string): Movable => {
    const now = (): TheirPuppet | undefined => puppets().find((p) => p.id === id);
    const at = (out: THREE.Vector3): THREE.Vector3 => {
      const puppet = now();
      return puppet ? out.fromArray(puppet.pos) : out;
    };
    return {
      key: theirPuppetKey(id),
      get title() {
        return now()?.name || 'Friend’s puppet';
      },
      sharing: 'seen',
      fixed: true,
      lift: LIFT_M,
      intersect(origin, direction) {
        if (!now()) return null;
        at(sphere.center);
        ray.set(origin, direction);
        return ray.intersectSphere(sphere, hit) ? hit.distanceTo(origin) : null;
      },
      top: at,
      base: at,
      yaw: () => 0,
      grab: () => false,
      moveTo: () => {},
      options: () => soundLevels.options(theirPuppetKey(id)),
    };
  };
  return () => {
    const here = puppets();
    for (const id of made.keys()) if (!here.some((p) => p.id === id)) made.delete(id);
    return here.map(({ id }) => {
      let movable = made.get(id);
      if (!movable) made.set(id, (movable = gizmo(id)));
      return movable;
    });
  };
}
