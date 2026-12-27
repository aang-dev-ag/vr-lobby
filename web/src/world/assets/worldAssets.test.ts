import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorldMessage, WorldStore } from '../types.ts';
import { WorldError } from '../types.ts';
import { createWorldStore, peerEngines } from '../worldStore.ts';
import { createAssetCache, memoryStorage, type AssetStorage } from './assetCache.ts';
import { png, triangleGlb, wav } from './assets.testhelper.ts';
import { ASSET_CHUNK_HEADER_BYTES } from './chunkCodec.ts';
import { createWorldAssets, type WorldAssets } from './worldAssets.ts';

interface Side {
  store: WorldStore;
  assets: WorldAssets;
  messages: WorldMessage[];
  chunks: Uint8Array[];
  open: boolean;
}

function makeSide(peerId: number, storage: AssetStorage = memoryStorage()): Side {
  const messages: WorldMessage[] = [];
  const chunks: Uint8Array[] = [];
  const store = createWorldStore({ localPeerId: peerId, engines: () => ['none'], send: (m) => messages.push(structuredClone(m)) });
  const side: Side = {
    store,
    messages,
    chunks,
    open: false,
    assets: createWorldAssets({
      store,
      cache: createAssetCache({ storage: async () => storage }),
      send: (m) => messages.push(structuredClone(m)),
      sendChunk: (bytes) => side.open && chunks.push(bytes.slice()) > 0,
      bufferedAmount: () => chunks.reduce((n, c) => n + c.length, 0),
      canAsk: () => side.open && peerEngines(store) !== null,
    }),
  };
  return side;
}

function connect(a: Side, b: Side): void {
  for (const side of [a, b]) {
    side.messages.length = side.chunks.length = 0;
    side.open = true;
    side.store.peerOpened();
    side.assets.channelOpened();
  }
}

function disconnect(...sides: Side[]): void {
  for (const side of sides) {
    side.open = false;
    side.store.peerClosed();
    side.assets.channelClosed();
  }
}

/** Until nothing has moved for a while. SHA-256 runs on another thread, so this has to take real time. */
async function run(a: Side, b: Side, damage: (chunk: Uint8Array) => void = () => {}): Promise<void> {
  for (let quiet = 0; quiet < 15; quiet++) {
    for (const [from, to] of [[a, b], [b, a]]) {
      for (const message of from.messages.splice(0)) {
        quiet = 0;
        if (!to.assets.handleMessage(message)) to.store.handleMessage(message);
      }
      for (const chunk of from.chunks.splice(0)) {
        quiet = 0;
        damage(chunk);
        to.assets.handleChunk(chunk);
      }
      from.assets.channelDrained();
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const stateAt = (side: Side, hash: string): string | undefined => side.assets.list().assets.find((x) => x.hash === hash)?.state;

const sides: Side[] = [];
const make: typeof makeSide = (...args) => {
  const side = makeSide(...args);
  sides.push(side);
  return side;
};
beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => {
  for (const { assets } of sides.splice(0)) assets.dispose();
  vi.restoreAllMocks();
});

describe('assets of two connected worlds', () => {
  it('reach the friend when an entity refers to them, and only then', async () => {
    const [a, b] = [make(0), make(1)];
    connect(a, b);
    const model = await a.assets.put(triangleGlb(), 'model/gltf-binary');
    const picture = await a.assets.put(png(8, 8, 50_000));
    expect(model).toMatchObject({ kind: 'model', model: { triangles: 1 } });
    await run(a, b);
    expect(b.assets.summary().count).toBe(0);

    a.store.spawn({ id: 'm', model: { asset: model.hash } });
    await run(a, b);
    expect(stateAt(b, model.hash)).toBe('ready');
    expect(b.assets.list().assets).toEqual([expect.objectContaining({ hash: model.hash, used_by: ['m'], kind: 'model' })]);
    expect(await b.assets.read(model.hash)).toEqual(triangleGlb());

    a.store.update('m', { material: { texture: picture.hash } });
    await run(a, b);
    expect(b.assets.summary()).toEqual({ count: 2, bytes: model.size + picture.size, pending: 0 });
    expect(b.assets.transferred.received).toBe(model.size + picture.size);
  });

  it('are refused and never used when damaged', async () => {
    const [a, b] = [make(0), make(1)];
    connect(a, b);
    const arrived = vi.fn();
    b.assets.subscribe((hash) => b.assets.meta(hash) && arrived(hash));
    const { hash } = await a.assets.put(png(8, 8, 30_000));
    a.store.spawn({ id: 'p', shape: { kind: 'box', size: [1, 1, 1] }, material: { texture: hash } });
    await run(a, b, (chunk) => void (chunk[ASSET_CHUNK_HEADER_BYTES + 40] ^= 1));
    expect(stateAt(b, hash)).toBe('failed');
    expect(b.assets.list().assets[0].problem).toContain('damaged');
    expect(b.assets.meta(hash)).toBeNull();
    expect(await b.assets.read(hash)).toBeNull();
    expect(arrived).not.toHaveBeenCalled();
    // The entity itself is unharmed, and the next connection brings the asset.
    expect(b.store.get('p')).toBeDefined();
    disconnect(a, b);
    connect(a, b);
    await run(a, b);
    expect(stateAt(b, hash)).toBe('ready');
  });

  it('come from the cache after a reload', async () => {
    const [a, b] = [make(0), make(1)];
    const storage = memoryStorage();
    const first = make(1, storage);
    connect(a, first);
    const { hash } = await a.assets.put(wav(0.5));
    a.store.spawn({ id: 's', sound: { asset: hash } });
    await run(a, first);
    expect(stateAt(first, hash)).toBe('ready');
    const sent = a.assets.transferred.sent;
    disconnect(a, first);

    const again = make(1, storage);
    connect(a, again);
    await run(a, again);
    expect(again.store.get('s')).toBeDefined();
    expect(stateAt(again, hash)).toBe('ready');
    expect(a.assets.transferred.sent).toBe(sent);
    expect(again.assets.transferred.received).toBe(0);

    // Without the cache it is sent.
    disconnect(a, again);
    connect(a, b);
    await run(a, b);
    expect(a.assets.transferred.sent).toBeGreaterThan(sent);
  });

  it('are not given out unless they belong to the room', async () => {
    const storage = memoryStorage();
    const earlier = make(0, storage);
    const { hash } = await earlier.assets.put(png(9, 9));
    const [a, b] = [make(0, storage), make(1)];
    connect(a, b);
    await run(a, b);
    b.store.spawn({ id: 'guess', shape: { kind: 'box', size: [1, 1, 1] } });
    b.assets.handleMessage({ type: 'world_asset_none', hash });
    b.messages.push({ type: 'world_asset_need', hash });
    a.messages.length = 0;
    const answers: unknown[] = [];
    const original = b.assets.handleMessage.bind(b.assets);
    b.assets.handleMessage = (m) => (answers.push(m), original(m));
    await run(a, b);
    expect(answers).toContainEqual({ type: 'world_asset_none', hash });
    expect(a.assets.transferred.sent).toBe(0);
  });

  it('leave a friend without the channel alone', async () => {
    const [a, b] = [make(0), make(1)];
    a.store.peerOpened();
    b.store.peerOpened(); // `open` stays false: the world is there, the channel is not
    const { hash } = await a.assets.put(png(8, 8));
    a.store.spawn({ id: 'p', shape: { kind: 'box', size: [1, 1, 1] }, material: { texture: hash } });
    await run(a, b);
    expect(stateAt(b, hash)).toBe('waiting');
    expect(b.store.get('p')).toBeDefined();
  });

  it('refuse what is announced as something else', async () => {
    const [a, b] = [make(0), make(1)];
    connect(a, b);
    const { hash } = await a.assets.put(png(8, 8));
    a.store.spawn({ id: 'm', shape: { kind: 'box', size: [1, 1, 1] }, material: { texture: hash } });
    const original = b.assets.handleMessage.bind(b.assets);
    b.assets.handleMessage = (m) => original((m as WorldMessage).type === 'world_asset_meta' ? { ...(m as object), mime: 'image/jpeg' } : m);
    await run(a, b);
    expect(stateAt(b, hash)).toBe('failed');
  });
});

describe('uploading', () => {
  it('says what is wrong', async () => {
    const { assets } = make(0);
    await expect(assets.put(png(8, 8), 'image/jpeg')).rejects.toThrow('image/png, not image/jpeg');
    await expect(assets.put(new Uint8Array(20))).rejects.toBeInstanceOf(WorldError);
    expect(assets.summary().count).toBe(0);
  });

  it('is needed before use, and the kind must fit', async () => {
    const { assets } = make(0);
    const { hash } = await assets.put(png(8, 8));
    expect(() => assets.requireKnown({ material: { texture: hash } })).not.toThrow();
    expect(() => assets.requireKnown({ model: { asset: hash } })).toThrow('image/png');
    expect(() => assets.requireKnown({ sound: { asset: 'f'.repeat(64) } })).toThrow('upload it first');
    expect(() => assets.requireKnown({ model: null, pos: [0, 0, 0] })).not.toThrow();
  });

  it('of the same file twice keeps one', async () => {
    const { assets } = make(0);
    const [one, two] = [await assets.put(png(8, 8)), await assets.put(png(8, 8))];
    expect(two).toEqual(one);
    expect(assets.summary().count).toBe(1);
  });
});
