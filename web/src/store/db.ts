/**
 * The one database of the lobby (docs/STORAGE.md), as a few object stores of keys and values: IndexedDB, or
 * memory where there is none. Nothing outside src/store/ speaks IndexedDB for what the lobby keeps.
 */

export const DB_NAME = 'vr-lobby';
const DB_VERSION = 1;

/**
 * `records`: `[kind, id]`. `secrets`: `[kind, id]`, which sync and export are given no access to. `log`:
 * numbered by the database, found by `kind`. `blobs`, `meta`: a string.
 */
export const STORE_NAMES = ['records', 'secrets', 'log', 'blobs', 'meta'] as const;
export type StoreName = (typeof STORE_NAMES)[number];
export type Key = string | [kind: string, id: string];

export interface Write {
  store: Exclude<StoreName, 'log'>;
  key: Key;
  /** Absent: the entry is deleted. */
  value?: unknown;
}

export interface LogRow {
  seq: number;
  kind: string;
  value: unknown;
}

export interface Backend {
  readonly persistent: boolean;
  get(store: Exclude<StoreName, 'log'>, key: Key): Promise<unknown>;
  /** Every `[id, value]` of a kind in `records` or `secrets`, in the order of the ids. */
  ofKind(store: 'records' | 'secrets', kind: string): Promise<Array<[id: string, value: unknown]>>;
  /** Every entry, for an export. There is none for the secrets or the meta data. */
  every(store: 'records' | 'blobs'): Promise<Array<[key: Key, value: unknown]>>;
  everyRow(): Promise<LogRow[]>;
  /** All of them in one transaction. Settles once they are on disk. */
  write(writes: readonly Write[]): Promise<void>;
  /** Appends, then drops the oldest of the kind beyond `max`. */
  append(kind: string, value: unknown, max: number): Promise<number>;
  /** Of one kind, oldest first. */
  rows(kind: string): Promise<LogRow[]>;
  unlog(seqs: readonly number[]): Promise<void>;
  close(): void;
}

const flat = (key: Key): string => (typeof key === 'string' ? key : `${key[0]}\u0000${key[1]}`);

export function memoryBackend(): Backend {
  const stores = new Map<StoreName, Map<string, { key: Key; value: unknown }>>(STORE_NAMES.map((name) => [name, new Map()]));
  const log: LogRow[] = [];
  let seq = 0;
  // Copies both ways, as IndexedDB does.
  const copy = <T>(value: T): T => structuredClone(value);
  const backend: Backend = {
    persistent: false,
    async get(store, key) {
      return copy(stores.get(store)!.get(flat(key))?.value);
    },
    async ofKind(store, kind) {
      const found = [...stores.get(store)!.values()].filter((e) => Array.isArray(e.key) && e.key[0] === kind);
      // By code units, which is IndexedDB's order of string keys.
      return found
        .map((e): [string, unknown] => [(e.key as [string, string])[1], copy(e.value)])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    },
    async every(store) {
      return [...stores.get(store)!.values()].map((e): [Key, unknown] => [e.key, copy(e.value)]);
    },
    async everyRow() {
      return copy(log);
    },
    async write(writes) {
      for (const { store, key, value } of writes) {
        if (value === undefined) stores.get(store)!.delete(flat(key));
        else stores.get(store)!.set(flat(key), { key, value: copy(value) });
      }
    },
    async append(kind, value, max) {
      log.push({ seq: ++seq, kind, value: copy(value) });
      const ofKind = log.filter((row) => row.kind === kind);
      await backend.unlog(ofKind.slice(0, Math.max(0, ofKind.length - max)).map((row) => row.seq));
      return seq;
    },
    async rows(kind) {
      return copy(log.filter((row) => row.kind === kind));
    },
    async unlog(seqs) {
      const gone = new Set(seqs);
      for (let i = log.length - 1; i >= 0; i--) if (gone.has(log[i]!.seq)) log.splice(i, 1);
    },
    close() {},
  };
  return backend;
}

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB failed'));
  });
}

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    const failed = (): void => reject(transaction.error ?? new Error('IndexedDB failed'));
    transaction.onerror = failed;
    transaction.onabort = failed;
  });
}

export async function indexedDbBackend(factory: IDBFactory = indexedDB, name: string = DB_NAME): Promise<Backend> {
  const open = factory.open(name, DB_VERSION);
  open.onupgradeneeded = () => {
    const db = open.result;
    for (const store of STORE_NAMES) {
      if (db.objectStoreNames.contains(store)) continue;
      if (store === 'log') db.createObjectStore(store, { keyPath: 'seq', autoIncrement: true }).createIndex('kind', 'kind');
      else db.createObjectStore(store);
    }
  };
  const db = await settled(open);
  // A newer page in another tab waits for this to upgrade.
  db.onversionchange = () => db.close();

  /** `[kind]` sorts before every `[kind, id]`, and `[kind, []]` after them. */
  const range = (kind: string): IDBKeyRange => IDBKeyRange.bound([kind], [kind, []]);

  const backend: Backend = {
    persistent: true,
    get: (store, key) => settled(db.transaction(store).objectStore(store).get(key)),
    async ofKind(store, kind) {
      const objects = db.transaction(store).objectStore(store);
      const [keys, values] = await Promise.all([settled(objects.getAllKeys(range(kind))), settled(objects.getAll(range(kind)))]);
      return keys.map((key, i): [string, unknown] => [(key as [string, string])[1], values[i]]);
    },
    async every(store) {
      const objects = db.transaction(store).objectStore(store);
      const [keys, values] = await Promise.all([settled(objects.getAllKeys()), settled(objects.getAll())]);
      return keys.map((key, i): [Key, unknown] => [key as Key, values[i]]);
    },
    everyRow: () => settled(db.transaction('log').objectStore('log').getAll()) as Promise<LogRow[]>,
    async write(writes) {
      if (writes.length === 0) return;
      const transaction = db.transaction([...new Set(writes.map((w) => w.store))], 'readwrite');
      const finished = done(transaction);
      for (const { store, key, value } of writes) {
        if (value === undefined) transaction.objectStore(store).delete(key);
        else transaction.objectStore(store).put(value, key);
      }
      // Without waiting for the page to be idle: it may be about to close.
      transaction.commit?.();
      await finished;
    },
    async append(kind, value, max) {
      const transaction = db.transaction('log', 'readwrite');
      const finished = done(transaction);
      const objects = transaction.objectStore('log');
      const added = objects.add({ kind, value });
      const keys = objects.index('kind').getAllKeys(IDBKeyRange.only(kind));
      keys.onsuccess = () => {
        for (const old of keys.result.slice(0, Math.max(0, keys.result.length - max))) objects.delete(old);
      };
      await finished;
      return added.result as number;
    },
    rows: (kind) => settled(db.transaction('log').objectStore('log').index('kind').getAll(IDBKeyRange.only(kind))) as Promise<LogRow[]>,
    async unlog(seqs) {
      if (seqs.length === 0) return;
      const transaction = db.transaction('log', 'readwrite');
      const finished = done(transaction);
      for (const seq of seqs) transaction.objectStore('log').delete(seq);
      await finished;
    },
    close: () => db.close(),
  };
  return backend;
}
