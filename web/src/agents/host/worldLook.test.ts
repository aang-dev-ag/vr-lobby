import { describe, expect, it } from 'vitest';
import type { WorldEntity } from '../../world/types.ts';
import { MAX_LOOK_ENTITIES, lookAtEntities } from './worldLook.ts';

const room = (n: number): WorldEntity[] =>
  Array.from({ length: n }, (_, i) => ({ id: `e${i}`, nid: i + 1, creator: 0, owner: 0, pos: [i, 0, 0], rot: [0, 0, 0, 1], ...(i % 2 ? { tags: ['odd'] } : {}) }));
const ids = (of: { entities: WorldEntity[] }): string[] => of.entities.map((e) => e.id);

describe('what an agent sees of the entities', () => {
  it('is all of them, and nothing about parts, while they fit', () => {
    expect(lookAtEntities(room(3), {})).toEqual({ entities: room(3) });
  });

  it('is a part of a big room, which says how many are left, and the next one on asking', () => {
    const all = room(MAX_LOOK_ENTITIES + 20);
    const first = lookAtEntities(all, {});
    expect(first).toMatchObject({ matching: all.length, more: 20 });
    const rest = lookAtEntities(all, { skip: MAX_LOOK_ENTITIES });
    expect(rest).toMatchObject({ matching: all.length, more: 0 });
    expect([...ids(first), ...ids(rest)]).toEqual(ids({ entities: all }));
  });

  it('can be narrowed to a tag, and begins with the nearest', () => {
    expect(ids(lookAtEntities(room(6), { tag: 'odd', near: [6, 0, 0] }))).toEqual(['e5', 'e3', 'e1']);
  });

  it('refuses what makes no sense', () => {
    for (const bad of [{ tag: 1 }, { near: [0, 1] }, { skip: -1 }, { skip: 0.5 }]) expect(() => lookAtEntities([], bad)).toThrow();
  });
});
