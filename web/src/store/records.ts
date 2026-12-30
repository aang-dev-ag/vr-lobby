/** The stores of older modules, over the one database (docs/STORAGE.md §2). */
import { keptStore } from './kept.ts';
import { copyOnce } from './old.ts';
import type { Backend, Write } from './db.ts';
import type { Store } from './store.ts';

/** The store, when it is a database on disk; null leaves a module to its own old way. */
export const diskStore = (): Store | null => {
  const store = keptStore();
  return store?.persistent ? store : null;
};

/** A `records` write of the kind. */
export const record = (kind: string, id: string, value?: unknown): Write => ({ store: 'records', key: [kind, id], value });

export async function valuesOfKind<T>(backend: Backend, kind: string): Promise<T[]> {
  return (await backend.ofKind('records', kind)).map(([, value]) => value as T);
}

export { copyOnce };
