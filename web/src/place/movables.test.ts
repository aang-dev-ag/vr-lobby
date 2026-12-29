import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { createFakeStore, encodeFake } from '../world/fakeStore.testhelper.ts';
import { createWorldRuntime } from '../world/worldRuntime.ts';
import { WorldView } from '../world/worldView.ts';
import { buildThings, type Thing } from '../world/prototypes/build.ts';
import * as make from '../world/prototypes/builders.ts';
import { groupTag, isArrangeable } from '../world/sets.ts';
import { groupMovable, replace, worldMovable } from './movables.ts';
import { PlacementBook } from './placements.ts';

async function makeRoom() {
  const store = createFakeStore(0);
  const view = new WorldView({ store });
  const runtime = createWorldRuntime({ store, localPeerId: 0, encodeStates: encodeFake, sendState: () => {}, view });
  let now = 1000;
  const frame = (n = 30): void => {
    for (let i = 0; i < n; i++) {
      now += 1000 / 72;
      runtime.step(1 / 72, now);
      view.update(1 / 72, new THREE.Vector3(0, 1.6, 2));
    }
  };
  await new Promise((resolve) => setTimeout(resolve, 5));
  const book = new PlacementBook();
  return { store, view, runtime, book, frame };
}

// Not grabbable, and no body: what an agent builds as scenery.
const PILLAR = { id: 'pillar', pos: [0, 0.5, 0] as [number, number, number], shape: { kind: 'box' as const, size: [0.2, 1, 0.2] } };

describe('a thing of the agent world', () => {
  it('has a handle only when it is scenery, not when it is played with', () => {
    expect(isArrangeable({})).toBe(true);
    expect(isArrangeable({ body: { type: 'fixed' } })).toBe(true);
    expect(isArrangeable({ grabbable: true })).toBe(false);
    expect(isArrangeable({ body: { type: 'dynamic' } })).toBe(false);
    expect(isArrangeable({ body: { type: 'kinematic' } })).toBe(false);
    expect(isArrangeable({ body: { type: 'fixed', sensor: true } })).toBe(false);
  });

  it('is moved and turned whether or not it can be picked up, and goes there when made again', async () => {
    const { store, view, runtime, book, frame } = await makeRoom();
    store.spawn({ ...PILLAR });
    frame();
    const movable = worldMovable('pillar', { store, runtime, view, book });
    expect(movable.intersect(new THREE.Vector3(0, 0.5, 2), new THREE.Vector3(0, 0, -1))).toBeCloseTo(1.9);
    expect(movable.base(new THREE.Vector3()).y).toBeCloseTo(0);
    expect(movable.grab!()).toBe(true);
    movable.moveTo(new THREE.Vector3(1, 0, -1), 1);
    frame();
    movable.drop!();
    frame();
    const moved = store.get('pillar')!;
    expect(moved.pos[0]).toBeCloseTo(1);
    expect(moved.pos[1]).toBeCloseTo(0.5);
    expect(moved.rot[1]).toBeCloseTo(Math.sin(0.5));

    book.set('world:pillar', [1, 0, -1], 1, [0, 0.5, 0]);
    store.remove('pillar');
    store.spawn({ ...PILLAR });
    replace([store.get('pillar')!], { store, book });
    expect(store.get('pillar')!.pos).toEqual([1, 0.5, -1]);
  });
});

describe('what was built as one set', () => {
  const lane = (): Thing[] => [
    { name: 'sign', specs: make.sign([1, 0, 0], 'Bowling') },
    { name: 'stand', specs: make.table([0, 0, 0], 0.4) },
    { name: 'ball', specs: make.ball([0, make.TABLE_HEIGHT_M, 0]) },
  ];

  it('is moved by one gizmo, scenery and ball together, and goes there when built again', async () => {
    const { store, view, runtime, book, frame } = await makeRoom();
    buildThings(store, lane(), 'bowling');
    frame();
    const members = [...store.entities()];
    expect(new Set(members.map(groupTag))).toEqual(new Set(['g-bowling']));
    const movable = groupMovable('g-bowling', members, { store, runtime, view, book });
    expect(movable.title).toBe('Bowling');
    // Above the middle of the whole lane, not above any one thing of it.
    expect(movable.top(new THREE.Vector3()).x).toBeGreaterThan(0.3);
    const before = new Map(members.map((e) => [e.id, [...e.pos]]));
    const from = movable.base(new THREE.Vector3());
    expect(from.y).toBeCloseTo(0);

    expect(movable.grab!()).toBe(true);
    movable.moveTo(from.clone().add(new THREE.Vector3(0, 0, -2)), 0);
    frame(1);
    movable.drop!();
    for (const e of members) {
      expect(e.pos[0]).toBeCloseTo(before.get(e.id)![0]!, 1);
      expect(e.pos[2]).toBeCloseTo(before.get(e.id)![2]! - 2, 1);
    }

    book.set('group:g-bowling', [from.x, from.y, from.z - 2], 0, from.toArray());
    buildThings(store, lane(), 'bowling');
    replace([...store.entities()], { store, book });
    for (const e of store.entities()) expect(e.pos[2]).toBeCloseTo(before.get(e.id)![2]! - 2);
  });

  it('spawned one at a time stays where it is spawned, rather than come apart', async () => {
    const { store, book } = await makeRoom();
    const part = (id: string, x: number) => store.spawn({ ...PILLAR, id, pos: [x, 0.5, 0], tags: ['g-stall'] });
    book.set('group:g-stall', [0, 0, -2], 0, [0, 0, 0]);
    replace([part('a', 0)], { store, book });
    replace([part('b', 1)], { store, book });
    expect([...store.entities()].map((e) => e.pos[2])).toEqual([0, 0]);
  });

  it('keeps its set when one thing of it is built again', async () => {
    const { store } = await makeRoom();
    buildThings(store, lane(), 'bowling');
    buildThings(store, [{ name: 'ball', specs: make.ball([0, 1, 0]) }]);
    expect(groupTag(store.get('ball')!)).toBe('g-bowling');
  });
});
