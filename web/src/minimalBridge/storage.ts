/**
 * What the browser keeps for the Minimal Bridge: IndexedDB, because pictures are `Blob`s and
 * `localStorage` has about 5 MiB for the whole origin. Where there is no IndexedDB (tests), the same
 * interface over memory, which lasts as long as the page.
 */
import { MINIMAL_DB_NAME } from './contracts.ts';
import type { Backend } from '../store/db.ts';
import { copyOnce, diskStore, record, valuesOfKind } from '../store/records.ts';
import type { MinimalBridgePrefs, MinimalStorage, MinimalStores } from './contracts.ts';

/** 2: `memories`. 3: `wakes`. 4: `games`. 5: `talks`. */
const DB_VERSION = 5;

/** A record so that a store added to `MinimalStores` cannot be left out here. */
const STORES: Record<keyof MinimalStores, true> = {
  chat: true,
  panels: true,
  behaviors: true,
  games: true,
  memories: true,
  wakes: true,
  talks: true,
  pictures: true,
  approvals: true,
  sessions: true,
  prefs: true,
};
const STORE_NAMES = Object.keys(STORES) as Array<keyof MinimalStores>;

const closedError = (): Error => new Error('The minimal bridge storage is closed.');

export function createMemoryMinimalStorage(): MinimalStorage {
  const stores = new Map<keyof MinimalStores, Map<string, unknown>>(STORE_NAMES.map((name) => [name, new Map()]));
  let closed = false;

  const storeOf = (name: keyof MinimalStores): Map<string, unknown> => {
    if (closed) throw closedError();
    return stores.get(name)!;
  };
  // Copies both ways, as IndexedDB does: changing what was put or got changes nothing kept.
  const copy = <T>(value: unknown): T => structuredClone(value) as T;

  return {
    get: async <K extends keyof MinimalStores>(store: K, key: string) => copy<MinimalStores[K] | undefined>(storeOf(store).get(key)),
    async put(store, key, value) {
      storeOf(store).set(key, copy(value));
    },
    async delete(store, key) {
      storeOf(store).delete(key);
    },
    async list<K extends keyof MinimalStores>(store: K) {
      // By code units, which is IndexedDB's order of string keys.
      const entries = [...storeOf(store)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return entries.map(([, value]) => copy<MinimalStores[K]>(value));
    },
    close() {
      closed = true;
    },
  };
}

function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const store of STORE_NAMES) if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error(`Could not open ${name}.`));
  });
}

const kindOf = (store: keyof MinimalStores): string => `mb.${store}`;

/** The same stores as kinds of the lobby's one database, filled once from `dbName`. */
async function storageOver(backend: Backend, dbName: string): Promise<MinimalStorage> {
  await copyOnce(backend, dbName, async (old) =>
    (await Promise.all(STORE_NAMES.map(async (name) => (await old(name)).map(([key, value]) => record(kindOf(name), key, value))))).flat(),
  );
  let closed = false;
  const open = (): void => {
    if (closed) throw closedError();
  };
  return {
    async get<K extends keyof MinimalStores>(store: K, key: string) {
      open();
      return (await backend.get('records', [kindOf(store), key])) as MinimalStores[K] | undefined;
    },
    async put(store, key, value) {
      open();
      await backend.write([record(kindOf(store), key, value)]);
    },
    async delete(store, key) {
      open();
      await backend.write([record(kindOf(store), key)]);
    },
    async list<K extends keyof MinimalStores>(store: K) {
      open();
      return valuesOfKind<MinimalStores[K]>(backend, kindOf(store));
    },
    close() {
      closed = true;
    },
  };
}

export async function openMinimalStorage(dbName: string = MINIMAL_DB_NAME): Promise<MinimalStorage> {
  const kept = diskStore();
  if (kept) return storageOver(kept.backend, dbName);
  if (typeof indexedDB === 'undefined') return createMemoryMinimalStorage();
  const db = await openDatabase(indexedDB, dbName);
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    db.close();
  };
  // A newer page in another tab waits for this to upgrade.
  db.onversionchange = close;
  db.onclose = () => {
    closed = true;
  };

  /** One transaction, settled when it is committed and not merely asked for. */
  const run = <T>(store: keyof MinimalStores, mode: IDBTransactionMode, ask: (objects: IDBObjectStore) => IDBRequest): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (closed) {
        reject(closedError());
        return;
      }
      const transaction = db.transaction(store, mode);
      const request = ask(transaction.objectStore(store));
      const failed = (): void => reject(transaction.error ?? request.error ?? new Error(`The ${store} transaction failed.`));
      transaction.oncomplete = () => resolve(request.result as T);
      transaction.onerror = failed;
      transaction.onabort = failed;
    });

  return {
    get: <K extends keyof MinimalStores>(store: K, key: string) =>
      run<MinimalStores[K] | undefined>(store, 'readonly', (objects) => objects.get(key)),
    async put(store, key, value) {
      await run(store, 'readwrite', (objects) => objects.put(value, key));
    },
    async delete(store, key) {
      await run(store, 'readwrite', (objects) => objects.delete(key));
    },
    list: <K extends keyof MinimalStores>(store: K) => run<Array<MinimalStores[K]>>(store, 'readonly', (objects) => objects.getAll()),
    close,
  };
}

/** The one record of the `prefs` store. */
const PREFS_RECORD = 'prefs';

export const defaultPrefs = (): MinimalBridgePrefs => ({ version: 1, video: {}, auto_approve: false, lend: false, remotes: [] });

/** The last change of each storage, so that two writers do not undo each other. */
const prefsChains = new WeakMap<object, Promise<unknown>>();

/** Changes the preferences as they are stored now: several parts of the page write fields of their own. */
export function updatePrefs(
  storage: Pick<MinimalStorage, 'get' | 'put'>,
  change: (prefs: MinimalBridgePrefs) => MinimalBridgePrefs,
): Promise<MinimalBridgePrefs> {
  const run = async (): Promise<MinimalBridgePrefs> => {
    const next = change((await storage.get('prefs', PREFS_RECORD)) ?? defaultPrefs());
    await storage.put('prefs', PREFS_RECORD, next);
    return next;
  };
  const result = (prefsChains.get(storage) ?? Promise.resolve()).then(run);
  prefsChains.set(
    storage,
    result.catch(() => undefined),
  );
  return result;
}
