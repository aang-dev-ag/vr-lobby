/**
 * The folders of the Assets tab: games, art, experiments, and those a player or an agent adds. Every saved
 * thing (savedGames.ts) is in one of them. Which one is kept here, beside the saved things and not in them,
 * so that what was saved before there were folders is read as it is: it is in the folder its title names
 * ("Art: Sunset Drive" is in art), else in games, until somebody files it elsewhere.
 *
 * Free of the DOM: the storage is handed in.
 */
import { WorldError } from '../types.ts';

/** Always there, in this order. */
export const ASSET_FOLDERS = ['games', 'art', 'experiments'] as const;
export const DEFAULT_FOLDER = 'games';
/** With those that are always there: the menu has a group for each. */
export const ASSET_FOLDERS_MAX = 12;
export const ASSET_FOLDER_CHARS = 24;
export const ASSET_FOLDERS_KEY = 'vr-lobby.asset-folders.v1';

const FOLDER = /^[a-z0-9][a-z0-9 _-]*$/;

/** What is saved or read, and what is known of where it belongs. */
export interface Filed {
  name: string;
  title: string;
  /** The folder it names itself, as a game that is files does in its `game.json`. */
  in?: string;
}

export interface AssetFolders {
  /** Those that are always there, then the added ones. */
  list(): string[];
  of(item: Filed): string;
  /** The folder as it is kept. Throws where it is no name for one, or one too many. */
  check(folder: unknown): string;
  /** Makes the folder if there is none of that name. Returns it as it is kept. */
  add(folder: unknown): string;
  /** Puts the thing of that name into the folder, which is made if need be. */
  file(name: string, folder: unknown): string;
  /** The thing of that name is gone. */
  forget(name: string): void;
}

/** A folder's name as it is kept: lower case, single spaces. Null where it cannot be one. */
export function folderName(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const name = text.trim().toLowerCase().replace(/\s+/g, ' ');
  return name.length <= ASSET_FOLDER_CHARS && FOLDER.test(name) ? name : null;
}

/** As a player reads it. */
export const folderLabel = (folder: string): string => folder.charAt(0).toUpperCase() + folder.slice(1);

/** The folder a title names before a colon, as "Art: Sunset Drive" and "Experiment: gravity" do; null if none. */
export function folderByTitle(title: string, folders: readonly string[]): string | null {
  const colon = title.indexOf(':');
  const prefix = colon > 0 ? folderName(title.slice(0, colon)) : null;
  if (prefix === null) return null;
  return folders.find((folder) => folder === prefix || folder === `${prefix}s`) ?? null;
}

interface Kept {
  folders: string[];
  filed: Record<string, string>;
}

function read(storage: Pick<Storage, 'getItem'>): Kept {
  const kept: Kept = { folders: [], filed: {} };
  try {
    const stored = JSON.parse(storage.getItem(ASSET_FOLDERS_KEY) ?? '{}') as Partial<Kept> | null;
    for (const folder of Array.isArray(stored?.folders) ? stored.folders : []) {
      const name = folderName(folder);
      if (name !== null && !kept.folders.includes(name)) kept.folders.push(name);
    }
    for (const [thing, folder] of Object.entries(stored?.filed ?? {})) {
      const name = folderName(folder);
      if (name !== null) kept.filed[thing] = name;
    }
  } catch {
    // Unreadable or unavailable storage: everything is where its title puts it.
  }
  return kept;
}

export function createAssetFolders(storage: Pick<Storage, 'getItem' | 'setItem'>): AssetFolders {
  let kept = read(storage);

  const list = (): string[] => [...new Set([...ASSET_FOLDERS, ...kept.folders, ...Object.values(kept.filed)])];

  const write = (next: Kept): void => {
    try {
      storage.setItem(ASSET_FOLDERS_KEY, JSON.stringify(next));
    } catch {
      throw new WorldError('unavailable', 'this browser did not let the page store the folder (storage is full or switched off)');
    }
    kept = next;
  };

  const check = (folder: unknown): string => {
    const name = folderName(folder);
    if (name === null) {
      throw new WorldError('invalid', `a folder's name is 1 to ${ASSET_FOLDER_CHARS} letters, digits, spaces, - and _, such as "art" or "experiments"`);
    }
    const all = list();
    if (!all.includes(name) && all.length >= ASSET_FOLDERS_MAX) {
      throw new WorldError('limit', `there are ${ASSET_FOLDERS_MAX} folders already, the most the menu has room for: use one of ${all.join(', ')}`);
    }
    return name;
  };

  const add = (folder: unknown): string => {
    const name = check(folder);
    if (!list().includes(name)) write({ ...kept, folders: [...kept.folders, name] });
    return name;
  };

  return {
    list,
    of: (item) => kept.filed[item.name] ?? folderName(item.in) ?? folderByTitle(item.title, list()) ?? DEFAULT_FOLDER,
    check,
    add,
    file(name, folder) {
      const to = add(folder);
      if (kept.filed[name] !== to) write({ ...kept, filed: { ...kept.filed, [name]: to } });
      return to;
    },
    forget(name) {
      if (!(name in kept.filed)) return;
      const { [name]: _gone, ...filed } = kept.filed;
      write({ ...kept, filed });
    },
  };
}
