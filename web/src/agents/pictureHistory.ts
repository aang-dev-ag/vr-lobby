/**
 * Every picture the player took for their agent, the newest first, kept in this browser (IndexedDB, or
 * memory where there is none) so that they can be looked at and sent again.
 */
import type { Picture } from './linkFrames.ts';
import type { Backend } from '../store/db.ts';
import { copyOnce, diskStore, record, valuesOfKind } from '../store/records.ts';
import { fromBase64 } from '../shared/bytes.ts';

export const MAX_PICTURES = 24;
/** Wide enough to tell what is in one when shown large on the menu. */
const PREVIEW_W = 640;

export interface SavedPicture {
  id: string;
  /** `Date.now()` when it was taken. */
  at: number;
  picture: Picture;
  /** Who sent it, for a photo that was not taken here. */
  from?: string;
  note?: string;
  /** Not looked at yet. */
  unseen?: boolean;
}

/** Where they are kept. Any call may reject. */
export interface PictureStorage {
  list(): Promise<SavedPicture[]>;
  put(saved: SavedPicture): Promise<void>;
  remove(id: string): Promise<void>;
}

export type Preview = { width: number; height: number };

export interface HistoryEntry extends SavedPicture {
  /** Decoded for drawing; absent until it is, or where nothing can be decoded. */
  preview?: Preview | undefined;
}

export function memoryPictures(): PictureStorage {
  const held = new Map<string, SavedPicture>();
  return {
    list: async () => [...held.values()],
    put: async (saved) => void held.set(saved.id, saved),
    remove: async (id) => void held.delete(id),
  };
}

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function indexedDbPictures(): Promise<PictureStorage> {
  const open = indexedDB.open('vr-lobby.pictures', 1);
  open.onupgradeneeded = () => void open.result.createObjectStore('pictures', { keyPath: 'id' });
  const db = await settled(open);
  db.onversionchange = () => db.close();
  const store = (mode: IDBTransactionMode) => db.transaction('pictures', mode).objectStore('pictures');
  return {
    list: () => settled(store('readonly').getAll() as IDBRequest<SavedPicture[]>),
    put: async (saved) => {
      await settled(store('readwrite').put(saved));
    },
    remove: async (id) => {
      await settled(store('readwrite').delete(id));
    },
  };
}

/** In the lobby's one database, filled once from the one they had of their own. */
async function keptPictures(backend: Backend): Promise<PictureStorage> {
  await copyOnce(backend, 'vr-lobby.pictures', async (old) => (await old('pictures')).map(([id, saved]) => record('picture', id, saved)));
  return {
    list: () => valuesOfKind<SavedPicture>(backend, 'picture'),
    put: (saved) => backend.write([record('picture', saved.id, saved)]),
    remove: (id) => backend.write([record('picture', id)]),
  };
}

export async function openPictureStorage(): Promise<PictureStorage> {
  try {
    const kept = diskStore();
    if (kept) return await keptPictures(kept.backend);
    return await indexedDbPictures();
  } catch {
    // Private windows and tests: they last as long as the page.
    return memoryPictures();
  }
}

export async function decodePreview({ mime, data_b64 }: Picture): Promise<Preview | undefined> {
  if (typeof createImageBitmap !== 'function') return undefined;
  const bytes = fromBase64(data_b64);
  return createImageBitmap(new Blob([bytes], { type: mime }), { resizeWidth: PREVIEW_W, resizeQuality: 'medium' });
}

export class PictureHistory {
  private list: HistoryEntry[] = [];
  private readonly storage: Promise<PictureStorage>;
  private serial = 0;
  /** Settles once what was kept before has been read. */
  readonly loaded: Promise<void>;

  constructor(
    storage: Promise<PictureStorage> = openPictureStorage(),
    private readonly decode: (picture: Picture) => Promise<Preview | undefined> = decodePreview,
  ) {
    this.storage = storage;
    this.loaded = this.load();
  }

  get entries(): readonly HistoryEntry[] {
    return this.list;
  }

  get(id: string): HistoryEntry | undefined {
    return this.list.find((e) => e.id === id);
  }

  add(picture: Picture, at = Date.now(), sent?: Pick<SavedPicture, 'from' | 'note' | 'unseen'>): string {
    const entry: HistoryEntry = { id: `p${at.toString(36)}-${(this.serial++).toString(36)}`, at, picture, ...sent };
    this.list = [entry, ...this.list];
    this.show(entry);
    this.keep((s) => s.put({ id: entry.id, at, picture, ...sent }));
    this.trim();
    return entry.id;
  }

  seen(id: string): void {
    const entry = this.get(id);
    if (!entry?.unseen) return;
    delete entry.unseen;
    const { preview: _, ...saved } = entry;
    this.keep((s) => s.put(saved));
  }

  remove(id: string): void {
    this.list = this.list.filter((e) => e.id !== id);
    this.keep((s) => s.remove(id));
  }

  clear(): void {
    for (const e of this.list) this.remove(e.id);
  }

  private async load(): Promise<void> {
    let saved: SavedPicture[];
    try {
      saved = await (await this.storage).list();
    } catch (err) {
      console.warn('The pictures kept in this browser could not be read', err);
      return;
    }
    const known = new Set(this.list.map((e) => e.id));
    const old: HistoryEntry[] = saved.filter((s) => !known.has(s.id));
    this.list = [...this.list, ...old].sort((a, b) => b.at - a.at);
    this.trim();
    old.forEach((e) => this.show(e));
  }

  private trim(): void {
    for (const e of this.list.slice(MAX_PICTURES)) this.remove(e.id);
  }

  private show(entry: HistoryEntry): void {
    this.decode(entry.picture).then(
      (preview) => (entry.preview = preview),
      (err: unknown) => console.warn('A kept picture could not be decoded', err),
    );
  }

  private keep(change: (storage: PictureStorage) => Promise<void>): void {
    this.storage.then(change).catch((err: unknown) => console.warn('The pictures could not be saved in this browser', err));
  }
}
