/**
 * The page's one store, and the way the settings code reaches it: `browserKeys()` looks like
 * `localStorage`, but every key is kept in the database (docs/STORAGE.md). Keys that hold a list are kept
 * one record per item, and keys that authenticate are kept with the secrets.
 *
 * Before `bootKept` has run (tests), and where the database cannot be opened, it is `localStorage`.
 */
import { indexedDbBackend, type Backend } from './db.ts';
import { createStore, defineKind, type Collection, type Row, type Store } from './store.ts';

export type Keys = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const settingKind = defineKind<string>({ name: 'setting' });
const secretKind = defineKind<string>({ name: 'secret', secret: true });

/** Keys that let somebody in: the helper's token, the agent bridge's pairing, the lobby link's private key. */
export const SECRET_KEYS: ReadonlySet<string> = new Set(['vr-lobby.agent', 'vr-lobby.agentToken', 'vr-lobby.lobby']);

interface ListKey {
  kind: string;
  idOf: (item: Record<string, unknown>) => unknown;
}

/** Keys whose value is a JSON array of things with ids. */
export const LIST_KEYS: ReadonlyMap<string, ListKey> = new Map([
  ['vr-lobby.personas', { kind: 'persona', idOf: (p) => p.id }],
  ['vr-lobby.placements', { kind: 'placement', idOf: (p) => p.key }],
  ['vr-lobby.saved-games.v1', { kind: 'savedGame', idOf: (g) => g.name }],
  ['vr-lobby.rule-sets.v1', { kind: 'ruleSet', idOf: (s) => s.name }],
]);

/** Of `sessionStorage`, and not something to keep. */
const NOT_KEPT = new Set(['vr-lobby.reloadedFor']);
const PREFIX = 'vr-lobby.';
/** The meta entry with what of `localStorage` has been taken over, as it was then. */
const TAKEN = 'taken-from-localStorage';
const CHANNEL = 'vr-lobby.store';
const OPEN_TIMEOUT_MS = 5000;

interface Change {
  kind: string;
  id: string;
  row: Row | undefined;
}

export interface Kept {
  store: Store;
  keys: Keys;
  /** Why the database is not in use, or null. */
  problem: string | null;
  /** Takes what a build from before has written to the old places since. Synchronous. */
  adoptOld: () => void;
}

function items(json: string): Array<Record<string, unknown>> {
  try {
    const list: unknown = JSON.parse(json);
    return Array.isArray(list) ? list.filter((v): v is Record<string, unknown> => !!v && typeof v === 'object') : [];
  } catch {
    return [];
  }
}

/** `getItem` and friends over the collections of `store`, which have to be open. */
function keysOf(store: Store): Keys & { putItems(key: string, value: string): void } {
  const list = (key: string): Collection<unknown> => store.opened(defineKind<unknown>({ name: LIST_KEYS.get(key)!.kind }));
  const single = (key: string): Collection<string> => store.opened(SECRET_KEYS.has(key) ? secretKind : settingKind);
  /** Writes the items that differ. Returns their ids. */
  const putItems = (key: string, value: string): Set<string> => {
    const collection = list(key);
    const ids = new Set<string>();
    for (const item of items(value)) {
      const id = LIST_KEYS.get(key)!.idOf(item);
      if (typeof id !== 'string') continue;
      ids.add(id);
      if (JSON.stringify(collection.get(id)) !== JSON.stringify(item)) collection.put(id, item);
    }
    return ids;
  };
  return {
    getItem(key) {
      if (!LIST_KEYS.has(key)) return single(key).get(key) ?? null;
      const all = list(key).all();
      return all.length > 0 ? JSON.stringify(all.map(([, value]) => value)) : null;
    },
    setItem(key, value) {
      if (LIST_KEYS.has(key)) {
        const ids = putItems(key, value);
        list(key).removeWhere((_, id) => !ids.has(id));
      } else if (single(key).get(key) !== value) single(key).put(key, value);
    },
    removeItem(key) {
      if (LIST_KEYS.has(key)) list(key).removeWhere(() => true);
      else single(key).remove(key);
    },
    putItems: (key, value) => void putItems(key, value),
  };
}

export interface OpenOptions {
  backend?: () => Promise<Backend>;
  old?: Pick<Storage, 'getItem' | 'key' | 'length'> | null;
  onWrite?: (change: Change) => void;
}

export async function openKept(options: OpenOptions = {}): Promise<Kept> {
  const old = options.old === undefined ? window.localStorage : options.old;
  const backend = await (options.backend ?? indexedDbBackend)();
  const store = createStore(backend, { onWrite: (kind, id, row) => options.onWrite?.({ kind, id, row }) });
  await Promise.all([
    store.collection(settingKind),
    store.collection(secretKind),
    store.collection(defineKind<unknown>({ name: 'room' })),
    ...[...LIST_KEYS.values()].map((l) => store.collection(defineKind<unknown>({ name: l.kind }))),
  ]);
  const keys = keysOf(store);
  const taken = new Map(Object.entries(((await backend.get('meta', TAKEN)) ?? {}) as Record<string, string>));

  // Copies what `localStorage` has that was not copied before: everything on the first start, and later
  // only what a build from before has written since. The old values are left where they are.
  const adoptOld = (): void => {
    if (!old) return;
    const now = new Map<string, string>();
    for (let i = 0; i < old.length; i++) {
      const key = old.key(i);
      if (key?.startsWith(PREFIX) && !NOT_KEPT.has(key)) now.set(key, old.getItem(key) ?? '');
    }
    let changed = false;
    for (const [key, value] of now) {
      if (taken.get(key) === value) continue;
      // Only adding to a list: what was added here since must not go.
      if (LIST_KEYS.has(key)) keys.putItems(key, value);
      else keys.setItem(key, value);
      taken.set(key, value);
      changed = true;
    }
    for (const key of [...taken.keys()]) {
      if (now.has(key)) continue;
      if (!LIST_KEYS.has(key)) keys.removeItem(key);
      taken.delete(key);
      changed = true;
    }
    // After the copies in the order of writing, so a page closed half way copies again.
    if (changed) void store.stored().then(() => backend.write([{ store: 'meta', key: TAKEN, value: Object.fromEntries(taken) }]));
  };
  adoptOld();
  await store.stored();
  return { store, keys, problem: null, adoptOld };
}

let kept: Kept | null = null;
let problem: string | null = null;

/** What one build of the page leaves for the next one, which has its own copy in memory. */
type SharedWindow = Window & { __vrLobbyStoreWrites?: Map<string, Change> };

/** Opens the store for this page. Never rejects: without a database the settings stay in `localStorage`. */
export async function bootKept(): Promise<void> {
  if (kept || typeof window === 'undefined' || typeof indexedDB === 'undefined') return;
  const shared = window as SharedWindow;
  const latest = (shared.__vrLobbyStoreWrites ??= new Map());
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null;
  try {
    const opened = openKept({
      onWrite(change) {
        latest.set(`${change.kind}\u0000${change.id}`, change);
        channel?.postMessage(change);
      },
    });
    const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the database did not open in time')), OPEN_TIMEOUT_MS));
    const found = await Promise.race([opened, late]);
    if (channel) channel.onmessage = (event: MessageEvent<Change>) => found.store.adopt(event.data.kind, event.data.id, event.data.row);
    const adoptOld = found.adoptOld;
    found.adoptOld = () => {
      // What the build before this one wrote while this one was loading.
      for (const { kind, id, row } of latest.values()) found.store.adopt(kind, id, row);
      adoptOld();
    };
    kept = found;
  } catch (error) {
    channel?.close();
    problem = error instanceof Error ? error.message : String(error);
    console.warn('[vr-lobby] the database cannot be used, so settings stay where they were:', error);
  }
}

/** This browser among the copies of what is shared: made once, and never sent anywhere but to the friend. */
export async function replicaId(): Promise<string> {
  const backend = kept!.store.backend;
  const found = await backend.get('meta', 'replica');
  if (typeof found === 'string') return found;
  const made = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
  await backend.write([{ store: 'meta', key: 'replica', value: made }]);
  return made;
}

/** The store, or null where there is none. */
export const keptStore = (): Store | null => kept?.store ?? null;
export const keptProblem = (): string | null => problem;
export const adoptOldSettings = (): void => kept?.adoptOld();

/** The settings of this browser. Throws where `localStorage` itself would. */
export const browserKeys: Keys = {
  getItem: (key) => (kept ? kept.keys.getItem(key) : window.localStorage.getItem(key)),
  setItem: (key, value) => (kept ? kept.keys.setItem(key, value) : window.localStorage.setItem(key, value)),
  removeItem: (key) => (kept ? kept.keys.removeItem(key) : window.localStorage.removeItem(key)),
};
