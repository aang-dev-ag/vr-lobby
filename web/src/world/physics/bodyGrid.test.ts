import { describe, expect, it } from 'vitest';
import { BodyGrid, type GridBody } from './bodyGrid.ts';
import { makeBodyPose } from './noneBackend.ts';
import { SimpleBackend } from './simpleBackend.ts';

/** The same numbers every time. */
function numbers(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

describe('the grid of the simple engine', () => {
  it('finds every body that is near enough, in order, while they move, come and go', () => {
    const next = numbers(7);
    const grid = new BodyGrid<GridBody>();
    const all: GridBody[] = [];
    for (let i = 0; i < 400; i++) {
      // Some wider than a square, some outside the room.
      all.push({ px: next() * 80 - 40, pz: next() * 80 - 40, radius: i % 20 === 0 ? 3 : next(), cell: -1, slot: 0, order: i });
      grid.place(all[i]!);
    }
    for (let round = 0; round < 60; round++) {
      const moved = all[Math.floor(next() * all.length)]!;
      moved.px += next() * 8 - 4;
      moved.pz += next() * 8 - 4;
      grid.place(moved);
      if (round % 6 === 0) grid.remove(all.pop()!);
      const [body, reach] = [all[Math.floor(next() * all.length)]!, next() * 2];
      const found = grid.near(all, body, reach);
      const near = all.filter((b) => Math.hypot(b.px - body.px, b.pz - body.pz) <= reach + b.radius);
      expect(near.filter((b) => !found.includes(b))).toEqual([]);
      expect(found.map((b) => b.order)).toEqual(found.map((b) => b.order).sort((a, b) => a - b));
    }
  });

  it('lets a ball land on a block among thousands, and a second one dropped on it hit', () => {
    const engine = new SimpleBackend({ engine: 'simple', gravity: [0, -9.81, 0] });
    const at = (x: number, y: number, z: number) => Object.assign(makeBodyPose(), { pos: [x, y, z] });
    for (let i = 0; i < 2500; i++) engine.addBody(`b${i}`, { type: 'fixed' }, { kind: 'box', size: [1, 0.5, 1] }, 1, at((i % 50) - 25, 0.25, Math.floor(i / 50) - 25));
    engine.addBody('ball', { type: 'dynamic', restitution: 0 }, { kind: 'sphere', size: [0.1] }, 1, at(3, 2, 4));
    const pose = makeBodyPose();
    for (let i = 0; i < 200; i++) engine.step(1 / 72);
    engine.readBody('ball', pose);
    expect(pose.pos[1]).toBeCloseTo(0.6, 2);
    expect(pose.sleeping).toBe(true);
    engine.drainContacts();
    engine.addBody('shot', { type: 'dynamic' }, { kind: 'sphere', size: [0.1] }, 1, at(3, 1.5, 4));
    for (let i = 0; i < 60; i++) engine.step(1 / 72);
    expect(engine.drainContacts().some((c) => [c.a, c.b].sort().join() === 'ball,shot')).toBe(true);
  });
});
