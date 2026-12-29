import { describe, expect, it, vi } from 'vitest';
import bridgeAssets from '../../../../bridge/crates/vr-lobby-bridge/src/assets.rs?raw';
import bridgeTools from '../../../../bridge/crates/vr-lobby-bridge/assets/tools.json';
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
  it('has the same limits and types', () => {
    const [, expression = ''] = /pub const MAX_ASSET_BYTES: usize = ([\d *]+);/.exec(bridgeAssets) ?? [];
    expect(expression.split('*').reduce((n, factor) => n * Number(factor), 1)).toBe(types.WORLD_MAX_ASSET_BYTES);
    const listed = Array.from(bridgeAssets.matchAll(/"([a-z-]+\/[a-z-]+)",/g), (m) => m[1]);
    expect([...new Set(listed)].sort()).toEqual(Object.keys(types.WORLD_ASSET_TYPES).sort());
  });

  it('tells agents the same limits', () => {
    const tool = (name: string) => bridgeTools.room.find((t) => t.name === name)!;
    const spawn = tool('world_spawn').inputSchema as unknown as { properties: Record<string, { properties: Record<string, object> }> };
    expect(spawn.properties.model.properties.scale).toMatchObject({ minimum: types.WORLD_MIN_MODEL_SCALE, maximum: types.WORLD_MAX_MODEL_SCALE });
    expect(spawn.properties.sound.properties.ref_distance).toMatchObject({
      minimum: types.WORLD_MIN_REF_DISTANCE_M,
      maximum: types.WORLD_MAX_REF_DISTANCE_M,
    });
    const upload = tool('world_upload_asset').description;
    expect(upload).toContain(`most ${types.WORLD_MAX_MODEL_TRIANGLES} triangles and ${types.WORLD_MAX_MODEL_TEXTURES} `);
    expect(upload).toContain(`at most ${types.WORLD_MAX_SOUND_S} s.`);
  });
});
