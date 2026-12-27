import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WORLD_MAX_ASSETS, WORLD_MAX_ASSETS_BYTES, WORLD_MAX_ASSET_BYTES, WorldError } from '../types.ts';
import { createAssetCache, memoryStorage, type AssetCache, type AssetMeta, type AssetStorage } from './assetCache.ts';

const NONE: ReadonlySet<string> = new Set();
const hashOf = (n: number): string => n.toString(16).padStart(64, '0');
let time = 0;

const meta = (n: number, size = 10): Omit<AssetMeta, 'used_at'> => ({ hash: hashOf(n), size, mime: 'image/png', details: {} });
const make = (storage: AssetStorage = memoryStorage()): AssetCache =>
  createAssetCache({ storage: async () => storage, now: () => time });
const put = (cache: AssetCache, n: number, inUse = NONE, size = 10, allowance?: number) =>
  cache.add(meta(n, size), new Uint8Array(size).fill(n), inUse, allowance);
const held = (cache: AssetCache): number[] => Array.from(cache.metas(), (m) => parseInt(m.hash, 16)).sort((a, b) => a - b);

beforeEach(() => {
  time = 1_000_000;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('the asset cache', () => {
  it('gives back what an earlier visit left', async () => {
    const storage = memoryStorage();
    await put(make(storage), 1);
    const later = make(storage);
    expect(later.get(hashOf(1))).toBeUndefined();
    await later.ready;
    expect(later.get(hashOf(1))).toMatchObject(meta(1));
    expect(await later.read(hashOf(1))).toEqual(new Uint8Array(10).fill(1));
    expect(await later.read(hashOf(2))).toBeNull();
  });

  it('does not open the storage before something needs it', async () => {
    const storage = vi.fn(async () => memoryStorage());
    const cache = createAssetCache({ storage, now: () => time });
    cache.adopt([]);
    expect(cache.get(hashOf(1))).toBeUndefined();
    expect([...cache.metas()]).toEqual([]);
    cache.close();
    await Promise.resolve();
    expect(storage).not.toHaveBeenCalled();
    expect(cache.loaded).toBe(false);
    await cache.ready;
    await cache.read(hashOf(1));
    expect(storage).toHaveBeenCalledTimes(1);
    expect(cache.loaded).toBe(true);
  });

  it('lets the least recently used go first, and never one in use', async () => {
    const cache = make();
    for (let n = 0; n < WORLD_MAX_ASSETS; n++) {
      time += 1000;
      await put(cache, n);
    }
    time += 100_000;
    await cache.read(hashOf(1)); // used again: now 2 is the oldest that is free
    await put(cache, 100, new Set([hashOf(0)]));
    expect(held(cache)).toHaveLength(WORLD_MAX_ASSETS);
    expect(held(cache).slice(0, 3)).toEqual([0, 1, 3]);
  });

  it('refuses when all are in use, unless a receiver is allowed more', async () => {
    const cache = make();
    for (let n = 0; n < WORLD_MAX_ASSETS; n++) await put(cache, n);
    const all = new Set(Array.from(cache.metas(), (m) => m.hash));
    const refused = await put(cache, 100, all).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(WorldError);
    expect((refused as WorldError).code).toBe('limit');
    expect(held(cache)).toHaveLength(WORLD_MAX_ASSETS);
    await put(cache, 100, all, 10, 2);
    expect(held(cache)).toHaveLength(WORLD_MAX_ASSETS + 1);
  });

  it('counts bytes too', async () => {
    const cache = make();
    const fits = WORLD_MAX_ASSETS_BYTES / WORLD_MAX_ASSET_BYTES;
    for (let n = 0; n <= fits; n++) {
      time += 1000;
      await put(cache, n, NONE, WORLD_MAX_ASSET_BYTES);
    }
    expect(held(cache)).toHaveLength(fits);
    expect(held(cache)[0]).toBe(1);
  });

  it('does not let two uploads at once share the last place', async () => {
    const cache = make();
    const inUse = new Set<string>();
    for (let n = 0; n < WORLD_MAX_ASSETS - 1; n++) inUse.add((await put(cache, n)).hash);
    inUse.add(hashOf(100)).add(hashOf(101));
    const results = await Promise.allSettled([put(cache, 100, inUse), put(cache, 101, inUse)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
  });

  it('carries on in memory without storage, and hands that to the next build', async () => {
    const without = (): AssetCache => createAssetCache({ storage: () => Promise.reject(new Error('private window')) });
    const cache = without();
    await put(cache, 1);
    expect(cache.persistent).toBe(false);
    expect(await cache.read(hashOf(1))).toEqual(new Uint8Array(10).fill(1));
    const next = without();
    next.adopt(structuredClone(cache.unsaved()));
    expect(await next.read(hashOf(1))).toEqual(new Uint8Array(10).fill(1));
  });

  it('keeps what the disk has no room for in memory', async () => {
    const storage = { ...memoryStorage(), write: () => Promise.reject(new Error('quota')) };
    const cache = make(storage);
    await put(cache, 1);
    expect(await cache.read(hashOf(1))).toHaveLength(10);
    expect(cache.unsaved()).toHaveLength(1);
  });

  it('notices what another tab has removed, or left half written', async () => {
    const storage = memoryStorage();
    const cache = make(storage);
    await put(cache, 1);
    await storage.remove(hashOf(1));
    expect(await cache.read(hashOf(1))).toBeNull();
    expect(cache.get(hashOf(1))).toBeUndefined();
    await storage.write({ ...meta(2), used_at: 0 }, new Uint8Array(3));
    const later = make(storage);
    expect(await later.read(hashOf(2))).toBeNull();
  });
});
