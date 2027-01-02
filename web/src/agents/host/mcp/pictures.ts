/**
 * Recent pictures of a conversation or agent, as `Blob`s in IndexedDB (the `pictures` store), so that
 * an agent can get one again. An agent is given the picture itself; there is no address to fetch.
 */
import type { MinimalStorage, StoredPicture } from '../../../minimalBridge/contracts.ts';

export const MAX_PICTURES = 16;
export const MAX_PICTURES_BYTES = 16 * 1024 * 1024;
export const MAX_PICTURE_BYTES = 4 * 1024 * 1024;
export const PICTURE_TTL_MS = 15 * 60_000;

export type PictureSource = 'player' | 'room' | 'panel' | 'shared';

/** As it is kept: whose it is and what it shows go with it. */
interface Kept extends StoredPicture {
  owner: string;
  source: PictureSource;
  width?: number;
  height?: number;
}

export interface PictureSummary {
  id: string;
  source: PictureSource;
  mime: string;
  size_bytes: number;
  width?: number;
  height?: number;
  taken_at_ms: number;
}

export interface NewPicture {
  source: PictureSource;
  mime: string;
  data_b64: string;
  width?: number;
  height?: number;
}

export interface PictureStore {
  /** Null for what is no picture or too large. */
  save(owner: string, picture: NewPicture): PictureSummary | null;
  /** The owner's, newest first. */
  list(owner: string): PictureSummary[];
  /** That one, or the latest. */
  get(owner: string, id?: string): { summary: PictureSummary; data: Blob } | null;
  dropOwner(owner: string): void;
  flush(): Promise<void>;
}

export function decodeBase64(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    const raw = atob(text);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function encodeBase64(bytes: Uint8Array): string {
  let raw = '';
  for (let at = 0; at < bytes.length; at += 0x8000) raw += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(raw);
}

const summaryOf = (p: Kept): PictureSummary => ({
  id: p.id,
  source: p.source,
  mime: p.mime,
  size_bytes: p.data.size,
  ...(p.width !== undefined ? { width: p.width } : {}),
  ...(p.height !== undefined ? { height: p.height } : {}),
  taken_at_ms: p.at_ms,
});

const serialOf = (id: string): number => Number(/^pic-(\d+)$/.exec(id)?.[1] ?? 0);

export async function openPictureStore(options: {
  storage: MinimalStorage;
  now?: () => number;
  onError?: (error: unknown) => void;
}): Promise<PictureStore> {
  const { storage, now = Date.now } = options;
  let writing: Promise<void> = Promise.resolve();
  const write = (run: () => Promise<void>): void => {
    writing = writing.then(run).catch((error: unknown) => options.onError?.(error));
  };
  /** Oldest first. */
  let entries = ((await storage.list('pictures')) as Kept[]).filter((p) => typeof p.owner === 'string');
  entries.sort((a, b) => serialOf(a.id) - serialOf(b.id));
  let serial = entries.reduce((most, p) => Math.max(most, serialOf(p.id)), 0);

  const remove = (gone: (p: Kept) => boolean): void => {
    for (const p of entries.filter(gone)) write(() => storage.delete('pictures', p.id));
    entries = entries.filter((p) => !gone(p));
  };
  const purge = (): void => remove((p) => now() - p.at_ms >= PICTURE_TTL_MS);
  const evict = (): void => {
    let bytes = entries.reduce((sum, p) => sum + p.data.size, 0);
    while (entries.length > MAX_PICTURES || bytes > MAX_PICTURES_BYTES) {
      const oldest = entries[0];
      bytes -= oldest.data.size;
      remove((p) => p === oldest);
    }
  };
  purge();
  evict();

  return {
    save(owner, picture) {
      const bytes = picture.mime ? decodeBase64(picture.data_b64) : null;
      if (!bytes || bytes.length === 0 || bytes.length > MAX_PICTURE_BYTES) return null;
      purge();
      const kept: Kept = {
        id: `pic-${++serial}`,
        owner,
        source: picture.source,
        mime: picture.mime,
        data: new Blob([bytes], { type: picture.mime }),
        at_ms: now(),
        ...(picture.width !== undefined ? { width: picture.width } : {}),
        ...(picture.height !== undefined ? { height: picture.height } : {}),
      };
      entries.push(kept);
      write(() => storage.put('pictures', kept.id, kept));
      evict();
      return summaryOf(kept);
    },
    list(owner) {
      purge();
      return entries.filter((p) => p.owner === owner).map(summaryOf).reverse();
    },
    get(owner, id) {
      purge();
      const found = [...entries].reverse().find((p) => p.owner === owner && (id === undefined || p.id === id));
      return found ? { summary: summaryOf(found), data: found.data } : null;
    },
    dropOwner(owner) {
      remove((p) => p.owner === owner);
    },
    flush: () => writing,
  };
}
