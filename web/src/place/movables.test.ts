import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { createFakeStore, encodeFake } from '../world/fakeStore.testhelper.ts';
import { createWorldRuntime } from '../world/worldRuntime.ts';
import { WorldView } from '../world/worldView.ts';
import { isArrangeable, replace, worldMovable } from './movables.ts';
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
    replace(store.get('pillar')!, { store, book });
    expect(store.get('pillar')!.pos).toEqual([1, 0.5, -1]);
  });
});
