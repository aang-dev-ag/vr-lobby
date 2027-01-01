/** What is made again goes where the players had it; what a reload brings back stands where it stood. */
import { describe, expect, it, vi } from 'vitest';

import { createWorldStore } from '../world/worldStore.ts';
import type { EntitySpec } from '../world/types.ts';
import { PLACEMENTS_KEY } from './placements.ts';
import { createRoomPlacements } from './room.ts';
import type { RoomPlacementOptions } from './roomArranger.ts';

const lamp = (id: string): EntitySpec => ({ id, pos: [1, 0.5, 1], shape: { kind: 'box', size: [0.2, 0.2, 0.2] } });
const moved = (id: string) => ({ key: `world:${id}`, at: 5, pos: [3, 0, 3], yaw: 1, from: [1, 0.5, 1] });

function room(ids: string[]) {
  const kept = new Map([[PLACEMENTS_KEY, JSON.stringify(ids.map(moved))]]);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const placements = createRoomPlacements({
    storage: { getItem: (key: string) => kept.get(key) ?? null, setItem: () => undefined },
    localPeerId: () => 0,
    send: () => undefined,
  } as unknown as RoomPlacementOptions);
  const store = createWorldStore({ localPeerId: 0, engines: () => ['simple'], send: () => undefined });
  const at = (id: string): number[] => [...store.get(id)!.pos].map((v) => Math.round(v * 100) / 100);
  const settled = async (): Promise<void> => {
    await import('./roomArranger.ts');
    for (let i = 0; i < 5; i++) await new Promise((done) => setTimeout(done, 2));
  };
  return { placements, store, at, settled };
}

describe('the places the players gave things', () => {
  it('are not given again to what a reload brings back, which stands where it was left', async () => {
    const { placements, store, at, settled } = room(['back', 'later']);
    placements.watch(store, 0);
    // The saved room, put into the world as it is made: carried away once, and put back by hand since.
    store.spawn(lamp('back'));
    await settled();
    expect(at('back')).toEqual([1, 0.5, 1]);
    // Made anew by a game that starts again, it goes where the players had it.
    store.spawn(lamp('later'));
    await settled();
    expect(at('later')).toEqual([3, 0.1, 3]);
    expect(at('back')).toEqual([1, 0.5, 1]);
  });

  it('are not given to what the friend’s page made', async () => {
    const { placements, store, at, settled } = room(['theirs']);
    placements.watch(store, 0);
    await settled();
    store.handleMessage({ type: 'world_spawn', rev: 5, entity: { ...lamp('theirs'), nid: 40001, creator: 1, owner: 1, rot: [0, 0, 0, 1] } } as never);
    await settled();
    expect(at('theirs')).toEqual([1, 0.5, 1]);
  });
});
