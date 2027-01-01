/**
 * The assets of one world: which its entities refer to, which are here, and getting the rest from
 * the friend. The view and the sounds read assets from here; the agent link uploads and lists them.
 */
import {
  WORLD_ASSET_PATTERN,
  WORLD_ASSET_TYPES,
  WORLD_MAX_ASSETS,
  WORLD_MAX_ASSETS_BYTES,
  WORLD_MAX_ASSET_BYTES,
  WorldError,
  type EntityPatch,
  type WorldAssetKind,
  type WorldAssetMessage,
  type WorldAssetMime,
  type WorldEntity,
  type WorldStore,
} from '../types.ts';
import { receiveWorldMessage } from '../messages.ts';
import type { AssetCache, AssetMeta } from './assetCache.ts';
import { createAssetTransfer, type AssetTransfer } from './assetTransfer.ts';
import { hashAsset } from './chunkCodec.ts';
import type { AssetDetails } from './inspect.ts';

/** `waiting`: for the friend to be there or to have time. `broken`: it is here and cannot be shown. */
export type AssetState = 'ready' | 'waiting' | 'loading' | 'missing' | 'failed' | 'broken';

export interface AssetInfo extends AssetDetails {
  hash: string;
  size: number;
  mime: WorldAssetMime;
  kind: WorldAssetKind;
}

/** One line of `asset_list`. What is not known until it has arrived is left out. */
export interface AssetListItem extends Partial<AssetInfo> {
  hash: string;
  state: AssetState;
  /** Entities that refer to it. */
  used_by: string[];
  /** Bytes that have arrived, while loading. */
  received?: number;
  problem?: string;
}

export interface AssetListing {
  assets: AssetListItem[];
  /** Of those that are here. */
  total_bytes: number;
  limits: { max_assets: number; max_total_bytes: number; max_asset_bytes: number };
}

export interface WorldAssetsOptions {
  store: WorldStore;
  cache: AssetCache;
  send: (message: WorldAssetMessage) => void;
  sendChunk: (bytes: Uint8Array) => boolean;
  bufferedAmount: () => number;
  /** The friend has a world, and both channels are open. */
  canAsk: () => boolean;
  now?: () => number;
}

export interface WorldAssets {
  /** Checks and keeps an asset. Rejects with a `WorldError` that says what to change. */
  put(bytes: Uint8Array, declaredMime?: string): Promise<AssetInfo>;
  /** What the room holds: what entities refer to, and what was uploaded here and not used yet. */
  list(): AssetListing;
  /** Count and size of the same, without the details. */
  summary(): { count: number; bytes: number; pending: number };
  /** Null until it is here. */
  meta(hash: string): AssetMeta | null;
  read(hash: string): Promise<Uint8Array | null>;
  /** Throws a `WorldError` when a spec or patch refers to an asset nobody here has, or of the wrong kind. */
  requireKnown(change: unknown): void;
  /** It passed the checks and still cannot be shown or played: says so in `list`. Null takes it back. */
  reportBroken(hash: string, problem: string | null): void;
  /** Called when an asset arrives or its state changes. */
  subscribe(listener: (hash: string) => void): () => void;

  /** True when the message was about assets and is dealt with; any other is for the store. */
  handleMessage(message: unknown): boolean;
  handleChunk(bytes: Uint8Array): void;
  channelOpened(): void;
  channelClosed(): void;
  channelDrained(): void;

  readonly transferred: { sent: number; received: number };
  /** For the next build of the page. */
  serving(): string[];
  resume(hashes: readonly string[]): void;
  dispose(): void;
}

/** The assets an entity (or a spec or patch, whatever is in it) refers to, with the kind each has to be. */
export function assetRefs(entity: Pick<Partial<WorldEntity>, 'model' | 'sound' | 'material'>): Array<[hash: string, kind: WorldAssetKind]> {
  const refs: Array<[string, WorldAssetKind]> = [];
  if (entity.model) refs.push([entity.model.asset, 'model']);
  if (entity.material?.texture) refs.push([entity.material.texture, 'image']);
  if (entity.sound) refs.push([entity.sound.asset, 'sound']);
  return refs;
}

/** Whether a patch may change what an entity refers to. */
export function touchesAssets({ model, sound, material }: EntityPatch): boolean {
  return model !== undefined || sound !== undefined || material !== undefined;
}

const POLL_MS = 1000;

/**
 * What decides whether bytes may be an asset, with what reads a model file: fetched when the first asset comes, as
 * the page's first download has no room for it (`web/perf-budgets.json`). A fetch that failed is tried again.
 */
function inspector(): Promise<typeof import('./inspect.ts')> {
  return import('./inspect.ts').catch((err: unknown) => {
    throw new WorldError('unavailable', `the page could not load what it reads assets with: ${err instanceof Error ? err.message : String(err)}`);
  });
}

export function createWorldAssets(opts: WorldAssetsOptions): WorldAssets {
  const { store, cache } = opts;
  /** By entity, as the store changes entities in place. */
  const refsOf = new Map<string, string[]>();
  /** How many entities refer to it. */
  const uses = new Map<string, number>();
  const broken = new Map<string, string>();
  const listeners = new Set<(hash: string) => void>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const notify = (hash: string): void => {
    if (!disposed) for (const listener of [...listeners]) listener(hash);
  };

  const inUse = (): ReadonlySet<string> => new Set(uses.keys());

  const transfer: AssetTransfer = createAssetTransfer({
    send: opts.send,
    sendChunk: opts.sendChunk,
    bufferedAmount: opts.bufferedAmount,
    canAsk: opts.canAsk,
    now: opts.now ?? (() => performance.now()),
    // Only what belongs to this room: the cache also holds what was in others.
    async load(hash) {
      if (!uses.has(hash) && !cache.uploaded.has(hash)) return null;
      await cache.ready;
      const meta = cache.get(hash);
      const bytes = meta ? await cache.read(hash) : null;
      return meta && bytes ? { mime: meta.mime, bytes } : null;
    },
    async accept(hash, mime, bytes) {
      if ((await hashAsset(bytes)) !== hash) return { problem: 'it was damaged on the way', retry: true };
      try {
        const found = (await inspector()).inspectAsset(bytes);
        if (found.mime !== mime) return { problem: `it is ${found.mime}, not ${mime} as announced`, retry: false };
        // Both players may add assets at the same moment, so a receiver has room for twice as many.
        await cache.add({ hash, size: bytes.length, mime, details: found.details }, bytes, inUse(), 2);
        return null;
      } catch (err) {
        // What reads it could not be fetched: the asset is not at fault, and is asked for again.
        if (err instanceof WorldError) return { problem: err.message, retry: err.code === 'unavailable' };
        throw err;
      }
    },
    changed: (hash) => {
      notify(hash);
      schedule();
    },
  });

  /** Runs only while there is something to wait for. */
  const schedule = (): void => {
    if (disposed || timer !== null || !transfer.active) return;
    timer = setInterval(() => {
      transfer.poll();
      if (transfer.active) return;
      clearInterval(timer!);
      timer = null;
    }, POLL_MS);
  };

  const fetchMissing = (hash: string): void => {
    void cache.ready.then(() => {
      if (disposed || !uses.has(hash)) return;
      if (cache.get(hash)) notify(hash);
      else {
        transfer.want(hash);
        schedule();
      }
    });
  };

  const setRefs = (id: string, hashes: string[]): void => {
    const before = refsOf.get(id) ?? [];
    if (hashes.length) refsOf.set(id, hashes);
    else refsOf.delete(id);
    // Added first, so that one it keeps never counts as unused.
    for (const hash of hashes) {
      const count = uses.get(hash) ?? 0;
      uses.set(hash, count + 1);
      if (count > 0) continue;
      cache.touch(hash);
      fetchMissing(hash);
    }
    for (const hash of before) {
      const count = uses.get(hash)! - 1;
      if (count > 0) uses.set(hash, count);
      else {
        uses.delete(hash);
        transfer.forget(hash);
      }
    }
  };

  const track = (entity: WorldEntity): void => setRefs(entity.id, assetRefs(entity).map(([hash]) => hash));

  const unsubscribe = store.subscribe((change) => {
    switch (change.kind) {
      case 'spawn':
        track(change.entity);
        break;
      case 'update':
        if (touchesAssets(change.patch)) track(change.entity);
        break;
      case 'remove':
        setRefs(change.entity.id, []);
        break;
      case 'reset':
        for (const id of [...refsOf.keys()]) setRefs(id, []);
        break;
    }
  });
  for (const entity of store.entities()) track(entity);

  /** Hashes `list` shows. */
  const roomHashes = (): Set<string> => {
    const hashes = new Set(uses.keys());
    for (const hash of cache.uploaded) if (cache.get(hash)) hashes.add(hash);
    return hashes;
  };

  const describe = (meta: AssetMeta): AssetInfo => ({
    hash: meta.hash,
    size: meta.size,
    mime: meta.mime,
    kind: WORLD_ASSET_TYPES[meta.mime],
    ...meta.details,
  });

  return {
    async put(bytes, declaredMime) {
      const found = (await inspector()).inspectAsset(bytes);
      if (declaredMime !== undefined && declaredMime !== found.mime) {
        throw new WorldError('invalid', `the asset is ${found.mime}, not ${declaredMime}; upload it under its real type`);
      }
      const hash = await hashAsset(bytes);
      const meta = await cache.add({ hash, size: bytes.length, mime: found.mime, details: found.details }, bytes, inUse());
      cache.uploaded.add(hash);
      transfer.arrived(hash);
      notify(hash);
      return describe(meta);
    },

    list() {
      const usedBy = new Map<string, string[]>();
      for (const [id, hashes] of refsOf) {
        for (const hash of new Set(hashes)) {
          const ids = usedBy.get(hash);
          if (ids) ids.push(id);
          else usedBy.set(hash, [id]);
        }
      }
      const assets = Array.from(roomHashes(), (hash): AssetListItem => {
        const meta = cache.get(hash);
        const used_by = usedBy.get(hash) ?? [];
        const problem = broken.get(hash);
        if (meta) return { ...describe(meta), state: problem ? 'broken' : 'ready', used_by, ...(problem ? { problem } : {}) };
        const want = transfer.stateOf(hash);
        const item: AssetListItem = { hash, state: want?.state ?? 'waiting', used_by };
        if (want?.size) item.size = want.size;
        if (want?.state === 'loading') item.received = want.received;
        if (want?.problem) item.problem = want.problem;
        return item;
      });
      return {
        assets,
        total_bytes: this.summary().bytes,
        limits: { max_assets: WORLD_MAX_ASSETS, max_total_bytes: WORLD_MAX_ASSETS_BYTES, max_asset_bytes: WORLD_MAX_ASSET_BYTES },
      };
    },

    summary() {
      let count = 0;
      let bytes = 0;
      let pending = 0;
      for (const hash of roomHashes()) {
        count++;
        const meta = cache.get(hash);
        if (meta) bytes += meta.size;
        else pending++;
      }
      return { count, bytes, pending };
    },

    meta: (hash) => cache.get(hash) ?? null,

    async read(hash) {
      const bytes = await cache.read(hash);
      // Listed but gone: another tab made room in the cache they share.
      if (!bytes && uses.has(hash)) fetchMissing(hash);
      return bytes;
    },

    requireKnown(change) {
      if (typeof change !== 'object' || change === null) return;
      for (const [hash, kind] of assetRefs(change)) {
        // Anything malformed is for the store's validator to explain.
        if (typeof hash !== 'string' || !WORLD_ASSET_PATTERN.test(hash)) continue;
        const meta = cache.get(hash);
        if (!meta) {
          // The friend's, on its way; or nobody can say yet.
          if (!cache.loaded) void cache.ready;
          if (uses.has(hash) || !cache.loaded) continue;
          throw new WorldError('not_found', `there is no asset ${hash} here; upload it first (world_upload_asset) and use the hash that returns`);
        }
        const actual = WORLD_ASSET_TYPES[meta.mime];
        if (actual !== kind) {
          const field = kind === 'model' ? 'model.asset' : kind === 'sound' ? 'sound.asset' : 'material.texture';
          throw new WorldError('invalid', `${field}: asset ${hash} is ${meta.mime}, but this needs a ${kind === 'image' ? 'picture' : kind}`);
        }
      }
    },

    reportBroken(hash, problem) {
      if (problem === null) broken.delete(hash);
      if (problem === null || broken.has(hash)) return;
      broken.set(hash, problem);
      console.warn(`[world] Asset ${hash.slice(0, 12)}… cannot be used: ${problem}`);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    handleMessage(message) {
      const type = (message as { type?: unknown } | null)?.type;
      if (typeof type !== 'string' || !type.startsWith('world_asset_')) {
        // The hello is what `canAsk` waits for, and nothing else announces it.
        if (type === 'world_hello') queueMicrotask(() => transfer.poll());
        return false;
      }
      receiveWorldMessage<WorldAssetMessage>(message, (m) => {
        transfer.handleMessage(m);
        schedule();
      });
      return true;
    },
    handleChunk: (bytes) => transfer.handleChunk(bytes),
    channelOpened() {
      transfer.opened();
      schedule();
    },
    channelClosed: () => transfer.closed(),
    channelDrained: () => transfer.drained(),

    get transferred() {
      return { sent: transfer.bytesSent, received: transfer.bytesReceived };
    },
    serving: () => transfer.serving(),
    resume(hashes) {
      transfer.resume(hashes);
      schedule();
    },

    dispose() {
      disposed = true;
      unsubscribe();
      listeners.clear();
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
  };
}
