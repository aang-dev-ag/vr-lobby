/** What the arranger can move: the room's furniture, and the agent world's entities. */
import * as THREE from 'three';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { shapeHalfExtents } from '../world/shapeMath.ts';
import type { WorldEntity, WorldStore } from '../world/types.ts';
import type { WorldRuntime } from '../world/worldRuntime.ts';
import type { WorldView } from '../world/worldView.ts';
import type { PlacementBook } from './placements.ts';

export interface Movable {
  /** Its name in the record of placements, the same on both sides. */
  readonly key: string;
  /** How far along the ray it is, or null. */
  intersect(origin: THREE.Vector3, direction: THREE.Vector3): number | null;
  /** The middle of its top, above which its handle stands. */
  top(out: THREE.Vector3): THREE.Vector3;
  /** The point it stands on. */
  base(out: THREE.Vector3): THREE.Vector3;
  /** Its turn about the vertical. */
  yaw(): number;
  /** Taken into a hand; false when it cannot be now. */
  grab?(): boolean;
  moveTo(base: THREE.Vector3, yaw: number): void;
  drop?(): void;
}

const UP = new THREE.Vector3(0, 1, 0);
/**
 * The distance given for a thing the ray starts inside, as when a hand is held over the table: it counts only
 * when the ray meets nothing else.
 */
export const INSIDE_DIST_M = 3.4;

/**
 * A thing built by this page. `pivot`: the point it stands on, in the object's frame; `box`: its bounds
 * around that point. It only turns about the vertical.
 */
export function furniture(
  key: string,
  object: THREE.Object3D,
  pivot: THREE.Vector3,
  box: THREE.Box3,
  /** How high above the pivot its handle stands over, where that is not the top of the box. */
  topY = box.max.y,
): Movable {
  const ray = new THREE.Ray();
  const hit = new THREE.Vector3();
  const base = (out: THREE.Vector3): THREE.Vector3 => out.copy(pivot).applyAxisAngle(UP, object.rotation.y).add(object.position);
  return {
    key,
    base,
    yaw: () => object.rotation.y,
    intersect(origin, direction) {
      const yaw = object.rotation.y;
      ray.origin.copy(origin).sub(base(hit)).applyAxisAngle(UP, -yaw);
      ray.direction.copy(direction).applyAxisAngle(UP, -yaw);
      if (box.containsPoint(ray.origin)) return INSIDE_DIST_M;
      return ray.intersectBox(box, hit) ? hit.distanceTo(ray.origin) : null;
    },
    top(out) {
      box.getCenter(out).setY(topY).applyAxisAngle(UP, object.rotation.y);
      return out.add(base(hit));
    },
    moveTo(to, yaw) {
      object.rotation.set(0, yaw, 0);
      object.position.copy(pivot).applyAxisAngle(UP, yaw).negate().add(to);
      object.updateMatrixWorld(true);
    },
  };
}

export interface WorldMovableDeps {
  store: Pick<WorldStore, 'get' | 'entities' | 'update'>;
  runtime: Pick<WorldRuntime, 'grab' | 'moveHeld' | 'release' | 'isHeld' | 'isPeerHeld'>;
  view: Pick<WorldView, 'objectFor'>;
  book: PlacementBook;
  /** A player took it: whatever else held it on this side (a puppet) no longer does. */
  onGrab?: (id: string) => void;
}

/** A sound or a bare label has no shape to be hit. */
const SHAPELESS_M = 0.1;
export const worldKey = (id: string): string => `world:${id}`;

function halfExtents(entity: WorldEntity, rotation: THREE.Quaternion): THREE.Vector3 {
  if (!entity.shape) return new THREE.Vector3(SHAPELESS_M, SHAPELESS_M, SHAPELESS_M);
  const local: Vec3Tuple = [0, 0, 0];
  shapeHalfExtents(entity.shape, entity.scale ?? 1, local);
  // The box of the turned box.
  const e = new THREE.Matrix4().makeRotationFromQuaternion(rotation).elements;
  const axis = (row: number): number => Math.abs(e[row]) * local[0] + Math.abs(e[row + 4]) * local[1] + Math.abs(e[row + 8]) * local[2];
  return new THREE.Vector3(axis(0), axis(1), axis(2));
}

const turned = (yaw: number, rot: Readonly<QuatTuple>): THREE.Quaternion =>
  new THREE.Quaternion().setFromAxisAngle(UP, yaw).multiply(new THREE.Quaternion(...rot));

/**
 * One entity of the agent world. Its yaw in the record is how far it was turned from the way it was made,
 * and `from` is where it was made, so that the same thing made again goes where the players put it.
 */
export function worldMovable(id: string, deps: WorldMovableDeps): Movable {
  const { store, runtime, view, book, onGrab } = deps;
  const key = worldKey(id);
  const half = (): THREE.Vector3 => {
    const entity = store.get(id);
    if (!entity) return new THREE.Vector3();
    return halfExtents(entity, view.objectFor(id)?.quaternion ?? new THREE.Quaternion(...entity.rot));
  };
  const centre = (out: THREE.Vector3): THREE.Vector3 => {
    const now = view.objectFor(id);
    return now ? out.copy(now.position) : out.fromArray(store.get(id)?.pos ?? [0, 0, 0]);
  };
  const box = new THREE.Box3();
  const ray = new THREE.Ray();
  const at = new THREE.Vector3();
  let held: { rot: QuatTuple; yaw: number; height: number } | null = null;
  return {
    key,
    base: (out) => centre(out).setY(out.y - half().y),
    top: (out) => centre(out).setY(out.y + half().y),
    yaw: () => book.get(key)?.yaw ?? 0,
    intersect(origin, direction) {
      if (!store.get(id)) return null;
      box.setFromCenterAndSize(centre(at), half().multiplyScalar(2));
      ray.set(origin, direction);
      if (box.containsPoint(origin)) return INSIDE_DIST_M;
      return ray.intersectBox(box, at) ? at.distanceTo(origin) : null;
    },
    grab() {
      const now = view.objectFor(id);
      if (!now || runtime.isPeerHeld(id) || runtime.isHeld(id)) return false;
      const height = half().y;
      const rot = now.quaternion.toArray() as QuatTuple;
      if (!runtime.grab(id)) return false;
      onGrab?.(id);
      held = { rot, yaw: book.get(key)?.yaw ?? 0, height };
      return true;
    },
    moveTo(to, yaw) {
      if (!held) return;
      runtime.moveHeld(id, [to.x, to.y + held.height, to.z], turned(yaw - held.yaw, held.rot).toArray() as QuatTuple);
    },
    drop() {
      held = null;
      if (runtime.isHeld(id)) runtime.release(id, [0, 0, 0], [0, 0, 0]);
    },
  };
}

/**
 * Whether an entity is scenery, which the players arrange by its handle. What is played with is not: what a
 * hand can pick up, what physics or a script moves, and what only notices overlaps (a goal).
 */
export function isArrangeable({ grabbable, body }: Pick<WorldEntity, 'grabbable' | 'body'>): boolean {
  return !grabbable && (!body || (body.type === 'fixed' && !body.sensor));
}

/** How near a new thing has to be to where the old one was made to count as the same. */
const SAME_SPOT_M = 0.05;

/** A thing was made: if the players had moved it from this spot before, it goes there again. */
export function replace(entity: WorldEntity, { store, book }: Pick<WorldMovableDeps, 'store' | 'book'>): void {
  const item = isArrangeable(entity) ? book.get(worldKey(entity.id)) : undefined;
  if (!item?.from || Math.hypot(...entity.pos.map((v, i) => v - item.from![i])) > SAME_SPOT_M) return;
  const half = halfExtents(entity, turned(item.yaw, entity.rot));
  const [x, y, z] = item.pos;
  store.update(entity.id, { pos: [x, y + half.y, z], rot: turned(item.yaw, entity.rot).toArray() as QuatTuple });
}
