/**
 * What belongs together in the world, and what the players can move of it (place/movables.ts). An entity
 * tagged `g-<name>` is part of the set of that name, which is moved by one gizmo and whose entities have none.
 * What was built from a prototype and is in no set is grouped by its thing. Anything else stands on its own.
 */
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { PROTOTYPE_TAG } from './prototypes/builders.ts';
import type { WorldEntity } from './types.ts';

export const SET_TAG_PREFIX = 'g-';

/** The tag of what an entity is moved with: its set, else, for a prototype, its thing. Null: on its own. */
export function groupTag({ tags }: Pick<WorldEntity, 'tags'>): string | null {
  const set = tags?.find((t) => t.startsWith(SET_TAG_PREFIX));
  if (set !== undefined) return set;
  return tags?.includes(PROTOTYPE_TAG) ? (tags.find((t) => t.startsWith('p-')) ?? null) : null;
}

export const worldKey = (id: string): string => `world:${id}`;
export const groupKey = (tag: string): string => `group:${tag}`;

/** The key of the gizmo that an entity is moved, and its sound set, by. */
export function gizmoKey(entity: Pick<WorldEntity, 'id' | 'tags'>): string {
  const tag = groupTag(entity);
  return tag === null ? worldKey(entity.id) : groupKey(tag);
}

/**
 * Whether an entity is scenery, which the players arrange by a gizmo. What is played with is not: what a
 * hand can pick up, what physics or a script moves, and what only notices overlaps (a goal).
 */
export function isArrangeable({ grabbable, body }: Pick<WorldEntity, 'grabbable' | 'body'>): boolean {
  return !grabbable && (!body || (body.type === 'fixed' && !body.sensor));
}

/** What an agent is told about the gizmo of something it has just made: nothing for what is played with. */
export function gizmoNote(entity: WorldEntity): { gizmo?: string } {
  const tag = groupTag(entity);
  if (tag !== null) return { gizmo: `none of its own: the players move "${tag}" as one` };
  if (!isArrangeable(entity)) return {};
  return { gizmo: 'one of its own. If it is part of a set (a game, a stall, a room), tag every entity of the set "g-<name>" for one gizmo over all of it' };
}

export interface Pose {
  pos: Vec3Tuple;
  rot: QuatTuple;
}

/** A pose as it was, with where a fixed part of its set stood then, so that it can follow the set. */
export interface SetPose extends Pose {
  anchor?: Pose & { id: string };
}

export interface Entities {
  entities(): Iterable<WorldEntity>;
  get(id: string): WorldEntity | undefined;
}

/** A part that stands for where the set of `entity` is: a fixed body before decoration, then the first by id. */
function anchorFor(entity: WorldEntity, store: Entities): WorldEntity | null {
  const tag = groupTag(entity);
  if (tag === null) return null;
  const rank = (e: WorldEntity): string => `${e.body ? 0 : 1}${e.id}`;
  let best: WorldEntity | null = null;
  for (const other of store.entities()) {
    if (other.id === entity.id || !isArrangeable(other) || groupTag(other) !== tag) continue;
    if (!best || rank(other) < rank(best)) best = other;
  }
  return best;
}

export function poseOf(entity: WorldEntity, store: Entities): SetPose {
  const anchor = anchorFor(entity, store);
  return {
    pos: [...entity.pos],
    rot: [...entity.rot],
    ...(anchor ? { anchor: { id: anchor.id, pos: [...anchor.pos], rot: [...anchor.rot] } } : {}),
  };
}

function multiply([ax, ay, az, aw]: Readonly<QuatTuple>, [bx, by, bz, bw]: Readonly<QuatTuple>): QuatTuple {
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** Where a pose is now: carried along as far as its set has been moved and turned since. */
export function poseNow({ pos, rot, anchor }: SetPose, store: Entities): Pose {
  const now = anchor && store.get(anchor.id);
  if (!anchor || !now) return { pos: [...pos], rot: [...rot] };
  const [x, y, z, w] = anchor.rot;
  const turn = multiply(now.rot, [-x, -y, -z, w]);
  const from: QuatTuple = [pos[0] - anchor.pos[0], pos[1] - anchor.pos[1], pos[2] - anchor.pos[2], 0];
  const [dx, dy, dz] = multiply(multiply(turn, from), [-turn[0], -turn[1], -turn[2], turn[3]]);
  return { pos: [now.pos[0] + dx, now.pos[1] + dy, now.pos[2] + dz], rot: multiply(turn, rot) };
}
