/**
 * What `world_get` answers of the room's entities. A room may hold thousands, which is more than an agent can read:
 * then it gets a part, is told how many there are, and can ask for those of a tag, near a place, or the next part.
 */
import { WorldError, type WorldEntity } from '../../world/types.ts';

/** As many in one answer. Every room was within it while rooms held 256. */
export const MAX_LOOK_ENTITIES = 500;

export interface EntitiesSeen {
  entities: WorldEntity[];
  /** Only where that is not all there is: how many match, and how many of those come after these. */
  matching?: number;
  more?: number;
}

export function lookAtEntities(all: Iterable<WorldEntity>, { tag, near, skip = 0 }: Record<string, unknown>): EntitiesSeen {
  if (tag !== undefined && typeof tag !== 'string') throw new WorldError('invalid', 'tag has to be text');
  if (near !== undefined && !(Array.isArray(near) && near.length === 3 && near.every(Number.isFinite))) {
    throw new WorldError('invalid', 'near has to be [x, y, z]');
  }
  if (!Number.isInteger(skip) || (skip as number) < 0) throw new WorldError('invalid', 'skip has to be a whole number from 0');
  const from = skip as number;
  const found = [...all].filter((entity) => tag === undefined || entity.tags?.includes(tag as string));
  if (near) {
    const [x, y, z] = near as [number, number, number];
    const away = new Map(found.map((e) => [e, Math.hypot(e.pos[0] - x, e.pos[1] - y, e.pos[2] - z)]));
    found.sort((a, b) => away.get(a)! - away.get(b)!);
  }
  const entities = found.slice(from, from + MAX_LOOK_ENTITIES);
  if (entities.length === found.length) return { entities };
  return { entities, matching: found.length, more: Math.max(0, found.length - from - entities.length) };
}
