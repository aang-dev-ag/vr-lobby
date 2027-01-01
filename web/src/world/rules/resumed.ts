/**
 * What a set that starts over needs so that the room stays as it left it. A script keeps nothing but its
 * variables through a reload, a live update or the page turning out to be the guest: it runs from the top, and
 * a game that builds itself spawns its things again and reads where they stand. Both went wrong: the things
 * were there already, so the spawn failed and the game stopped with an error; and a thing the script was
 * moving stood in the middle of its way, which the script then took for where it starts from.
 *
 * So a set remembers what it made, and where each thing stood before it first moved it. No DOM here.
 */
import { poseNow, poseOf, type Entities, type SetPose } from '../sets.ts';
import type { EntityPatch, WorldEntity } from '../types.ts';

/** As many things moved by one script are remembered; a game moves a handful. */
export const MAX_REST = 256;
/** As many ids of what a set made are kept: the room holds no more entities. */
export const MAX_MADE = 1024;

export interface Resumable {
  /** What this run has spawned. */
  made: Set<string>;
  /** What the run before this one had spawned: there still, as it was left, and not to be made twice. */
  before: Set<string>;
  /** Where each thing stood when the script first moved it. */
  rest: Map<string, SetPose>;
}

type SavedRest = [id: string, pos: SetPose['pos'], rot: SetPose['rot'], anchor?: SetPose['anchor']];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const numbers = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every((x) => typeof x === 'number' && Number.isFinite(x));

/**
 * The thing a spawn asks for, where the run before this one made it and it still stands. It is left as it is:
 * moved, recoloured, with the score it shows. Anything else is spawned as ever, and fails if the id is taken.
 */
export function standing(set: Resumable, spec: unknown, store: Entities): WorldEntity | undefined {
  const id = isObject(spec) ? spec.id : undefined;
  if (typeof id !== 'string' || !set.before.delete(id)) return undefined;
  const there = store.get(id);
  if (there) set.made.add(id);
  return there;
}

/** The script moves `id` for the first time: where it stands now is where it rests. True when that was noted now. */
export function noteRest(set: Resumable, id: string, store: Entities): boolean {
  if (set.rest.has(id) || set.rest.size >= MAX_REST) return false;
  const entity = store.get(id);
  if (entity) set.rest.set(id, poseOf(entity, store));
  return entity !== undefined;
}

const apart = (a: readonly number[], b: readonly number[]): number => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);

/**
 * Before a script starts over: what it was moving goes back to where it stood before it was first moved, so
 * that the script finds what it found the first time. A set that a player carried elsewhere since has taken
 * that place along if its script follows the set, and left it behind if the script wrote the place down once;
 * which of the two is seen from where the thing is now.
 */
export function toRest(set: Resumable, store: Entities & { update(id: string, patch: EntityPatch): unknown }): void {
  for (const [id, rest] of set.rest) {
    const entity = store.get(id);
    if (!entity) continue;
    const carried = poseNow(rest, store);
    const { pos, rot } = apart(carried.pos, entity.pos) < apart(rest.pos, entity.pos) ? carried : rest;
    if (apart(pos, entity.pos) === 0 && rot.every((v, i) => v === entity.rot[i])) continue;
    try {
      store.update(id, { pos: [...pos], rot: [...rot] });
    } catch (err) {
      console.warn(`[rules] "${id}" could not be put back where its script found it:`, err);
    }
  }
  set.rest.clear();
}

export const savedMade = (set: Resumable): string[] => [...new Set([...set.before, ...set.made])].slice(-MAX_MADE);

export const savedRest = (set: Resumable): SavedRest[] => [...set.rest].map(([id, { pos, rot, anchor }]): SavedRest => (anchor ? [id, pos, rot, anchor] : [id, pos, rot]));

/** Whatever was kept, from disk or the build before; what does not read as it should is left out. */
export function readMade(raw: unknown): Set<string> {
  return new Set(Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string').slice(-MAX_MADE) : []);
}

export function readRest(raw: unknown): Map<string, SetPose> {
  const rest = new Map<string, SetPose>();
  for (const entry of Array.isArray(raw) ? raw.slice(0, MAX_REST) : []) {
    if (!Array.isArray(entry)) continue;
    const [id, pos, rot, anchor] = entry as unknown[];
    if (typeof id !== 'string' || !numbers(pos, 3) || !numbers(rot, 4)) continue;
    const held = isObject(anchor) && typeof anchor.id === 'string' && numbers(anchor.pos, 3) && numbers(anchor.rot, 4) ? (anchor as unknown as NonNullable<SetPose['anchor']>) : undefined;
    rest.set(id, { pos: pos as SetPose['pos'], rot: rot as SetPose['rot'], ...(held ? { anchor: held } : {}) });
  }
  return rest;
}
