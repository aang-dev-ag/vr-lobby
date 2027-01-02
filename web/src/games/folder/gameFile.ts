/**
 * `game.json` of a game in the games folder: what it may say, checked with the limits that `rules_load` and
 * `behavior_save` have. The format is documented in docs/AGENT-WORLD-GUIDE.md, "The games folder".
 */
import { sniffMime } from '../../world/assets/sniff.ts';
import type { FolderAsset, FolderBehavior, FolderGame } from '../../world/gamesFolderTypes.ts';
import { utf8Length } from '../../world/messages.ts';
import { ASSET_FOLDER_CHARS, folderName } from '../../world/rules/assetFolders.ts';
import { SAVED_GAME_TITLE_CHARS } from '../../world/rules/savedGames.ts';
import { parseVars } from '../../world/rules/tableRules.ts';
import { RULES_MAX_SOURCE_BYTES } from '../../world/rules/types.ts';
import { WORLD_ID_PATTERN, WorldError } from '../../world/types.ts';
import { checkBehavior } from '../../agents/host/mcp/behaviors.ts';
import { isObject } from '../../agents/host/mcp/text.ts';
import { fromBase64 } from '../../minimalBridge/bytes.ts';

export const GAME_FILE = 'game.json';
export const MAX_GAME_FILE_BYTES = 65_536;
export const MAX_GAME_BEHAVIORS = 8;
export const MAX_GAME_ASSETS = 8;

/** A file of the game's folder: its text, or with `base64` whatever it holds. */
export type GameFileReader = (path: string, as?: 'base64') => Promise<string>;
const MAX_PATH_CHARS = 200;

export interface ParsedGame {
  game: FolderGame;
  behaviors: FolderBehavior[];
  /** Behaviors that were left out, a line each. */
  problems: string[];
}

export const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const invalid = (message: string): WorldError => new WorldError('invalid', message);

/** A path below the game's folder, with `/` between its parts. */
function checkPath(path: unknown, what: string): string {
  const parts = typeof path === 'string' && path.length <= MAX_PATH_CHARS ? path.split('/') : [];
  // A backslash, a drive or a stream (`:`) and `~` mean something to one system or another.
  if (parts.length === 0 || parts.some((p) => p.trim() === '' || p === '.' || p === '..' || /[\\:~\p{Cc}]/u.test(p))) {
    throw invalid(`${what} must name a file in the game's own folder, such as "main.js"`);
  }
  return path as string;
}

function checkId(value: unknown, what: string): string {
  if (typeof value !== 'string' || !WORLD_ID_PATTERN.test(value)) {
    throw invalid(`${what} must be lower-case letters, digits, - and _, at most 48`);
  }
  return value;
}

/** The folder's name stands in for a missing `name`. */
function gameName(json: Record<string, unknown>, folder: string): string {
  return json.name === undefined ? checkId(folder, 'the folder\'s name is the game\'s without a "name", and it') : checkId(json.name, 'name');
}

async function gameOf(json: Record<string, unknown>, folder: string, read: GameFileReader): Promise<FolderGame> {
  const { title, tag, shared, vars, assets = [] } = json;
  if (typeof title !== 'string' || title.trim() === '' || title.length > SAVED_GAME_TITLE_CHARS) {
    throw invalid(`title must be text of 1 to ${SAVED_GAME_TITLE_CHARS} characters`);
  }
  if (shared !== undefined && typeof shared !== 'boolean') throw invalid('shared must be true or false');
  const filed = json.in === undefined ? undefined : folderName(json.in);
  if (filed === null) throw invalid(`in must name a folder of the Assets tab, such as "art": at most ${ASSET_FOLDER_CHARS} letters, digits, spaces, - and _`);
  const game = {
    name: gameName(json, folder),
    title: title.trim(),
    ...(tag !== undefined ? { tag: checkId(tag, 'tag') } : {}),
    ...(shared === true ? { shared } : {}),
    ...(filed !== undefined ? { in: filed } : {}),
    ...(vars !== undefined ? { vars: Object.fromEntries(parseVars(vars)) } : {}),
  };
  const path = checkPath(json.script, 'script');
  const script = await read(path);
  if (script.trim() === '') throw invalid(`${path} is empty`);
  const bytes = utf8Length(script);
  if (bytes > RULES_MAX_SOURCE_BYTES) throw new WorldError('limit', `${path} is ${bytes} bytes; at most ${RULES_MAX_SOURCE_BYTES} are allowed`);
  if (!Array.isArray(assets) || assets.length > MAX_GAME_ASSETS) throw invalid(`assets must be a list of at most ${MAX_GAME_ASSETS} files`);
  const files: FolderAsset[] = [];
  for (const given of assets) files.push(await assetOf(given, read));
  return { ...game, script, ...(files.length > 0 ? { assets: files } : {}) };
}

/** A model, picture or sound that comes with the game. What the room makes of it is checked when the game starts. */
async function assetOf(given: unknown, read: GameFileReader): Promise<FolderAsset> {
  const file = checkPath(given, 'each of assets');
  const data_b64 = await read(file, 'base64');
  let known = false;
  try {
    known = sniffMime(fromBase64(data_b64)) !== null;
  } catch {
    // Not base64: kept by a page that read it as something else.
  }
  if (!known) throw invalid(`${file} is not a model (.glb), a picture or a sound that the room takes`);
  return { file, data_b64 };
}

async function behaviorOf(given: unknown, title: string, read: GameFileReader): Promise<FolderBehavior> {
  if (!isObject(given)) throw invalid('it must be an object');
  const { name, about, vars } = given;
  const clean = checkBehavior({ name, about, vars });
  const script = await read(checkPath(given.script, 'script'));
  return { ...checkBehavior({ ...clean, script }), script, game: title };
}

/**
 * The game that `text` describes. `read` gives a file of its folder. Rejects with a `WorldError` where the game
 * cannot be used; a behavior that is wrong is left out alone. What else `read` rejects with is passed on.
 */
export async function parseGame(folder: string, text: string, read: GameFileReader): Promise<ParsedGame> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw invalid(`it is not JSON: ${reasonOf(error)}`);
  }
  if (!isObject(json)) throw invalid('it must hold an object');
  const game = await gameOf(json, folder, read);
  const given = json.behaviors ?? [];
  if (!Array.isArray(given) || given.length > MAX_GAME_BEHAVIORS) throw invalid(`behaviors must be a list of at most ${MAX_GAME_BEHAVIORS}`);
  const behaviors: FolderBehavior[] = [];
  const problems: string[] = [];
  for (const [i, one] of given.entries()) {
    try {
      behaviors.push(await behaviorOf(one, game.title, read));
    } catch (error) {
      if (!(error instanceof WorldError)) throw error;
      problems.push(`behaviors[${i}]: ${reasonOf(error)}`);
    }
  }
  return { game, behaviors, problems };
}
