/**
 * The games folder: every `games/<folder>/game.json` inside a folder that the bridge may read, with its scripts.
 * It is looked through when the bridge connects and when somebody asks, never by itself, and only files that
 * changed are read again. The last reading is kept in the browser, so that a game that was seen once is there
 * without the bridge. Loaded by world/gamesFolder.ts.
 */
import type { BridgeFiles, FolderBehavior, FolderEntry, FolderGame, GamesFolder } from '../../world/gamesFolderTypes.ts';
import { WorldError } from '../../world/types.ts';
import type { MinimalStorage, StoredGameFolder } from '../../minimalBridge/contracts.ts';
import { openMinimalStorage } from '../../minimalBridge/storage.ts';
import { GAME_FILE, MAX_GAME_FILE_BYTES, parseGame, reasonOf, type GameFileReader, type ParsedGame } from './gameFile.ts';

const ROOT = 'games';
/** Between two looks that are only asked for. */
export const LOOK_EVERY_MS = 10_000;
/** Who asks waits this long for a look, and then takes what is known. */
export const WAIT_MS = 2000;
export const MAX_FOLDERS = 24;
/** Four bytes for each of the most characters a script may have; its own limit is checked after. */
const MAX_SCRIPT_FILE_BYTES = 4 * 65_536;
/** Of a model, picture or sound that comes with a game. Kept in the browser with it, in base64. */
export const MAX_ASSET_FILE_BYTES = 1024 * 1024;

export interface FolderReaderOptions {
  /** The games, or what was left out, are not what they were. */
  changed: () => void;
  openStorage?: () => Promise<MinimalStorage>;
  /** The games that come with the page (shipped.ts). */
  shipped?: () => Promise<StoredGameFolder[]>;
  now?: () => number;
}

/** One folder as it was read. */
interface Folder {
  kept: StoredGameFolder;
  parsed: ParsedGame | null;
  /** Why there is no game in it. */
  wrong?: string;
}

interface Known {
  games: Map<string, { folder: string; game: FolderGame }>;
  behaviors: Map<string, { folder: string; behavior: FolderBehavior }>;
  problems: string[];
}

/** By name; of two with the same, the one in the first folder counts. */
function know(folders: ReadonlyMap<string, Folder>, leftOver: number): Known {
  const known: Known = { games: new Map(), behaviors: new Map(), problems: [] };
  for (const [folder, { parsed, wrong }] of folders) {
    const problem = (text: string): void => void known.problems.push(`${ROOT}/${folder}/${GAME_FILE}: ${text}`);
    if (wrong !== undefined) problem(wrong);
    if (!parsed) continue;
    const { game, behaviors } = parsed;
    const same = known.games.get(game.name);
    if (same) {
      problem(`the game in ${ROOT}/${same.folder} has the name "${game.name}" too, and is the one that counts`);
      continue;
    }
    known.games.set(game.name, { folder, game });
    parsed.problems.forEach(problem);
    for (const behavior of behaviors) {
      const other = known.behaviors.get(behavior.name);
      if (other) problem(`the behavior "${behavior.name}" is in ${ROOT}/${other.folder} already, which counts`);
      else known.behaviors.set(behavior.name, { folder, behavior });
    }
  }
  if (leftOver > 0) known.problems.push(`${ROOT}/: at most ${MAX_FOLDERS} games are read; ${leftOver} more folders were left out`);
  return known;
}

/** `kept` made into a game, with its files as they are there or as `read` gives them. */
async function parse(kept: StoredGameFolder, read: GameFileReader): Promise<Folder> {
  try {
    return { kept, parsed: await parseGame(kept.folder, kept.files[GAME_FILE]!.text, read) };
  } catch (error) {
    if (!(error instanceof WorldError)) throw error;
    return { kept, parsed: null, wrong: reasonOf(error) };
  }
}

/** A folder from the browser's storage, checked as a file is: an older page may have kept it. */
function fromStorage(kept: StoredGameFolder): Promise<Folder> {
  return parse(kept, async (path) => {
    const file = kept.files[path];
    if (!file) throw new WorldError('not_found', `${path} was not kept`);
    return file.text;
  });
}

/** Null where the folder holds no game. `before`: files that have not changed since are taken from it. */
async function readFolder(files: BridgeFiles, folder: string, before: Folder | undefined): Promise<Folder | null> {
  const path = `${ROOT}/${folder}`;
  const entries: FolderEntry[] | null = await files.list(path);
  if (!entries?.some((e) => e.name === GAME_FILE && !e.dir)) return null;
  const kept: StoredGameFolder = { folder, files: {} };
  let changed = false;
  const read = async (name: string, maxBytes: number, as?: 'base64'): Promise<string> => {
    // Of the listing before the reading, so that a change in between is seen the next time.
    const stamp = entries.find((e) => e.name === name)?.stamp;
    const old = before?.kept.files[name];
    const same = old !== undefined && stamp !== undefined && old.stamp === stamp;
    changed ||= !same;
    const at = `${path}/${name}`;
    const text = same ? old.text : await (as ? files.base64(at, maxBytes) : files.text(at, maxBytes));
    kept.files[name] = { text, ...(stamp !== undefined ? { stamp } : {}) };
    return text;
  };
  try {
    await read(GAME_FILE, MAX_GAME_FILE_BYTES);
  } catch (error) {
    if (!(error instanceof WorldError)) throw error;
    return { kept, parsed: null, wrong: reasonOf(error) };
  }
  const found = await parse(kept, async (name, as) => {
    try {
      return await read(name, as ? MAX_ASSET_FILE_BYTES : MAX_SCRIPT_FILE_BYTES, as);
    } catch (error) {
      throw error instanceof WorldError ? new WorldError(error.code, `${name}: ${error.message}`) : error;
    }
  });
  return changed || !before ? found : before;
}

export function createFolderReader({ changed, openStorage = openMinimalStorage, now = Date.now, shipped }: FolderReaderOptions): GamesFolder {
  let files: BridgeFiles | null = null;
  let storage: MinimalStorage | null = null;
  let folders: ReadonlyMap<string, Folder> = new Map();
  let leftOver = 0;
  let known = know(folders, leftOver);
  let withPage: readonly ParsedGame[] = [];
  /** Those of the page that the player has no game of their own under the same name for. */
  const others = (): ParsedGame[] => withPage.filter(({ game }) => !known.games.has(game.name));
  let lookedAt = -Infinity;
  let looking: Promise<void> | null = null;

  const warn = (what: string) => (error: unknown): void => console.warn(`[vr-lobby] ${what}:`, reasonOf(error));

  const keep = async (before: ReadonlyMap<string, Folder>, next: ReadonlyMap<string, Folder>): Promise<void> => {
    if (!storage) return;
    for (const [folder, one] of before) if (one.parsed && !next.get(folder)?.parsed) await storage.delete('games', folder);
    for (const [folder, one] of next) if (one.parsed && one !== before.get(folder)) await storage.put('games', folder, one.kept);
  };

  /** What is known from now on. Settles once it is kept. */
  const take = async (next: ReadonlyMap<string, Folder>, over = leftOver): Promise<void> => {
    const same = over === leftOver && next.size === folders.size && [...next].every(([folder, one]) => folders.get(folder) === one);
    if (same) return;
    const told = new Set(known.problems);
    const kept = keep(folders, next).catch(warn('the games of the games folder could not be kept'));
    folders = next;
    leftOver = over;
    known = know(folders, leftOver);
    for (const problem of known.problems) if (!told.has(problem)) console.warn(`[vr-lobby] left out of the games folder: ${problem}`);
    changed();
    await kept;
  };

  const startShipped = async (): Promise<void> => {
    const all = await Promise.all(((await shipped?.()) ?? []).map(fromStorage));
    withPage = all.flatMap(({ parsed }) => parsed ?? []);
    if (withPage.length > 0) changed();
  };
  const start = async (): Promise<void> => {
    await startShipped().catch(warn('the games that come with the page could not be fetched'));
    const opened = await openStorage();
    try {
      const kept = await opened.list('games');
      await take(new Map(await Promise.all(kept.map(async (one) => [one.folder, await fromStorage(one)] as const))));
    } finally {
      // Only now, so that what comes from there is not written back.
      storage = opened;
    }
  };
  /** Readings one after another, so that an older one does not take the place of a newer. */
  let turn: Promise<unknown> = start().catch(warn('the games kept in this browser could not be read'));
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const done = turn.then(run);
    turn = done.catch(() => undefined);
    return done;
  };

  const look = async (): Promise<void> => {
    const from = files;
    if (!from) return;
    const names = ((await from.list(ROOT)) ?? []).filter((e) => e.dir).map((e) => e.name);
    const next = new Map<string, Folder>();
    let over = 0;
    for (const name of names) {
      if (next.size >= MAX_FOLDERS) {
        over++;
        continue;
      }
      const found = await readFolder(from, name, folders.get(name));
      if (found) next.set(name, found);
    }
    await take(next, over);
  };

  const startLook = (): Promise<void> => {
    lookedAt = now();
    const mine = inTurn(look)
      // The bridge did not answer, or went: what was read before stays.
      .catch(warn('the games folder could not be read'))
      .finally(() => {
        if (looking === mine) looking = null;
      });
    return (looking = mine);
  };

  const refresh = async (): Promise<void> => {
    const due = files !== null && now() - lookedAt >= LOOK_EVERY_MS;
    const reading = looking ?? (due ? startLook() : turn);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([reading, new Promise((resolve) => void (timer = setTimeout(resolve, WAIT_MS)))]);
    clearTimeout(timer);
  };

  /** Reads one folder again, whatever its files look like in the listing. */
  const reread = (folder: string): Promise<void> =>
    inTurn(async () => {
      if (!files) return;
      try {
        const found = await readFolder(files, folder, undefined);
        const next = new Map(folders);
        if (found) next.set(folder, found);
        else next.delete(folder);
        await take(next);
      } catch (error) {
        warn(`${ROOT}/${folder} could not be read again, so it is used as it was`)(error);
      }
    });

  /** What `find` finds, from its files as they are now. Null where nobody has it; rejects where it has gone wrong. */
  const current = async <T extends { folder: string }>(find: () => T | undefined, what: string): Promise<T | null> => {
    if (!find()) await refresh();
    const before = find();
    if (!before) return null;
    await reread(before.folder);
    const after = find();
    if (after) return after;
    const wrong = known.problems.filter((p) => p.startsWith(`${ROOT}/${before.folder}/`));
    throw new WorldError('invalid', wrong.length ? wrong.join('; ') : `${what} is not in the games folder any more`);
  };

  return {
    get games() {
      return [...[...known.games.values()].map(({ game }) => game), ...others().map(({ game }) => game)];
    },
    get problems() {
      return known.problems;
    },
    refresh,
    async open(name) {
      const found = (await current(() => known.games.get(name), `"${name}"`)) ?? others().find(({ game }) => game.name === name);
      if (!found) throw new WorldError('not_found', `there is no game "${name}" in the games folder`);
      return found.game;
    },
    async behaviors() {
      await refresh();
      return [...known.behaviors.values()].map(({ behavior }) => behavior);
    },
    behavior: async (name) => (await current(() => known.behaviors.get(name), `the behavior "${name}"`))?.behavior ?? null,
    attach(next) {
      files = next;
      // Not told apart from one that was made a moment ago: another bridge may have another folder.
      if (files) void startLook();
    },
  };
}
