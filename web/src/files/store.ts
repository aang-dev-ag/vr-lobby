/**
 * Files that this browser keeps for the page, each named by the SHA-256 of what is in it: those of plugins
 * (plugins/host.ts), and those that the two players share (fileShare/). They lie in the Cache API, so on disk and not
 * in memory. A file stays for as long as one of the page's parts, an owner, says that it keeps it.
 */
import { hashAsset } from '../world/assets/chunkCodec.ts';

const CACHE = 'vr-lobby-files';
/** A file that nobody keeps may be one that is just arriving. After so long it was left behind by a page that went. */
const LEFT_BEHIND_MS = 24 * 60 * 60 * 1000;
const PUT_AT = 'x-put-at';

/** Where the files lie. By path: `file/<hash>`, and `owner/<name>` with the hashes it keeps. */
export interface Shelf {
  /** `blob` fetches what is in it. */
  read(path: string): Promise<{ blob: () => Promise<Blob>; putAt: number } | null>;
  write(path: string, blob: Blob): Promise<void>;
  remove(path: string): Promise<void>;
  paths(): Promise<string[]>;
}

export interface FileStore {
  /** Keeps the bytes and gives their name. The same bytes again change nothing. */
  put(blob: Blob): Promise<string>;
  get(hash: string): Promise<Blob | null>;
  has(hash: string): Promise<boolean>;
  /** All that `owner` keeps from now on: what it kept before, and nobody else does, is deleted. */
  keep(owner: string, hashes: Iterable<string>): Promise<void>;
}

export function memoryShelf(now: () => number = Date.now): Shelf {
  const all = new Map<string, { blob: Blob; putAt: number }>();
  return {
    async read(path) {
      const found = all.get(path);
      return found ? { blob: async () => found.blob, putAt: found.putAt } : null;
    },
    write: async (path, blob) => void all.set(path, { blob, putAt: now() }),
    remove: async (path) => void all.delete(path),
    paths: async () => [...all.keys()],
  };
}

function cacheShelf(cache: Cache): Shelf {
  const base = new URL('/kept-files/', window.location.origin).href;
  return {
    async read(path) {
      const found = await cache.match(base + path);
      return found ? { blob: () => found.blob(), putAt: Number(found.headers.get(PUT_AT)) } : null;
    },
    write: (path, blob) => cache.put(base + path, new Response(blob, { headers: { 'content-type': blob.type, [PUT_AT]: String(Date.now()) } })),
    remove: async (path) => {
      await cache.delete(base + path);
    },
    paths: async () => (await cache.keys()).map(({ url }) => url.slice(base.length)),
  };
}

const fileAt = (hash: string): string => `file/${hash}`;
const OWNER = 'owner/';

export function createFileStore(shelf: Shelf, now: () => number = Date.now): FileStore {
  /** One after the other: what is kept is read before something is deleted. */
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const mine = turn.then(run);
    turn = mine.catch(() => undefined);
    return mine;
  };

  const keptBy = async (path: string): Promise<string[]> => {
    const found = await shelf.read(path);
    if (!found) return [];
    const hashes: unknown = JSON.parse(await (await found.blob()).text());
    return Array.isArray(hashes) ? hashes.filter((hash): hash is string => typeof hash === 'string') : [];
  };
  const keptByAny = async (): Promise<Set<string>> => {
    const owners = (await shelf.paths()).filter((path) => path.startsWith(OWNER));
    return new Set((await Promise.all(owners.map(keptBy))).flat());
  };

  inTurn(async () => {
    const kept = await keptByAny();
    for (const path of await shelf.paths()) {
      if (path.startsWith(OWNER) || kept.has(path.slice(fileAt('').length))) continue;
      const found = await shelf.read(path);
      if (found && now() - found.putAt > LEFT_BEHIND_MS) await shelf.remove(path);
    }
  }).catch((err: unknown) => console.warn('[files] what was left behind could not be cleared:', err));

  const has = async (hash: string): Promise<boolean> => (await shelf.read(fileAt(hash))) !== null;
  return {
    async put(blob) {
      const hash = await hashAsset(new Uint8Array(await blob.arrayBuffer()));
      // In turn, so that it is not deleted for an owner that lets go of the same file now.
      await inTurn(() => shelf.write(fileAt(hash), blob));
      return hash;
    },
    get: async (hash) => (await (await shelf.read(fileAt(hash)))?.blob()) ?? null,
    has,
    keep: (owner, hashes) =>
      inTurn(async () => {
        const before = await keptBy(OWNER + owner);
        const wanted = [...new Set(hashes)].sort();
        if (before.join() === wanted.join()) return;
        await shelf.write(OWNER + owner, new Blob([JSON.stringify(wanted)], { type: 'application/json' }));
        const kept = await keptByAny();
        for (const hash of before) if (!kept.has(hash)) await shelf.remove(fileAt(hash));
      }),
  };
}

let opened: Promise<FileStore> | null = null;

/** This browser's. Where it keeps none (a private window of some browsers), the files last as long as the page. */
export function fileStore(): Promise<FileStore> {
  opened ??= (async () => {
    try {
      return createFileStore(cacheShelf(await caches.open(CACHE)));
    } catch (err) {
      console.warn('[files] this browser keeps no files:', err);
      return createFileStore(memoryShelf());
    }
  })();
  return opened;
}
