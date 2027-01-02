/**
 * The universal interface to what the lobby keeps (docs/STORAGE.md §3). Features read and write through
 * collections, logs and blobs; none of them talks to the browser's storage itself.
 *
 * A collection is read into memory when it is opened, so reading is synchronous; writes go to disk behind it.
 */
import type { Backend, Write } from './db.ts';

export interface Kind<T> {
  name: string;
  /** Validates whatever comes from disk, a file or the friend; null drops it. */
  read?: (raw: unknown) => T | null;
  /** Secrets are kept apart, and are neither exported nor synced. */
  secret?: true;
}

export const defineKind = <T>(kind: Kind<T>): Kind<T> => kind;

export interface Collection<T> {
  get(id: string): T | undefined;
  /** In the order they were first put. */
  all(): Array<[id: string, value: T]>;
  put(id: string, value: T): void;
  patch(id: string, fields: Partial<T>): void;
  remove(id: string): void;
  removeWhere(filter: (value: T, id: string) => boolean): number;
  /** Changes made here, in another tab, or taken from the friend or a file. */
  subscribe(listener: (id: string) => void): () => void;
}

export interface Log<T> {
  append(value: T): Promise<void>;
  /** Newest first. `before` is the `seq` of the last entry of the page before. */
  page(wish?: { before?: number; limit?: number; filter?: (value: T) => boolean }): Promise<Array<{ seq: number; value: T }>>;
  clear(filter?: (value: T) => boolean): Promise<number>;
}

export interface Store {
  /** False: in memory only, gone with the page. */
  readonly persistent: boolean;
  /** Opens a kind; the same collection however often it is asked for. */
  collection<T>(kind: Kind<T>): Promise<Collection<T>>;
  /** One that `collection` has opened before, for code that cannot wait. */
  opened<T>(kind: Kind<T>): Collection<T>;
  log<T>(name: string, max: number): Log<T>;
  readonly backend: Backend;
  /** Resolves when the writes so far are on disk, or have failed. */
  stored(): Promise<void>;
  /** Takes a change made elsewhere into memory, without writing it again. */
  adopt(kind: string, id: string, row: Row | undefined): void;
  close(): void;
}

/** A record as it is on disk: `n` keeps the order in which they came. */
export interface Row {
  n: number;
  value: unknown;
}

export interface StoreOptions {
  /** Told of every write made here, for other tabs and a build that takes this one's place. */
  onWrite?: (kind: string, id: string, row: Row | undefined) => void;
  onError?: (error: unknown) => void;
}

interface Held {
  rows: Map<string, Row>;
  listeners: Set<(id: string) => void>;
  next: number;
  collection: Collection<unknown>;
}

export function createStore(backend: Backend, options: StoreOptions = {}): Store {
  const held = new Map<string, Held>();
  const opening = new Map<string, Promise<Held>>();
  const report = options.onError ?? ((error: unknown) => console.warn('[vr-lobby] something could not be saved in this browser:', error));
  let writing: Promise<unknown> = Promise.resolve();
  /** What is written in one go leaves in one transaction: a room of thousands is thousands of records. */
  let batch: Write[] = [];
  const queue = (operation: Write): void => {
    batch.push(operation);
    if (batch.length > 1) return;
    track(
      Promise.resolve().then(() => {
        const now = batch;
        batch = [];
        return backend.write(now);
      }),
    );
  };
  const track = (promise: Promise<unknown>): void => {
    const caught = promise.catch(report);
    writing = Promise.all([writing, caught]);
  };

  const emit = (of: Held, id: string): void => {
    for (const listener of of.listeners) listener(id);
  };

  const make = <T>(kind: Kind<T>, rows: Map<string, Row>): Held => {
    const store = kind.secret ? 'secrets' : 'records';
    const of: Held = { rows, listeners: new Set(), next: Math.max(0, ...[...rows.values()].map((r) => r.n + 1)), collection: undefined! };
    const write = (id: string, row: Row | undefined): void => {
      if (row) rows.set(id, row);
      else rows.delete(id);
      queue({ store, key: [kind.name, id], value: row });
      options.onWrite?.(kind.name, id, row);
      emit(of, id);
    };
    const read = (row: Row): T | null => (kind.read ? kind.read(row.value) : (row.value as T));
    const collection: Collection<T> = {
      get(id) {
        const row = rows.get(id);
        return row ? (read(row) ?? undefined) : undefined;
      },
      all() {
        const found: Array<[string, T]> = [];
        for (const [id, row] of [...rows].sort(([, a], [, b]) => a.n - b.n)) {
          const value = read(row);
          if (value !== null) found.push([id, value]);
        }
        return found;
      },
      put(id, value) {
        write(id, { n: rows.get(id)?.n ?? of.next++, value: structuredClone(value) });
      },
      patch(id, fields) {
        const before = collection.get(id);
        if (before !== undefined) collection.put(id, { ...before, ...fields });
      },
      remove(id) {
        if (rows.has(id)) write(id, undefined);
      },
      removeWhere(filter) {
        const gone = collection.all().filter(([id, value]) => filter(value, id));
        for (const [id] of gone) collection.remove(id);
        return gone.length;
      },
      subscribe(listener) {
        of.listeners.add(listener);
        return () => void of.listeners.delete(listener);
      },
    };
    of.collection = collection as Collection<unknown>;
    return of;
  };

  const open = <T>(kind: Kind<T>): Promise<Held> => {
    let pending = opening.get(kind.name);
    if (!pending) {
      pending = backend.ofKind(kind.secret ? 'secrets' : 'records', kind.name).then((entries) => {
        const of = make(kind, new Map(entries as Array<[string, Row]>));
        held.set(kind.name, of);
        return of;
      });
      opening.set(kind.name, pending);
    }
    return pending;
  };

  return {
    persistent: backend.persistent,
    backend,
    collection: async <T>(kind: Kind<T>) => (await open(kind)).collection as Collection<T>,
    opened<T>(kind: Kind<T>) {
      const of = held.get(kind.name);
      if (!of) throw new Error(`The store's "${kind.name}" has not been opened.`);
      return of.collection as Collection<T>;
    },
    log<T>(name: string, max: number): Log<T> {
      return {
        async append(value) {
          await backend.append(name, value, max);
        },
        async page({ before = Infinity, limit = 100, filter } = {}) {
          const rows = await backend.rows(name);
          const found: Array<{ seq: number; value: T }> = [];
          for (let i = rows.length - 1; i >= 0 && found.length < limit; i--) {
            const { seq, value } = rows[i]!;
            if (seq < before && (!filter || filter(value as T))) found.push({ seq, value: value as T });
          }
          return found;
        },
        async clear(filter) {
          const gone = (await backend.rows(name)).filter((row) => !filter || filter(row.value as T));
          await backend.unlog(gone.map((row) => row.seq));
          return gone.length;
        },
      };
    },
    async stored() {
      await writing;
    },
    adopt(kind, id, row) {
      const of = held.get(kind);
      if (!of) return;
      if (row) of.rows.set(id, row);
      else of.rows.delete(id);
      if (row) of.next = Math.max(of.next, row.n + 1);
      emit(of, id);
    },
    close: () => backend.close(),
  };
}
