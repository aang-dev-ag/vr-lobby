/**
 * The databases the lobby had before there was one. Each is read once, by the module that owned it, which
 * copies what it finds; nothing is changed or deleted there (docs/STORAGE.md §7).
 */
import type { Backend, Write } from './db.ts';

export type OldStore = (name: string) => Promise<Array<[key: string, value: unknown]>>;

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB failed'));
  });
}

/** Null when there never was such a database: opening it must not make one. */
async function openOld(factory: IDBFactory, name: string): Promise<IDBDatabase | null> {
  const open = factory.open(name);
  let missing = false;
  open.onupgradeneeded = () => {
    missing = true;
    open.transaction?.abort();
  };
  try {
    return await settled(open);
  } catch (error) {
    if (missing) return null;
    throw error;
  }
}

/** Runs `copy` over the old database `name` unless it has been done, and writes what it returns in one go. */
export async function copyOnce(
  backend: Backend,
  name: string,
  copy: (old: OldStore) => Promise<Write[]>,
  factory: IDBFactory | undefined = typeof indexedDB === 'undefined' ? undefined : indexedDB,
): Promise<void> {
  const mark = `copied:${name}`;
  if (!backend.persistent || !factory || (await backend.get('meta', mark))) return;
  const db = await openOld(factory, name);
  let writes: Write[] = [];
  if (db) {
    try {
      writes = await copy(async (store) => {
        if (!db.objectStoreNames.contains(store)) return [];
        const objects = db.transaction(store).objectStore(store);
        const [keys, values] = await Promise.all([settled(objects.getAllKeys()), settled(objects.getAll())]);
        return keys.map((key, i): [string, unknown] => [key as string, values[i]]);
      });
    } finally {
      db.close();
    }
  }
  await backend.write([...writes, { store: 'meta', key: mark, value: true }]);
}
