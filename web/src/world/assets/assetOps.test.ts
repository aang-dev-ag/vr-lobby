import { describe, expect, it, vi } from 'vitest';
import bridgeAssets from '../../../../tools/lobby-bridge/src/assets.js?raw';
import bridgeTools from '../../../../tools/lobby-bridge/src/tools.js?raw';
import * as types from '../types.ts';
import { createWorldStore } from '../worldStore.ts';
import { createAssetCache, memoryStorage } from './assetCache.ts';
import { createAssetOps } from './assetOps.ts';
import { png } from './assets.testhelper.ts';
import { createWorldAssets } from './worldAssets.ts';

function setup() {
  const send = vi.fn();
  const store = createWorldStore({ localPeerId: 0, engines: () => ['none'], send });
  const assets = createWorldAssets({
    store,
    cache: createAssetCache({ storage: async () => memoryStorage() }),
    send: () => {},
    sendChunk: () => false,
    bufferedAmount: () => 0,
    canAsk: () => false,
  });
  return { store, send, ops: createAssetOps(store, assets) };
}

const base64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));

describe('asset ops', () => {
  it('upload base64 and list it', async () => {
    const { ops } = setup();
    const info = await ops.asset_put({ mime: 'image/png', data_b64: base64(png(8, 4)) });
    expect(info).toMatchObject({ mime: 'image/png', kind: 'image', size: 33, image: { width: 8, height: 4 } });
    expect(await ops.asset_list({})).toMatchObject({ assets: [{ state: 'ready', used_by: [] }], total_bytes: 33 });
  });

  it('say what is wrong with the arguments', async () => {
    const { ops } = setup();
    await expect(ops.asset_put({})).rejects.toThrow('data_b64');
    await expect(ops.asset_put({ data_b64: 'data:image/png;base64,AA==' })).rejects.toThrow('prefix');
    await expect(ops.asset_put({ data_b64: 'A'.repeat(6_000_000) })).rejects.toMatchObject({ code: 'limit' });
  });

  it('play and stop the sound of an entity that has one', async () => {
    const { ops, store, send } = setup();
    const events: unknown[] = [];
    store.subscribe((c) => c.kind === 'event' && events.push(c.event));
    store.peerOpened();
    store.handleMessage({ type: 'world_hello', v: 1, peer_id: 1, engines: ['none'], entities: 0 });
    store.spawn({ id: 'mute', shape: { kind: 'sphere', size: [1] } });
    store.spawn({ id: 'bell', sound: { asset: 'a'.repeat(64) } });
    await expect(ops.play_sound({ id: 'nope' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(ops.play_sound({ id: 'mute' })).rejects.toThrow('has no sound');
    await ops.play_sound({ id: 'bell' });
    await ops.play_sound({ id: 'bell', stop: true });
    expect(events).toMatchObject([{ name: 'play', id: 'bell' }, { name: 'stop', id: 'bell' }]);
    expect(send).toHaveBeenCalledWith({ type: 'world_event', event: { name: 'play', id: 'bell' } });
  });
});

describe('the bridge', () => {
  const constant = (name: string): number => {
    const [, expression] = new RegExp(`export const ${name} = ([\\d *]+);`).exec(bridgeAssets) ?? [];
    return expression.split('*').reduce((n, factor) => n * Number(factor), 1);
  };

  it('has the same limits and types', () => {
    expect(constant('MAX_ASSET_BYTES')).toBe(types.WORLD_MAX_ASSET_BYTES);
    expect(constant('MAX_ASSETS')).toBe(types.WORLD_MAX_ASSETS);
    expect(constant('MAX_ASSETS_BYTES')).toBe(types.WORLD_MAX_ASSETS_BYTES);
    const listed = Array.from(bridgeAssets.matchAll(/^ {2}'([a-z-]+\/[a-z-]+)': \[/gm), (m) => m[1]);
    expect(listed).toEqual(Object.keys(types.WORLD_ASSET_TYPES));
  });

  it('tells agents the same limits', () => {
    for (const text of [
      `.min(${types.WORLD_MIN_MODEL_SCALE})\n      .max(${types.WORLD_MAX_MODEL_SCALE})`,
      `.min(${types.WORLD_MIN_REF_DISTANCE_M}).max(${types.WORLD_MAX_REF_DISTANCE_M})`,
      `most ${types.WORLD_MAX_MODEL_TRIANGLES} triangles and ${types.WORLD_MAX_MODEL_TEXTURES} '`,
      `at most ${types.WORLD_MAX_SOUND_S} s.`,
    ]) {
      expect(bridgeTools).toContain(text);
    }
  });
});
