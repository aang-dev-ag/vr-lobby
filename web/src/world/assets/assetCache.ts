/**
 * The assets this browser holds, by hash. Kept in IndexedDB, so that they survive a reload and a live
 * update, or in memory where there is none (private windows, tests). The least recently used go
 * first; one that an entity refers to stays.
 */
import {
  WORLD_ASSET_PATTERN,
  WORLD_ASSET_TYPES,
  WORLD_MAX_ASSETS,
  WORLD_MAX_ASSETS_BYTES,
  WORLD_MAX_ASSET_BYTES,
  WorldError,
  type WorldAssetMime,
} from '../types.ts';
import type { AssetDetails } from './inspect.ts';
import type { Backend } from '../../store/db.ts';
import { copyOnce, diskStore, record, valuesOfKind } from '../../store/records.ts';

export interface AssetMeta {
  hash: string;
  size: number;
  mime: WorldAssetMime;
  details: AssetDetails;
  /** `Date.now()` of the last use. */
  used_at: number;
}

/** Where the bytes are. Any call may reject. */
export interface AssetStorage {
  list(): Promise<AssetMeta[]>;
  read(hash: string): Promise<Uint8Array | null>;
  write(meta: AssetMeta, bytes: Uint8Array): Promise<void>;
  /** Only the meta data changed. */
  touch(meta: AssetMeta): Promise<void>;
  remove(hash: string): Promise<void>;
  close(): void;
}

export function memoryStorage(): AssetStorage {
  const held = new Map<string, { meta: AssetMeta; bytes: Uint8Array }>();
  return {
    list: async () => Array.from(held.values(), ({ meta }) => meta),
    read: async (hash) => held.get(hash)?.bytes ?? null,
    write: async (meta, bytes) => void held.set(meta.hash, { meta, bytes }),
    touch: async () => {},
    remove: async (hash) => void held.delete(hash),
    close: () => {},
  };
}

const DB_NAME = 'vr-lobby.assets';

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** In the lobby's one database: what is known of an asset apart from its bytes, so that listing reads none. */
async function keptAssets(backend: Backend, name: string): Promise<AssetStorage> {
  const blob = (hash: string, value?: ArrayBuffer) => ({ store: 'blobs' as const, key: hash, value });
  await copyOnce(backend, name, async (old) => [
    ...(await old('meta')).map(([hash, meta]) => record('asset', hash, meta)),
    ...(await old('bytes')).map(([hash, bytes]) => blob(hash, bytes as ArrayBuffer)),
  ]);
  return {
    list: () => valuesOfKind<AssetMeta>(backend, 'asset'),
    async read(hash) {
      const found = await backend.get('blobs', hash);
      return found instanceof ArrayBuffer ? new Uint8Array(found) : null;
    },
    write: (meta, bytes) => backend.write([record('asset', meta.hash, meta), blob(meta.hash, bytes.slice().buffer)]),
    touch: (meta) => backend.write([record('asset', meta.hash, meta)]),
    remove: (hash) => backend.write([record('asset', hash), blob(hash)]),
    // The database is the page's.
    close: () => {},
  };
}

/** Rejects when the browser has no IndexedDB for this page. */
export async function indexedDbStorage(name = DB_NAME): Promise<AssetStorage> {
  const kept = diskStore();
  if (kept) return keptAssets(kept.backend, name);
  const open = indexedDB.open(name, 1);
  open.onupgradeneeded = () => {
    // Apart, so that listing them does not read every byte.
    open.result.createObjectStore('meta', { keyPath: 'hash' });
    open.result.createObjectStore('bytes');
  };
  const db = await settled(open);
  // Another tab with a newer build wants to change the format.
  db.onversionchange = () => db.close();

  /** Resolves once it is on disk. `run` must make its requests at once. */
  const change = (run: (meta: IDBObjectStore, bytes: IDBObjectStore) => void): Promise<void> =>
    new Promise((resolve, reject) => {
      const tx = db.transaction(['meta', 'bytes'], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      run(tx.objectStore('meta'), tx.objectStore('bytes'));
    });

  return {
    list: () => settled(db.transaction('meta').objectStore('meta').getAll() as IDBRequest<AssetMeta[]>),
    async read(hash) {
      const found: unknown = await settled(db.transaction('bytes').objectStore('bytes').get(hash));
      return found instanceof ArrayBuffer ? new Uint8Array(found) : null;
    },
    write: (meta, bytes) =>
      change((metas, data) => {
        metas.put(meta);
        data.put(bytes.slice().buffer, meta.hash);
      }),
    touch: (meta) => change((metas) => void metas.put(meta)),
    remove: (hash) =>
      change((metas, data) => {
        metas.delete(hash);
        data.delete(hash);
      }),
    close: () => db.close(),
  };
}

function isMeta(v: AssetMeta): boolean {
  return (
    WORLD_ASSET_PATTERN.test(v?.hash) &&
    Object.hasOwn(WORLD_ASSET_TYPES, v.mime) &&
    v.size > 0 &&
    v.size <= WORLD_MAX_ASSET_BYTES &&
    typeof v.used_at === 'number' &&
    typeof v.details === 'object' && v.details !== null
  );
}

export interface AssetCacheOptions {
  /** Opened once. A rejection, or a write that fails later, falls back to memory. */
  storage: () => Promise<AssetStorage>;
  /** `Date.now` unless a test says otherwise. */
  now?: () => number;
  /** Assets that stay though nothing in the room of the moment uses them: the saved room's. */
  pinned?: () => ReadonlySet<string>;
}

export interface AssetCache {
  /** Opens the storage on first use. Settles once what an earlier visit left behind is known. Never rejects. */
  readonly ready: Promise<void>;
  readonly persistent: boolean;
  /** `ready` has settled. */
  readonly loaded: boolean;
  /** Everything held, complete only after `ready`. */
  metas(): IterableIterator<AssetMeta>;
  get(hash: string): AssetMeta | undefined;
  /** Null when it is not here, or not any more (another tab may have made room). */
  read(hash: string): Promise<Uint8Array | null>;
  /**
   * Keeps an asset whose bytes have been checked, making room among those `inUse` does not name.
   * Throws `WorldError('limit')` when that is not enough. `allowance` multiplies the limits.
   */
  add(meta: Omit<AssetMeta, 'used_at'>, bytes: Uint8Array, inUse: ReadonlySet<string>, allowance?: number): Promise<AssetMeta>;
  touch(hash: string): void;
  /** Hashes of what this player's agent uploaded since the page was opened. */
  readonly uploaded: Set<string>;
  /** What only this page holds, for the next build of it. Empty while IndexedDB works. */
  unsaved(): Array<{ meta: AssetMeta; bytes: Uint8Array }>;
  adopt(items: ReadonlyArray<{ meta: AssetMeta; bytes: Uint8Array }>): void;
  close(): void;
}

/** Writing the time of every use would be a disk write per use. */
const TOUCH_EVERY_MS = 60_000;

export function createAssetCache({ storage, now = Date.now, pinned = () => new Set<string>() }: AssetCacheOptions): AssetCache {
  const index = new Map<string, AssetMeta>();
  /** Bytes that could not be written to the storage. */
  const memory = new Map<string, Uint8Array>();
  const uploaded = new Set<string>();
  let disk: AssetStorage | null = null;
  let closed = false;
  let loaded = false;
  /** One change at a time, so that two uploads cannot both take the last free place. */
  let queue: Promise<unknown> = Promise.resolve();

  /** Not at once: most visits never see an asset, and opening a database is not free. */
  let opening: Promise<void> | null = null;
  const open = (): Promise<void> => (opening ??= (async () => {
    try {
      disk = await storage();
      if (closed) return disk.close();
      for (const meta of await disk.list()) if (isMeta(meta) && !index.has(meta.hash)) index.set(meta.hash, meta);
    } catch (err) {
      disk = null;
      console.warn('[world] Assets are kept in memory only, until the page closes:', err);
    } finally {
      loaded = true;
    }
  })());

  const drop = async (hash: string): Promise<void> => {
    index.delete(hash);
    memory.delete(hash);
    uploaded.delete(hash);
    await disk?.remove(hash).catch(() => {});
  };

  const makeRoom = async (size: number, inUse: ReadonlySet<string>, allowance: number): Promise<void> => {
    let count = index.size + 1;
    let total = size;
    for (const meta of index.values()) total += meta.size;
    const fits = (): boolean => count <= WORLD_MAX_ASSETS * allowance && total <= WORLD_MAX_ASSETS_BYTES * allowance;
    const kept = pinned();
    const spare = [...index.values()].filter((meta) => !inUse.has(meta.hash) && !kept.has(meta.hash)).sort((a, b) => a.used_at - b.used_at);
    const leaving: AssetMeta[] = [];
    while (!fits() && spare.length) {
      const meta = spare.shift()!;
      leaving.push(meta);
      count--;
      total -= meta.size;
    }
    if (!fits()) {
      throw new WorldError(
        'limit',
        `the room's assets are at their limit (${WORLD_MAX_ASSETS} assets, ${WORLD_MAX_ASSETS_BYTES / 1024 / 1024} MiB together) ` +
          'and all are in use; remove entities that use some, or upload a smaller file',
      );
    }
    for (const { hash } of leaving) await drop(hash);
  };

  const add: AssetCache['add'] = async (given, bytes, inUse, allowance = 1) => {
    await open();
    const known = index.get(given.hash);
    if (known) {
      cache.touch(given.hash);
      return known;
    }
    await makeRoom(given.size, inUse, allowance);
    const meta: AssetMeta = { ...given, used_at: now() };
    index.set(meta.hash, meta);
    // Until it is on disk it is read from here.
    memory.set(meta.hash, bytes);
    try {
      if (disk) {
        await disk.write(meta, bytes);
        memory.delete(meta.hash);
      }
    } catch (err) {
      console.warn('[world] An asset could not be saved and is kept in memory:', err);
    }
    return meta;
  };

  const cache: AssetCache = {
    get ready() {
      return open();
    },
    uploaded,
    get persistent() {
      return disk !== null;
    },
    get loaded() {
      return loaded;
    },
    metas: () => index.values(),
    get: (hash) => index.get(hash),

    async read(hash) {
      await open();
      const meta = index.get(hash);
      if (!meta) return null;
      const bytes = memory.get(hash) ?? (await disk?.read(hash).catch(() => null)) ?? null;
      if (bytes?.length === meta.size) {
        cache.touch(hash);
        return bytes;
      }
      if (index.get(hash) === meta && !memory.has(hash)) await drop(hash);
      return null;
    },

    add(meta, bytes, inUse, allowance) {
      const adding = queue.then(() => add(meta, bytes, inUse, allowance));
      queue = adding.catch(() => {});
      return adding;
    },

    touch(hash) {
      const meta = index.get(hash);
      const time = now();
      if (!meta || time - meta.used_at < TOUCH_EVERY_MS) return;
      meta.used_at = time;
      if (!memory.has(hash)) void disk?.touch(meta).catch(() => {});
    },

    unsaved: () => Array.from(memory, ([hash, bytes]) => ({ meta: index.get(hash)!, bytes })),
    adopt(items) {
      for (const { meta, bytes } of items) {
        if (index.has(meta.hash) || !isMeta(meta) || bytes.length !== meta.size) continue;
        index.set(meta.hash, meta);
        memory.set(meta.hash, bytes);
      }
    },
    close() {
      closed = true;
      disk?.close();
    },
  };
  return cache;
}
