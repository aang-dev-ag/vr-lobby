/** A room with as many things as it holds: what the page does in every frame has to stay small beside the frame. */
import * as THREE from 'three';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { memoryBackend } from '../store/db.ts';
import { createStore } from '../store/store.ts';
import { RoomKeeper, savedRoomKind } from './savedRoom.ts';
import { WORLD_MAX_ENTITIES } from './types.ts';
import { WorldInteract } from './worldInteract.ts';
import { createWorldRuntime } from './worldRuntime.ts';
import { createWorldStore } from './worldStore.ts';
import { WorldView } from './worldView.ts';

/** Far above what was measured (0.2 to 1.5 ms), for a slow and busy computer, and far below what it was before. */
const AIM_MS = 2;
const FRAME_MS = 6;
const CLEAR_MS = 3000;

/** The quickest of a few, which a busy computer disturbs least. */
function quickest(run: () => void, times = 15): number {
  let best = Infinity;
  for (let i = 0; i < times; i++) {
    const from = performance.now();
    run();
    best = Math.min(best, performance.now() - from);
  }
  return best;
}

const disk = createStore(memoryBackend());
await disk.collection(savedRoomKind);
const store = createWorldStore({ localPeerId: 0, engines: () => ['simple', 'box3d'], send: () => {} });
const view = new WorldView({ store });
const runtime = createWorldRuntime({ store, localPeerId: 0, view, encodeStates: () => [], sendState: () => {} });
const interact = new WorldInteract({ store, runtime, view });
const keeper = new RoomKeeper(disk);
keeper.attach(store);
for (let i = 0; i < WORLD_MAX_ENTITIES; i++) {
  store.spawn({ id: `e${i}`, pos: [(i % 123) * 0.4 - 25, 0.1, Math.floor(i / 123) * 0.4 - 25], shape: { kind: 'box', size: [0.2, 0.2, 0.2] }, body: { type: 'fixed' }, grabbable: true });
}
afterAll(() => view.dispose());

describe('a full room', () => {
  it('draws its plain blocks together and sends only what moved', () => {
    const [batch] = view.group.children as THREE.InstancedMesh[];
    expect(view.group.children).toHaveLength(1);
    expect(batch!.count).toBe(WORLD_MAX_ENTITIES);
    batch!.instanceMatrix.clearUpdateRanges();
    view.setPose('e7', [0, 1, 0], [0, 0, 0, 1]);
    view.setPose('e9', [0, 2, 0], [0, 0, 0, 1]);
    expect(batch!.instanceMatrix.updateRanges).toEqual([{ start: 7 * 16, count: 3 * 16 }]);
  });

  it('costs little in each frame', async () => {
    let now = 0;
    const frame = (): void => runtime.step(1 / 72, (now += 1000 / 72));
    await vi.waitFor(() => {
      frame();
      expect(runtime.engine).toBe('box3d');
    });
    expect(quickest(frame)).toBeLessThan(FRAME_MS);
    const [from, way] = [new THREE.Vector3(0, 1.5, 0), new THREE.Vector3(0.3, -0.5, -1).normalize()];
    interact.setLocalHand('left', from, new THREE.Quaternion());
    expect(quickest(() => void interact.aim('left', from, way))).toBeLessThan(AIM_MS);
    way.fromArray(store.get('e5000')!.pos).sub(from).normalize();
    expect(view.pick(from, way)).not.toBeNull();
  });

  it('writes down where thousands of moved things are over many frames, and all at once when asked', () => {
    const saves = vi.spyOn(disk.opened(savedRoomKind), 'put');
    const ids = Array.from({ length: 3000 }, (_, i) => `e${i * 2}`);
    const move = (y: number): void => {
      for (const id of ids) store.setPose(id, [0, y, 0], [0, 0, 0, 1]);
    };
    move(1);
    let now = 20_000;
    keeper.update(now);
    expect(saves.mock.calls.length).toBeLessThanOrEqual(25);
    for (let i = 0; i < 300; i++) keeper.update((now += 14));
    const last = disk.opened(savedRoomKind).all().filter(([, thing]) => thing.entity?.pos?.[1] === 1);
    expect(last).toHaveLength(ids.length);
    move(2);
    keeper.savePoses();
    expect(disk.opened(savedRoomKind).all().filter(([, thing]) => thing.entity?.pos?.[1] === 2)).toHaveLength(ids.length);
    saves.mockRestore();
  });

  it('is cleared at once, and every removal is remembered', () => {
    const from = performance.now();
    store.clear();
    expect(performance.now() - from).toBeLessThan(CLEAR_MS);
    const kept = disk.opened(savedRoomKind).all();
    expect(kept.filter(([, thing]) => thing.gone)).toHaveLength(WORLD_MAX_ENTITIES);
  });
});
