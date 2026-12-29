import { validateEntitySpec } from '../messages.ts';
import { WORLD_MAX_ENTITIES, type EntitySpec, type WorldEntity } from '../types.ts';
import { WorldError } from '../types.ts';
import { PROTOTYPE_TAG } from './builders.ts';

/**
 * Puts prototypes into the world. Each has a name: its entities are tagged with it, and building a name
 * that is there already puts the new thing in its place, so that a knocked-over tower is set up again
 * by building it again.
 */

export interface Thing {
  name: string;
  specs: readonly EntitySpec[];
}

export interface BuildStore {
  readonly size: number;
  entities(): Iterable<WorldEntity>;
  get(id: string): WorldEntity | undefined;
  spawn(spec: EntitySpec): WorldEntity;
  remove(id: string): boolean;
}

/** The names of the things built that are still there, newest last. */
export const nameTag = (name: string): string => `p-${name}`.slice(0, 48);

/** `name` as an entity id may hold it. */
export function thingName(name: string): string {
  const clean = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  return clean.slice(0, 40) || 'thing';
}

const isBuilt = (entity: WorldEntity): boolean => entity.tags?.includes(PROTOTYPE_TAG) === true;

export function removeThings(store: BuildStore, names?: readonly string[]): number {
  const tags = names?.map((n) => nameTag(thingName(n)));
  const ids = [...store.entities()].filter((e) => isBuilt(e) && (!tags || e.tags!.some((t) => tags.includes(t)))).map((e) => e.id);
  for (const id of ids) store.remove(id);
  return ids.length;
}

/** All of them or, where one cannot be, none. Returns the ids each thing got. */
export function buildThings(store: BuildStore, things: readonly Thing[]): Array<{ name: string; ids: string[] }> {
  const taken = new Set<string>();
  const planned = things.map((thing) => {
    let name = thingName(thing.name);
    for (let n = 2; taken.has(name); n++) name = `${thingName(thing.name)}-${n}`;
    taken.add(name);
    const tags = [PROTOTYPE_TAG, nameTag(name)];
    return { name, specs: thing.specs.map((spec) => validateEntitySpec({ ...spec, tags })) };
  });
  const replaced = new Set(planned.map((p) => nameTag(p.name)));
  const all = [...store.entities()];
  const leaving = new Set(all.filter((e) => isBuilt(e) && e.tags!.some((t) => replaced.has(t))).map((e) => e.id));
  const count = planned.reduce((sum, p) => sum + p.specs.length, 0);
  if (store.size - leaving.size + count > WORLD_MAX_ENTITIES) {
    throw new WorldError('limit', `that is ${count} objects, and the room holds ${WORLD_MAX_ENTITIES}; remove some first`);
  }
  for (const id of leaving) store.remove(id);
  return planned.map(({ name, specs }) => {
    const ids = specs.map((spec, i) => {
      const base = specs.length === 1 ? name : `${name}-${i + 1}`;
      let id = base;
      for (let n = 2; store.get(id); n++) id = `${base}-${n}`;
      return store.spawn({ ...spec, id }).id;
    });
    return { name, ids };
  });
}
