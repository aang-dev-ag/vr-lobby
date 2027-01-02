/** The physics a room has when nobody chose any changed from `simple` to `box3d`: what was saved, and a friend from before. */
import { describe, expect, it } from 'vitest';
import { memoryBackend } from '../store/db.ts';
import { createStore, type Store } from '../store/store.ts';
import { RoomKeeper, savedRoomKind } from './savedRoom.ts';
import { DEFAULT_PHYSICS, OLD_DEFAULT_PHYSICS, type PhysicsConfig, type WorldStore } from './types.ts';
import { createWorldStore, restoreWorld, snapshotWorld } from './worldStore.ts';

const ENGINES = ['none', 'simple', 'rapier', 'box3d'];
const LIGHT: PhysicsConfig = { engine: 'simple', gravity: [0, -3, 0] };

async function disk(physics?: PhysicsConfig, key = '~physics'): Promise<Store> {
  const store = createStore(memoryBackend());
  await store.collection(savedRoomKind);
  if (physics) store.opened(savedRoomKind).put(key, { born: '', physics });
  return store;
}

function page(store: Store, keys = new Map<string, string>()): WorldStore {
  const keeper = new RoomKeeper(store, { getItem: (key) => keys.get(key) ?? null, setItem: (key, value) => void keys.set(key, value) });
  const world = createWorldStore({ localPeerId: 0, engines: () => ENGINES, send: () => {} });
  keeper.attach(world);
  keeper.restore();
  return world;
}

const kept = (store: Store): PhysicsConfig | undefined => store.opened(savedRoomKind).get('~physics')?.physics;

describe('the usual physics', () => {
  it('are those of now in a room that keeps none, or keeps those of before', async () => {
    expect(page(await disk()).physics).toEqual(DEFAULT_PHYSICS);
    expect(page(await disk(OLD_DEFAULT_PHYSICS)).physics).toEqual(DEFAULT_PHYSICS);
  });

  it('leave a room with settings of its own alone', async () => {
    expect(page(await disk(LIGHT)).physics).toEqual(LIGHT);
  });

  it('do not take back the old engine from who chooses it now', async () => {
    const [store, keys] = [await disk(OLD_DEFAULT_PHYSICS), new Map<string, string>()];
    page(store, keys).setPhysics(structuredClone(OLD_DEFAULT_PHYSICS));
    expect(page(store, keys).physics).toEqual(OLD_DEFAULT_PHYSICS);
  });

  it('of before are not written down when they come from a friend’s page or the page before a live update', async () => {
    const store = await disk();
    const world = page(store);
    world.handleMessage({ type: 'world_hello', v: 1, peer_id: 1, engines: ENGINES, entities: 0 });
    world.handleMessage({ type: 'world_physics', rev: 9, physics: OLD_DEFAULT_PHYSICS });
    expect(world.physics).toEqual(OLD_DEFAULT_PHYSICS);
    expect(kept(store)).toBeUndefined();
    restoreWorld(world, snapshotWorld(world));
    expect(kept(store)).toBeUndefined();
  });
});
