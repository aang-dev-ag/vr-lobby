import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMemoryMinimalStorage, openMinimalStorage } from './storage.ts';
import { MINIMAL_DB_NAME } from './contracts.ts';
import type { MinimalStorage, StoredPicture } from './contracts.ts';

/** As much of IndexedDB as the storage uses: everything settles on a later task, and values are cloned. */
class FakeDatabase {
  stores = new Map<string, Map<string, unknown>>();
  closed = false;
  modes: string[] = [];
  failNext = false;
  onversionchange: (() => void) | null = null;
  onclose: (() => void) | null = null;
  objectStoreNames = { contains: (name: string) => this.stores.has(name) };

  createObjectStore(name: string): void {
    this.stores.set(name, new Map());
  }

  close(): void {
    this.closed = true;
  }

  transaction(name: string, mode: string) {
    if (this.closed) throw new Error('InvalidStateError');
    this.modes.push(mode);
    const data = this.stores.get(name)!;
    const transaction = {
      error: null as Error | null,
      oncomplete: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onabort: null as (() => void) | null,
      objectStore: () => {
        const request = { result: undefined as unknown, error: null };
        const fail = this.failNext;
        this.failNext = false;
        const ask = (run: () => unknown) => {
          setTimeout(() => {
            if (fail) {
              transaction.error = new Error('QuotaExceededError');
              transaction.onabort?.();
              return;
            }
            request.result = run();
            transaction.oncomplete?.();
          }, 0);
          return request;
        };
        return {
          get: (key: string) => ask(() => structuredClone(data.get(key))),
          put: (value: unknown, key: string) => ask(() => void data.set(key, structuredClone(value))),
          delete: (key: string) => ask(() => void data.delete(key)),
          getAll: () => ask(() => [...data.keys()].sort().map((key) => structuredClone(data.get(key)))),
        };
      },
    };
    return transaction;
  }
}

class FakeFactory {
  databases = new Map<string, FakeDatabase>();
  opened: Array<[string, number]> = [];

  open(name: string, version: number) {
    this.opened.push([name, version]);
    const request = {
      result: null as FakeDatabase | null,
      error: null,
      onupgradeneeded: null as (() => void) | null,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };
    setTimeout(() => {
      const fresh = !this.databases.has(name);
      const db = this.databases.get(name) ?? new FakeDatabase();
      db.closed = false;
      this.databases.set(name, db);
      request.result = db;
      if (fresh) request.onupgradeneeded?.();
      request.onsuccess?.();
    }, 0);
    return request;
  }
}

afterEach(() => void vi.unstubAllGlobals());

const picture = (id: string): StoredPicture => ({ id, mime: 'image/png', data: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), at_ms: 1 });

/** What both storages have to do. */
function behavesAsStorage(open: () => Promise<MinimalStorage>): void {
  it('puts, gets, replaces and deletes', async () => {
    const storage = await open();
    expect(await storage.get('behaviors', 'a')).toBeUndefined();
    await storage.put('behaviors', 'a', { name: 'a', script: '1', updated_ms: 1 });
    await storage.put('behaviors', 'a', { name: 'a', script: '2', updated_ms: 2 });
    expect(await storage.get('behaviors', 'a')).toEqual({ name: 'a', script: '2', updated_ms: 2 });
    await storage.delete('behaviors', 'a');
    await storage.delete('behaviors', 'never there');
    expect(await storage.get('behaviors', 'a')).toBeUndefined();
  });

  it('lists in the order of the keys, each store by itself', async () => {
    const storage = await open();
    for (const id of ['b', 'a10', 'B', 'a2']) await storage.put('sessions', id, { id, source: 's', archived: false, updated_ms: 0 });
    expect((await storage.list('sessions')).map((s) => s.id)).toEqual(['B', 'a10', 'a2', 'b']);
    expect(await storage.list('chat')).toEqual([]);
  });

  it('keeps pictures as blobs', async () => {
    const storage = await open();
    await storage.put('pictures', 'p', picture('p'));
    const kept = (await storage.get('pictures', 'p'))!;
    expect(kept.data).toBeInstanceOf(Blob);
    expect(kept.data.type).toBe('image/png');
    expect(new Uint8Array(await kept.data.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('gives copies', async () => {
    const storage = await open();
    const panel = { panel: { a: 1 }, state: {} };
    await storage.put('panels', 'x', panel);
    panel.panel.a = 2;
    const got = (await storage.get('panels', 'x'))!;
    (got.panel as { a: number }).a = 3;
    expect((await storage.get('panels', 'x'))?.panel).toEqual({ a: 1 });
  });

  it('refuses everything once closed', async () => {
    const storage = await open();
    storage.close();
    storage.close();
    await expect(storage.list('chat')).rejects.toThrow('closed');
    await expect(storage.get('chat', 'a')).rejects.toThrow('closed');
    await expect(storage.delete('chat', 'a')).rejects.toThrow('closed');
  });
}

describe('memory storage', () => {
  behavesAsStorage(async () => createMemoryMinimalStorage());

  it('is what there is without IndexedDB', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const storage = await openMinimalStorage();
    await storage.put('approvals', 'k', { peer_key: 'k', persona_id: 'p', digest: 'd', at_ms: 1 });
    expect(await storage.list('approvals')).toHaveLength(1);
  });
});

describe('IndexedDB storage', () => {
  behavesAsStorage(async () => {
    vi.stubGlobal('indexedDB', new FakeFactory());
    return openMinimalStorage();
  });

  it('makes every store in version 5 of the database', async () => {
    const factory = new FakeFactory();
    vi.stubGlobal('indexedDB', factory);
    await openMinimalStorage();
    expect(factory.opened).toEqual([[MINIMAL_DB_NAME, 5]]);
    expect([...factory.databases.get(MINIMAL_DB_NAME)!.stores.keys()].sort()).toEqual([
      'approvals',
      'behaviors',
      'chat',
      'games',
      'memories',
      'panels',
      'pictures',
      'prefs',
      'sessions',
      'talks',
      'wakes',
    ]);
  });

  it('keeps what an earlier page put, and writes only in writing transactions', async () => {
    const factory = new FakeFactory();
    vi.stubGlobal('indexedDB', factory);
    const first = await openMinimalStorage('other');
    await first.put('pictures', 'p', picture('p'));
    first.close();
    const second = await openMinimalStorage('other');
    expect(await second.list('pictures')).toHaveLength(1);
    expect(factory.databases.get('other')!.modes).toEqual(['readwrite', 'readonly']);
  });

  it('lets go when another tab wants to upgrade', async () => {
    const factory = new FakeFactory();
    vi.stubGlobal('indexedDB', factory);
    const storage = await openMinimalStorage();
    const db = factory.databases.get(MINIMAL_DB_NAME)!;
    db.onversionchange?.();
    expect(db.closed).toBe(true);
    await expect(storage.put('behaviors', 'a', { name: 'a', script: '', updated_ms: 0 })).rejects.toThrow('closed');
  });

  it('rejects a transaction that is aborted', async () => {
    const factory = new FakeFactory();
    vi.stubGlobal('indexedDB', factory);
    const storage = await openMinimalStorage();
    factory.databases.get(MINIMAL_DB_NAME)!.failNext = true;
    await expect(storage.put('behaviors', 'a', { name: 'a', script: '', updated_ms: 0 })).rejects.toThrow('QuotaExceededError');
  });
});
