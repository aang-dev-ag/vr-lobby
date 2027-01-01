/**
 * Saved games: rule sets an agent asked this page to keep, so that the player can start and stop
 * them from the wrist menu without the agent. Kept in this browser's storage with the pictures,
 * models and sounds they need; nothing of it goes to the friend but what a running set does.
 *
 * Art and experiments are saved the same way: a set that builds the thing. Each saved thing is in a folder
 * of the menu's Assets tab (assetFolders.ts).
 *
 * The games of the games folder (../gamesFolder.ts) are listed, started and stopped with them. Of two with the
 * same name the folder's counts.
 *
 * Free of the DOM: storage, the rules host, the store and the assets are handed in.
 */
import type { AgentLinkOptions } from '../agentLink.ts';
import type { FolderGameInfo, GamesFolder } from '../gamesFolderTypes.ts';
import { WorldError, type WorldEntity } from '../types.ts';
import { createAssetFolders } from './assetFolders.ts';
import type { RuleSetInfo, RulesHost, RulesLoadArgs, Scalar } from './types.ts';

/** The menu has pages of them, by folder; how much they take together is what ends it sooner. */
export const SAVED_GAMES_MAX = 48;
/** The menu asks every frame; the list is worked out this often at the most. */
const SHOWN_FOR_MS = 300;
export const SAVED_GAME_TITLE_CHARS = 28;
export const SAVED_GAME_MAX_ASSETS = 64;
/** Of all saved games together, as JSON text: storage of a page is small. */
export const SAVED_GAMES_MAX_CHARS = 3_000_000;
export const SAVED_GAMES_KEY = 'vr-lobby.saved-games.v1';

const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const HASH = /^[0-9a-f]{64}$/;

/** What `rules_load` takes under `save`. Everything is checked. */
export interface SaveArgs {
  title?: unknown;
  /** Entities with this tag are the game's: they are removed when the player stops it. */
  tag?: unknown;
  /** The folder of the Assets tab it goes into, such as "art"; one that is not there yet is made. */
  in?: unknown;
  /** Hashes of the assets the game's entities use; they must be in the room now. */
  assets?: unknown;
}

interface SavedAsset {
  mime: string;
  data_b64: string;
}

interface SavedGame {
  name: string;
  title: string;
  tag?: string;
  rules?: unknown;
  script?: string;
  /** The script is loaded as shared, so that the friend's page runs a copy. */
  shared?: boolean;
  vars?: Record<string, Scalar>;
  assets: SavedAsset[];
}

export interface SavedGameInfo {
  name: string;
  title: string;
  /** Its rule set is loaded and running. */
  running: boolean;
  /** The folder of the Assets tab it is in: "games", "art", "experiments" or one that was added. */
  in: string;
  /** It is files in the games folder: it cannot be deleted from here. */
  folder?: true;
}

export interface SavedGamesOptions {
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  /** The host of the moment: it is replaced by a live update. */
  rules: () => Pick<RulesHost, 'load' | 'unload' | 'list' | 'friendSets'> & Partial<Pick<RulesHost, 'pageStalls'>>;
  store: { entities(): Iterable<WorldEntity>; remove(id: string): boolean };
  assets: {
    put(bytes: Uint8Array, declaredMime?: string): Promise<unknown>;
    read(hash: string): Promise<Uint8Array | null>;
    meta(hash: string): { mime: string } | null;
  };
  /** The games that are files on this player's computer. */
  folder?: Pick<GamesFolder, 'games' | 'problems' | 'refresh' | 'open'>;
  /** A caption for the player. */
  say: (text: string) => void;
  onChange?: () => void;
}

export interface SavedGames {
  /** The agent's `rules_load`: loads the set, and keeps it if `save` is given and it loaded. */
  load(args: RulesLoadArgs & { save?: unknown }): Promise<RuleSetInfo>;
  /** False if no game of that name is saved. */
  forget(name: string): boolean;
  /** For the player: takes a running game and what it made out of the room, and forgets it. */
  delete(name: string): void;
  list(): SavedGameInfo[];
  /** The list for the menu, which asks every frame: worked out a few times a second at the most. */
  shown(): SavedGameInfo[];
  /** What `shown` gives is out of date: the games folder was read anew. */
  stale(): void;
  /** The folders of the Assets tab, those that are always there first. */
  folders(): string[];
  /** For the player: makes a folder. Says why it could not in a caption. */
  addFolder(folder: string): void;
  /** For the player: puts a saved thing into another folder. */
  file(name: string, folder: string): void;
  /** For the player: starts the game, or stops it and takes what it made out of the room. */
  toggle(name: string): Promise<void>;
  /** The rule sets and the saved games as the link to the agents takes them. */
  readonly agentRules: NonNullable<AgentLinkOptions['rules']>;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function isSavedGame(value: unknown): value is SavedGame {
  if (typeof value !== 'object' || value === null) return false;
  const game = value as Partial<SavedGame>;
  return (
    typeof game.name === 'string' &&
    NAME.test(game.name) &&
    typeof game.title === 'string' &&
    Array.isArray(game.assets) &&
    game.assets.every((a) => typeof a?.mime === 'string' && typeof a?.data_b64 === 'string') &&
    (typeof game.script === 'string') !== (game.rules !== undefined)
  );
}

export function createSavedGames(opts: SavedGamesOptions): SavedGames {
  let games: SavedGame[] = [];
  try {
    const stored: unknown = JSON.parse(opts.storage.getItem(SAVED_GAMES_KEY) ?? '[]');
    if (Array.isArray(stored)) games = stored.filter(isSavedGame).slice(0, SAVED_GAMES_MAX);
  } catch {
    // Unreadable or unavailable storage: start with none.
  }
  const folders = createAssetFolders(opts.storage);
  let shown: SavedGameInfo[] | null = null;
  let shownAtMs = 0;
  const changed = (): void => {
    shown = null;
    opts.onChange?.();
  };
  /** Names of games being started or stopped: a second press waits for the first. */
  const busy = new Set<string>();

  const write = (next: SavedGame[]): void => {
    const text = JSON.stringify(next);
    if (text.length > SAVED_GAMES_MAX_CHARS) {
      throw new WorldError('limit', `saved games may take ${SAVED_GAMES_MAX_CHARS} characters together; this would be ${text.length}. Save fewer or smaller assets, or forget a game`);
    }
    try {
      opts.storage.setItem(SAVED_GAMES_KEY, text);
    } catch {
      throw new WorldError('unavailable', 'this browser did not let the page store the game (storage is full or switched off)');
    }
    games = next;
    changed();
  };

  /** What the player asked of the folders, and a caption where it could not be done. */
  const filing = (act: () => void): void => {
    try {
      act();
    } catch (err) {
      opts.say(err instanceof Error ? err.message : String(err));
    }
    changed();
  };

  const running = (name: string): boolean => opts.rules().list().some((set) => set.name === name && set.state === 'running');

  /** Checks `save` and collects the assets. Nothing is stored yet. */
  const prepare = async (args: RulesLoadArgs, save: unknown): Promise<SavedGame> => {
    if (typeof save !== 'object' || save === null || Array.isArray(save)) {
      throw new WorldError('invalid', 'save must be an object such as {"title":"Ring toss","tag":"ringtoss"}');
    }
    const { title, tag, assets = [] } = save as SaveArgs;
    if ((save as SaveArgs).in !== undefined) folders.check((save as SaveArgs).in);
    const name = String(args.name);
    if (typeof title !== 'string' || title.trim() === '' || title.length > SAVED_GAME_TITLE_CHARS) {
      throw new WorldError('invalid', `save.title must be text of 1 to ${SAVED_GAME_TITLE_CHARS} characters: it is what the player reads on the wrist menu`);
    }
    if (tag !== undefined && (typeof tag !== 'string' || !NAME.test(tag))) {
      throw new WorldError('invalid', 'save.tag must be a tag such as "ringtoss": lower-case letters, digits, - and _');
    }
    if (!Array.isArray(assets) || assets.length > SAVED_GAME_MAX_ASSETS || !assets.every((h) => typeof h === 'string' && HASH.test(h))) {
      throw new WorldError('invalid', `save.assets must be a list of at most ${SAVED_GAME_MAX_ASSETS} hashes from world_upload_asset`);
    }
    if (!games.some((g) => g.name === name) && games.length >= SAVED_GAMES_MAX) {
      throw new WorldError('limit', `${SAVED_GAMES_MAX} things are saved already, the most there is room for: forget one with rules_unload and "forget": true`);
    }
    const kept: SavedAsset[] = [];
    for (const hash of new Set(assets as string[])) {
      const bytes = await opts.assets.read(hash);
      const mime = opts.assets.meta(hash)?.mime;
      if (!bytes || !mime) throw new WorldError('not_found', `save.assets: the room does not have ${hash}; upload it again with world_upload_asset`);
      kept.push({ mime, data_b64: toBase64(bytes) });
    }
    const game: SavedGame = { name, title: title.trim(), assets: kept };
    if (tag !== undefined) game.tag = tag;
    if (typeof args.script === 'string') game.script = args.script;
    else game.rules = args.rules;
    if (args.shared === true) game.shared = true;
    if (typeof args.vars === 'object' && args.vars !== null) game.vars = args.vars as Record<string, Scalar>;
    return game;
  };

  const start = async (game: SavedGame): Promise<void> => {
    for (const asset of game.assets) await opts.assets.put(fromBase64(asset.data_b64), asset.mime);
    const args: RulesLoadArgs = { name: game.name };
    if (game.script !== undefined) args.script = game.script;
    else args.rules = game.rules;
    if (game.shared === true) args.shared = true;
    if (game.vars) args.vars = game.vars;
    await opts.rules().load(args);
  };

  /** Those of the folder that were started here: they can be stopped as they are, whatever became of the files. */
  const started = new Map<string, FolderGameInfo>();

  const folderGames = (): FolderGameInfo[] => {
    const byName = new Map((opts.folder?.games ?? []).map((game) => [game.name, game]));
    for (const [name, game] of started) if (running(name)) byName.set(name, game);
    return [...byName.values()];
  };

  const startFromFolder = async (name: string): Promise<void> => {
    const game = await opts.folder!.open(name);
    // Its files say what they are; the room checks them as it does an upload.
    for (const { data_b64 } of game.assets ?? []) await opts.assets.put(fromBase64(data_b64));
    await start({ ...game, assets: [] });
    started.set(name, game);
  };

  const stop = (game: Pick<SavedGame, 'name' | 'tag'>): void => {
    opts.rules().unload(game.name);
    const { tag } = game;
    if (!tag) return;
    const ids = [...opts.store.entities()].filter((e) => e.tags?.includes(tag)).map((e) => e.id);
    for (const id of ids) opts.store.remove(id);
  };

  const forget = (name: string): boolean => {
    if (!games.some((g) => g.name === name)) return false;
    write(games.filter((g) => g.name !== name));
    folders.forget(name);
    return true;
  };

  const savedGames: SavedGames = {
    async load(args) {
      const { save, ...plain } = args;
      // Checked before the set is loaded: a refused save must not leave the game half done.
      const game = save === undefined ? null : await prepare(plain, save);
      const info = await opts.rules().load(plain);
      if (game) {
        write([...games.filter((g) => g.name !== game.name), game]);
        // Saved again without a folder, it stays where it is.
        const to = (save as SaveArgs).in;
        if (to !== undefined) folders.file(game.name, to);
      }
      return info;
    },

    forget,

    delete(name) {
      const game = games.find((g) => g.name === name);
      // One that is being set up would come into the room after it was deleted.
      if (!game || busy.has(name)) return;
      if (opts.rules().list().some((set) => set.name === name)) stop(game);
      forget(name);
      opts.say(`${game.title} is deleted.`);
    },

    list() {
      const inFolder = folderGames();
      const saved = games.filter((g) => !inFolder.some((f) => f.name === g.name));
      return [
        ...saved.map(({ name, title }) => ({ name, title, running: running(name), in: folders.of({ name, title }) })),
        ...inFolder.map((game) => ({ name: game.name, title: game.title, running: running(game.name), in: folders.of(game), folder: true as const })),
      ];
    },

    shown() {
      const now = performance.now();
      if (!shown || now - shownAtMs > SHOWN_FOR_MS) {
        shown = savedGames.list();
        shownAtMs = now;
      }
      return shown;
    },

    stale() {
      shown = null;
    },

    // One that only a game's file names is a folder too.
    folders: () => [...new Set([...folders.list(), ...savedGames.shown().map((g) => g.in)])],

    addFolder: (folder) => filing(() => folders.add(folder)),

    file: (name, folder) => filing(() => folders.file(name, folder)),

    async toggle(name) {
      const inFolder = folderGames().find((g) => g.name === name);
      const saved = games.find((g) => g.name === name);
      const game = inFolder ?? saved;
      if (!game || busy.has(name)) return;
      busy.add(name);
      try {
        if (running(name)) {
          stop(game);
          opts.say(`${game.title} is put away.`);
        } else {
          opts.say(`Setting up ${game.title}.`);
          await (inFolder ? startFromFolder(name) : start(saved!));
        }
      } catch (err) {
        opts.say(`${game.title} could not start: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        busy.delete(name);
        changed();
      }
    },

    agentRules: {
      load: (args) => savedGames.load(args),
      unload: (name) => opts.rules().unload(name),
      list: () => opts.rules().list(),
      friendSets: () => opts.rules().friendSets(),
      pageStalls: () => opts.rules().pageStalls?.() ?? [],
      forget: (name) => savedGames.forget(name),
      async saved() {
        await opts.folder?.refresh();
        return savedGames.list();
      },
      problems: () => opts.folder?.problems ?? [],
    },
  };
  return savedGames;
}
