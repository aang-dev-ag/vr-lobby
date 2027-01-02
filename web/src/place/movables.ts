/**
 * The room's furniture and the agent world's entities, which both players see, as things their gizmo moves.
 * A set, or a prototype's thing (world/sets.ts), has one gizmo, and its entities none.
 */
import * as THREE from 'three';
import { soundLevels } from '../audio/soundLevels.ts';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import type { Movable, ThingOption } from '../ui/movable.ts';
import { PROTOTYPE_TAG } from '../world/prototypes/builders.ts';
import { groupKey, groupTag, isArrangeable, worldKey } from '../world/sets.ts';
import { shapeHalfExtents } from '../world/shapeMath.ts';
import type { WorldEntity, WorldStore } from '../world/types.ts';
import type { WorldRuntime } from '../world/worldRuntime.ts';
import type { WorldView } from '../world/worldView.ts';
import type { PlacementBook } from './placements.ts';
import { audioZoneOptions, type ZoneBypass } from './zoneOptions.ts';

const UP = new THREE.Vector3(0, 1, 0);
/**
 * The distance given for a thing the ray starts inside, as when a hand is held over the table: it counts only
 * when the ray meets nothing else.
 */
export const INSIDE_DIST_M = 11.9;

/**
 * A thing built by this page. `pivot`: the point it stands on, in the object's frame; `box`: its bounds
 * around that point. It only turns about the vertical.
 */
export function furniture(
  key: string,
  title: string,
  object: THREE.Object3D,
  pivot: THREE.Vector3,
  box: THREE.Box3,
  /** How high above the pivot its handle stands over, where that is not the top of the box. */
  topY = box.max.y,
  options?: () => readonly ThingOption[],
): Movable {
  const ray = new THREE.Ray();
  const hit = new THREE.Vector3();
  const base = (out: THREE.Vector3): THREE.Vector3 => out.copy(pivot).applyAxisAngle(UP, object.rotation.y).add(object.position);
  return {
    key,
    title,
    sharing: 'both',
    floor: true,
    ...(options ? { options } : {}),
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
  /** Without a `revision` (a test's), groups look at every member at every call. */
  view: Pick<WorldView, 'objectFor'> & { readonly revision?: number };
  book: PlacementBook;
  /** A player took it: whatever else held it on this side (a puppet) no longer does. */
  onGrab?: (id: string) => void;
  /** Local toggle to bypass audio zone effects on this page. */
  zoneBypass?: ZoneBypass;
}

/** A sound or a bare label has no shape to be hit. */
const SHAPELESS_M = 0.1;
export { groupKey, worldKey };

const scratchLocal: Vec3Tuple = [0, 0, 0];
const scratchCentre = new THREE.Vector3();
const scratchHalf = new THREE.Vector3();
const scratchRot = new THREE.Quaternion();
const scratchHit = new THREE.Vector3();

/** Half the sides of the box around the entity's shape, turned by `rotation`, into `out`. */
function halfExtentsInto(entity: WorldEntity, rotation: THREE.Quaternion, out: THREE.Vector3): THREE.Vector3 {
  if (!entity.shape) return out.setScalar(SHAPELESS_M);
  const [a, b, c] = shapeHalfExtents(entity.shape, entity.scale ?? 1, scratchLocal);
  // The box of the turned box: the rows of the rotation matrix, without making one.
  const { x, y, z, w } = rotation;
  const xx = 2 * x * x;
  const yy = 2 * y * y;
  const zz = 2 * z * z;
  const xy = 2 * x * y;
  const xz = 2 * x * z;
  const yz = 2 * y * z;
  const wx = 2 * w * x;
  const wy = 2 * w * y;
  const wz = 2 * w * z;
  return out.set(
    Math.abs(1 - (yy + zz)) * a + Math.abs(xy - wz) * b + Math.abs(xz + wy) * c,
    Math.abs(xy + wz) * a + Math.abs(1 - (xx + zz)) * b + Math.abs(yz - wx) * c,
    Math.abs(xz - wy) * a + Math.abs(yz + wx) * b + Math.abs(1 - (xx + yy)) * c,
  );
}

const turned = (yaw: number, rot: Readonly<QuatTuple>): THREE.Quaternion =>
  new THREE.Quaternion().setFromAxisAngle(UP, yaw).multiply(new THREE.Quaternion(...rot));

/** The box around an entity where it is shown now; false for one that is not there. */
function boxOf(id: string, { store, view }: Pick<WorldMovableDeps, 'store' | 'view'>, out: THREE.Box3): boolean {
  const entity = store.get(id);
  if (!entity) return false;
  const now = view.objectFor(id);
  const centre = now ? now.position : scratchCentre.fromArray(entity.pos);
  const rot = now ? now.quaternion : scratchRot.fromArray(entity.rot);
  out.setFromCenterAndSize(centre, halfExtentsInto(entity, rot, scratchHalf).multiplyScalar(2));
  return true;
}

function hitBox(box: THREE.Box3, ray: THREE.Ray): number | null {
  if (box.containsPoint(ray.origin)) return INSIDE_DIST_M;
  const at = ray.intersectBox(box, scratchHit);
  return at ? at.distanceTo(ray.origin) : null;
}

/**
 * One entity of the agent world. Its yaw in the record is how far it was turned from the way it was made,
 * and `from` is where it was made, so that the same thing made again goes where the players put it.
 */
export function worldMovable(id: string, deps: WorldMovableDeps): Movable {
  const { store, runtime, view, book, onGrab } = deps;
  const key = worldKey(id);
  const extents = new THREE.Vector3();
  const half = (): THREE.Vector3 => {
    const entity = store.get(id);
    if (!entity) return extents.setScalar(0);
    return halfExtentsInto(entity, view.objectFor(id)?.quaternion ?? scratchRot.fromArray(entity.rot), extents);
  };
  const centre = (out: THREE.Vector3): THREE.Vector3 => {
    const now = view.objectFor(id);
    return now ? out.copy(now.position) : out.fromArray(store.get(id)?.pos ?? [0, 0, 0]);
  };
  const box = new THREE.Box3();
  const ray = new THREE.Ray();
  let held: { rot: QuatTuple; yaw: number; height: number } | null = null;
  return {
    key,
    get title() {
      const label = store.get(id)?.label;
      return (typeof label === 'string' ? label : label?.text) || id;
    },
    sharing: 'both',
    floor: true,
    base: (out) => centre(out).setY(out.y - half().y),
    top: (out) => centre(out).setY(out.y + half().y),
    yaw: () => book.get(key)?.yaw ?? 0,
    intersect: (origin, direction) => (boxOf(id, deps, box) ? hitBox(box, ray.set(origin, direction)) : null),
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
    options: () => {
      const entity = store.get(id);
      if (!entity) return [];
      return [...(entity.sound ? soundLevels.options(key) : []), ...audioZoneOptions(store, entity, deps.zoneBypass)];
    },
  };
}

/**
 * The point a group is moved by and recorded as: under its scenery's first by id, as low as the lowest of it.
 * It stays with the group however that is moved and turned, and both sides find the same one.
 */
function anchorOf(scenery: readonly WorldEntity[], box: (entity: WorldEntity) => THREE.Box3, out: THREE.Vector3): THREE.Vector3 {
  let first: WorldEntity | null = null;
  let floor = Infinity;
  for (const entity of scenery) {
    floor = Math.min(floor, box(entity).min.y);
    if (!first || entity.id < first.id) first = entity;
  }
  return first ? box(first).getCenter(out).setY(floor) : out.set(0, 0, 0);
}

/** The boxes of a group as it is shown now. */
interface GroupShape {
  /** Of every member that is there, and `bounds` around them all. */
  parts: readonly THREE.Box3[];
  bounds: THREE.Box3;
  anchor: THREE.Vector3;
  /** Over the middle of its scenery, and over whatever stands on that. */
  top: THREE.Vector3;
}

/** Position, turn, scale, and whether it is scenery. */
const SEEN = 9;

/**
 * A group's boxes, worked out again only when a member came, went or changed. A frame asks many times and a
 * group has a hundred, so the members are looked at only after the view's `revision` or their number changed.
 */
function groupShape(members: readonly WorldEntity[], deps: WorldMovableDeps): () => GroupShape {
  const { store, view } = deps;
  const entities: Array<WorldEntity | undefined> = [];
  const shapes: Array<WorldEntity['shape']> = [];
  const seen: number[] = [];
  const boxes: THREE.Box3[] = [];
  const parts: THREE.Box3[] = [];
  const scenery: WorldEntity[] = [];
  const sceneryBoxes = new Map<WorldEntity, THREE.Box3>();
  const foot = new THREE.Box3();
  const made: GroupShape = { parts, bounds: new THREE.Box3(), anchor: new THREE.Vector3(), top: new THREE.Vector3() };
  let size = -1;
  let dirty = false;
  let lastRev = -1;

  const note = (at: number, value: number): void => {
    if (seen[at] === value) return;
    seen[at] = value;
    dirty = true;
  };

  const changed = (): boolean => {
    const { revision } = view;
    if (revision !== undefined && revision === lastRev && members.length === size) return false;
    lastRev = revision ?? -1;
    dirty = members.length !== size;
    size = members.length;
    for (let i = 0; i < size; i++) {
      const entity = store.get(members[i]!.id);
      if (entity !== entities[i] || entity?.shape !== shapes[i]) {
        entities[i] = entity;
        shapes[i] = entity?.shape;
        dirty = true;
      }
      if (!entity) continue;
      const object = view.objectFor(entity.id);
      const at = i * SEEN;
      note(at, object ? object.position.x : entity.pos[0]);
      note(at + 1, object ? object.position.y : entity.pos[1]);
      note(at + 2, object ? object.position.z : entity.pos[2]);
      note(at + 3, object ? object.quaternion.x : entity.rot[0]);
      note(at + 4, object ? object.quaternion.y : entity.rot[1]);
      note(at + 5, object ? object.quaternion.z : entity.rot[2]);
      note(at + 6, object ? object.quaternion.w : entity.rot[3]);
      note(at + 7, entity.scale ?? 1);
      note(at + 8, isArrangeable(entity) ? 1 : 0);
    }
    return dirty;
  };

  return () => {
    if (!changed()) return made;
    parts.length = scenery.length = 0;
    sceneryBoxes.clear();
    made.bounds.makeEmpty();
    foot.makeEmpty();
    for (let i = 0; i < size; i++) {
      const entity = entities[i];
      const box = (boxes[i] ??= new THREE.Box3());
      if (!entity || !boxOf(entity.id, deps, box)) continue;
      parts.push(box);
      made.bounds.union(box);
      if (!isArrangeable(entity)) continue;
      scenery.push(entity);
      sceneryBoxes.set(entity, box);
      foot.union(box);
    }
    anchorOf(scenery, (entity) => sceneryBoxes.get(entity)!, made.anchor);
    // A set with no scenery has a gizmo only for its sound: it stands over and moves by all of it.
    if (scenery.length === 0 && parts.length > 0) {
      foot.copy(made.bounds);
      made.bounds.getCenter(made.anchor).setY(made.bounds.min.y);
    }
    let y = foot.max.y;
    for (const box of parts) {
      const centre = box.getCenter(scratchCentre);
      if (centre.x >= foot.min.x && centre.x <= foot.max.x && centre.z >= foot.min.z && centre.z <= foot.max.z) y = Math.max(y, box.max.y);
    }
    foot.getCenter(made.top).setY(y);
    return made;
  };
}

/**
 * One gizmo for what was built together: it takes the scenery and what is played with along, as they lie to
 * each other. What a player has in a hand stays there. `members` is read anew at every call.
 */
export function groupMovable(tag: string, members: readonly WorldEntity[], deps: WorldMovableDeps): Movable {
  const { store, runtime, view, book, onGrab } = deps;
  const key = groupKey(tag);
  const ray = new THREE.Ray();
  const shape = groupShape(members, deps);
  let held: { yaw: number; parts: Array<{ id: string; from: THREE.Vector3; rot: QuatTuple }> } | null = null;
  const anchor = new THREE.Vector3();
  const name = tag.slice(2).replace(/[-_]+/g, ' ');
  return {
    key,
    title: name.charAt(0).toUpperCase() + name.slice(1),
    sharing: 'both',
    floor: true,
    base: (out) => out.copy(shape().anchor),
    top: (out) => out.copy(shape().top),
    yaw: () => book.get(key)?.yaw ?? 0,
    intersect(origin, direction) {
      ray.set(origin, direction);
      const { parts, bounds } = shape();
      // Most rays are nowhere near it.
      if (bounds.isEmpty() || !ray.intersectsBox(bounds)) return null;
      let best: number | null = null;
      for (const box of parts) {
        const dist = hitBox(box, ray);
        if (dist !== null && (best === null || dist < best)) best = dist;
      }
      return best;
    },
    grab() {
      const free = (id: string): boolean => !!view.objectFor(id) && !runtime.isHeld(id) && !runtime.isPeerHeld(id);
      if (!members.filter(isArrangeable).every(({ id }) => free(id))) return false;
      anchor.copy(shape().anchor);
      const parts: NonNullable<typeof held>['parts'] = [];
      for (const { id } of members) {
        if (!free(id)) continue;
        const object = view.objectFor(id)!;
        const part = { id, from: object.position.clone().sub(anchor), rot: object.quaternion.toArray() as QuatTuple };
        if (!runtime.grab(id)) continue;
        onGrab?.(id);
        parts.push(part);
      }
      held = { yaw: book.get(key)?.yaw ?? 0, parts };
      return true;
    },
    moveTo(to, yaw) {
      if (!held) return;
      const by = yaw - held.yaw;
      for (const { id, from, rot } of held.parts) {
        const at = from.clone().applyAxisAngle(UP, by).add(to);
        runtime.moveHeld(id, [at.x, at.y, at.z], turned(by, rot).toArray() as QuatTuple);
      }
    },
    drop() {
      for (const { id } of held?.parts ?? []) if (store.get(id) && runtime.isHeld(id)) runtime.release(id, [0, 0, 0], [0, 0, 0]);
      held = null;
    },
    options: () => {
      const out: ThingOption[] = [];
      if (members.some(({ id }) => store.get(id)?.sound)) out.push(...soundLevels.options(key));
      const zoneEntity = members.map(({ id }) => store.get(id)).find((e): e is WorldEntity => e?.audio_zone !== undefined);
      if (zoneEntity) out.push(...audioZoneOptions(store, zoneEntity, deps.zoneBypass));
      return out;
    },
  };
}

/** How near a new thing has to be to where the old one was made to count as the same. */
const SAME_SPOT_M = 0.05;

type Made = Pick<WorldMovableDeps, 'store' | 'book'>;

/**
 * Whether these are all of a group, made at once. A set that is spawned one entity at a time stays where
 * it is spawned: moving only what has arrived would pull it apart.
 */
function madeWhole(tag: string, made: readonly WorldEntity[], { store }: Made): boolean {
  if (made.length < 2 && !made.some((e) => e.tags?.includes(PROTOTYPE_TAG))) return false;
  const ids = new Set(made.map((e) => e.id));
  return [...store.entities()].every((e) => groupTag(e) !== tag || ids.has(e.id));
}
const sameSpot = (at: readonly number[], from: Readonly<Vec3Tuple>): boolean => Math.hypot(...at.map((v, i) => v - from[i]!)) <= SAME_SPOT_M;

function replaceGroup(tag: string, made: readonly WorldEntity[], { store, book }: Made): void {
  const item = book.get(groupKey(tag));
  const scenery = made.filter(isArrangeable);
  if (!item?.from || scenery.length === 0) return;
  const boxAsMade = (entity: WorldEntity): THREE.Box3 =>
    new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(...entity.pos), halfExtentsInto(entity, scratchRot.fromArray(entity.rot), scratchHalf).multiplyScalar(2));
  if (!sameSpot(anchorOf(scenery, boxAsMade, new THREE.Vector3()).toArray(), item.from)) return;
  const from = new THREE.Vector3(...item.from);
  const to = new THREE.Vector3(...item.pos);
  for (const entity of made) {
    const at = new THREE.Vector3(...entity.pos).sub(from).applyAxisAngle(UP, item.yaw).add(to);
    store.update(entity.id, { pos: at.toArray() as Vec3Tuple, rot: turned(item.yaw, entity.rot).toArray() as QuatTuple });
  }
}

/** Things were made: what the players had moved from this spot before goes there again. */
export function replace(made: readonly WorldEntity[], deps: Made): void {
  const { store, book } = deps;
  const groups = new Map<string, WorldEntity[]>();
  for (const entity of made) {
    const tag = groupTag(entity);
    if (tag !== null) {
      const group = groups.get(tag);
      if (group) group.push(entity);
      else groups.set(tag, [entity]);
      continue;
    }
    const item = isArrangeable(entity) ? book.get(worldKey(entity.id)) : undefined;
    if (!item?.from || !sameSpot(entity.pos, item.from)) continue;
    const half = halfExtentsInto(entity, turned(item.yaw, entity.rot), scratchHalf);
    const [x, y, z] = item.pos;
    store.update(entity.id, { pos: [x, y + half.y, z], rot: turned(item.yaw, entity.rot).toArray() as QuatTuple });
  }
  for (const [tag, group] of groups) if (madeWhole(tag, group, deps)) replaceGroup(tag, group, deps);
}
