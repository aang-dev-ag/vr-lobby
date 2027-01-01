/**
 * Game cartridges: each player's installed Steam VR games, plus any other programs they added,
 * shown as cartridges on a shared desk. Dropping one into the console starts it on the PC of
 * everyone who has it (see `ConsoleFlow`).
 * A player's list holds only VR games that are not hidden in Steam and programs the player
 * picked by hand (the helper sees to that), and only what the player has approved for the shelf
 * (see `splitByChoice`).
 * This file is the rule book (no rendering, no networking) so both clients reach the same
 * conclusions from the same two libraries.
 */

import { GAME_LIBRARY_MAX_GAMES, GAME_NAME_MAX_LENGTH } from '../protocol/controlMessages.ts';

export interface GameEntry {
  appId: number;
  name: string;
}

export interface ShelfEntry extends GameEntry {
  /** The other player has this game too, so the console starts it for both. */
  shared: boolean;
}

export interface CartRef {
  /** peer_id of the player whose library the cartridge comes from. */
  owner: number;
  appId: number;
}

export type CartState = 'shelf' | 'held' | 'console';

export const MAX_LIBRARY_GAMES = GAME_LIBRARY_MAX_GAMES;
export const MAX_GAME_NAME_LENGTH = GAME_NAME_MAX_LENGTH;
export const MAX_APP_ID = 0xffffffff;
/**
 * Ids from here up are programs the player added by hand; Steam's own AppIDs are far below.
 * The helper derives the id from the program's name, so the same program has the same id on
 * both PCs.
 */
export const FIRST_PROGRAM_ID = 0x80000000;
/** Cartridges that fit on one player's rack at a time; more are on further pages (gameDesk.ts). */
export const RACK_PAGE_SIZE = 36;
export const LAUNCH_COUNTDOWN_MS = 3000;

export function isValidAppId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_APP_ID;
}

export function isProgramId(appId: number): boolean {
  return appId >= FIRST_PROGRAM_ID;
}

/**
 * Cleans a game list from the helper (`{ id, name }`) or from a peer (`{ app_id, name }`):
 * drops malformed and duplicate entries, trims names and caps the count.
 */
export function sanitizeGames(raw: unknown): GameEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const games: GameEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const appId = rec.app_id ?? rec.appId ?? rec.id;
    if (!isValidAppId(appId) || seen.has(appId)) continue;
    const name = typeof rec.name === 'string' ? rec.name.trim().slice(0, MAX_GAME_NAME_LENGTH) : '';
    seen.add(appId);
    games.push({ appId, name: name || `App ${appId}` });
    if (games.length >= MAX_LIBRARY_GAMES) break;
  }
  return games;
}

export function cartKey(owner: number, appId: number): string {
  return `${owner}:${appId}`;
}

/**
 * Answers saved when the friend only ever saw games both players had. A "no" still stands, but
 * a "yes" was given on that promise, so those games are put to the player once more.
 */
export function carryOverChoices(old: ShelfChoices): ShelfChoices {
  return new Map([...old].filter(([, on]) => !on));
}

/** The player's saved answer per AppID: true = on the shelf, false = kept off it. */
export type ShelfChoices = Map<number, boolean>;

export function parseChoices(json: string): ShelfChoices {
  const choices: ShelfChoices = new Map();
  try {
    const raw: unknown = JSON.parse(json);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return choices;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const appId = Number(key);
      if (isValidAppId(appId) && (value === 1 || value === 0)) choices.set(appId, value === 1);
    }
  } catch {
    // nothing saved yet, or unreadable: every game counts as undecided
  }
  return choices;
}

export function serializeChoices(choices: ShelfChoices): string {
  const out: Record<string, 0 | 1> = {};
  for (const [appId, on] of choices) out[String(appId)] = on ? 1 : 0;
  return JSON.stringify(out);
}

/**
 * Splits the helper's list by the player's saved choices. Only `approved` games ever leave
 * this PC. A game with no saved choice (first use, or newly installed) is `undecided` and is
 * held back until the player has answered for it.
 */
export function splitByChoice(
  candidates: ReadonlyArray<GameEntry>,
  choices: ShelfChoices,
): { approved: GameEntry[]; undecided: GameEntry[]; declined: GameEntry[] } {
  const approved: GameEntry[] = [];
  const undecided: GameEntry[] = [];
  const declined: GameEntry[] = [];
  for (const game of candidates) {
    const choice = choices.get(game.appId);
    (choice === undefined ? undecided : choice ? approved : declined).push(game);
  }
  return { approved, undecided, declined };
}

/**
 * The order of a player's cartridges on their rack: the games both players have first, then the
 * rest, each alphabetical. Both clients run this on the same two libraries, so a cartridge has
 * the same slot for both.
 */
export function layoutShelf(
  own: ReadonlyArray<GameEntry>,
  other: ReadonlyArray<GameEntry> | null,
): ShelfEntry[] {
  const otherIds = new Set((other ?? []).map((g) => g.appId));
  return own
    .map((g) => ({ ...g, shared: otherIds.has(g.appId) }))
    .sort(
      (a, b) =>
        Number(b.shared) - Number(a.shared) ||
        a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) ||
        a.appId - b.appId,
    );
}

export type Ownership =
  | 'both'
  | 'only-local'
  | 'only-remote'
  /** We have it; the friend's games have not been loaded yet. */
  | 'friend-unknown'
  /** The friend has it; our games have not been loaded yet. */
  | 'self-unknown'
  | 'none';

/** `null` means that player's library has not been loaded. */
export function ownership(
  appId: number,
  local: ReadonlyArray<GameEntry> | null,
  remote: ReadonlyArray<GameEntry> | null,
): Ownership {
  const mine = local?.some((g) => g.appId === appId) ?? false;
  const theirs = remote?.some((g) => g.appId === appId) ?? false;
  if (mine && theirs) return 'both';
  if (mine) return remote === null ? 'friend-unknown' : 'only-local';
  if (theirs) return local === null ? 'self-unknown' : 'only-remote';
  return 'none';
}

export interface ConsoleCart extends CartRef {
  name: string;
}

/**
 * What the console is doing with the cartridge in its slot. Each client runs its own copy and
 * starts its own copy of the game; the cartridge messages keep the two in step.
 *
 * A game both players have starts on both PCs, whoever pushed it in. One that only one player
 * has starts on that player's PC, and only if they pushed it in themselves: a friend cannot
 * start something on your PC that they do not have.
 */
export class ConsoleFlow {
  cart: ConsoleCart | null = null;
  /** The cartridge was just pushed in and has not been launched (or refused) yet. */
  armed = false;
  /** The local player pushed it in. */
  byLocal = false;
  countdownEndMs: number | null = null;
  /** Started on this PC. */
  launched = false;
  /** Started on this PC only. */
  launchedAlone = false;

  /**
   * `launch` is true when a player has just pushed the cartridge in. It is false when a peer
   * only reports what is already in the console (after a reconnect): that must not start the
   * game again. Taking a cartridge out always ejects it first, so a second report of the
   * cartridge already counting down or launched is never a new insertion.
   */
  insert(cart: ConsoleCart, launch: boolean, byLocal: boolean): void {
    const same = this.cart !== null && this.cart.owner === cart.owner && this.cart.appId === cart.appId;
    if (same && (!launch || this.armed || this.launched)) return;
    this.eject();
    this.cart = { ...cart };
    this.armed = launch;
    this.byLocal = byLocal;
  }

  eject(): void {
    this.cart = null;
    this.armed = false;
    this.byLocal = false;
    this.countdownEndMs = null;
    this.launched = false;
    this.launchedAlone = false;
  }

  /** Whether the cartridge in the console starts on this PC. */
  startsHere(own: Ownership): boolean {
    return own === 'both' || (this.byLocal && (own === 'only-local' || own === 'friend-unknown'));
  }

  /** Call every frame. Returns the app to launch, exactly once per insertion. */
  step(nowMs: number, own: Ownership): number | null {
    if (!this.cart || !this.armed) return null;
    // A library that is still loading may yet decide it, but only until the countdown ends:
    // nothing starts later by surprise.
    const undecided = own === 'self-unknown' || own === 'friend-unknown';
    if (!this.startsHere(own) && !undecided) {
      this.armed = false;
      this.countdownEndMs = null;
      return null;
    }
    if (this.countdownEndMs === null) {
      this.countdownEndMs = nowMs + LAUNCH_COUNTDOWN_MS;
      return null;
    }
    if (nowMs < this.countdownEndMs) return null;
    this.armed = false;
    this.countdownEndMs = null;
    if (!this.startsHere(own)) return null;
    this.launched = true;
    this.launchedAlone = own !== 'both';
    return this.cart.appId;
  }

  secondsLeft(nowMs: number): number | null {
    return this.countdownEndMs === null ? null : Math.max(1, Math.ceil((this.countdownEndMs - nowMs) / 1000));
  }
}

export type TvTone = 'idle' | 'info' | 'warn' | 'go';

export interface TvState {
  /** Cover to show next to the text, if any. */
  appId: number | null;
  headline: string;
  detail: string;
  tone: TvTone;
}

export interface TvInput {
  nowMs: number;
  flow: ConsoleFlow;
  local: ReadonlyArray<GameEntry> | null;
  remote: ReadonlyArray<GameEntry> | null;
  friendName: string;
  friendConnected: boolean;
  /** This PC's helper can start games right now. */
  canLaunchHere: boolean;
  /** Why the last local launch did not go out, if it did not. */
  launchProblem: string | null;
  /** Cartridge the local player is aiming at or holding. */
  focus: (GameEntry & { owner: number; held: boolean }) | null;
}

function ownershipLine(own: Ownership, friendName: string): string {
  switch (own) {
    case 'both':
      return 'You both have this';
    case 'only-local':
      return `Only you have this, ${friendName} does not`;
    case 'only-remote':
      return `Only ${friendName} has this`;
    case 'friend-unknown':
      return `${friendName}'s games are not loaded`;
    case 'self-unknown':
      return 'Your games are not loaded';
    case 'none':
      return 'Nobody here has this any more';
  }
}

/** Why the cartridge in the console is not starting on this PC. */
function notStartingLine(own: Ownership, byLocal: boolean, friendName: string): string {
  if (own === 'only-remote') {
    return byLocal
      ? `Only ${friendName} has this, so ${friendName} has to put it in the console.`
      : `Only ${friendName} has this. It starts on their PC only.`;
  }
  if (own === 'only-local' || own === 'friend-unknown') {
    return 'To start this on your PC, pull it out and put it in the console yourself.';
  }
  return `Not launching: ${ownershipLine(own, friendName)}.`;
}

/** Text for the TV on the desk. */
export function describeTv(input: TvInput): TvState {
  const { flow, local, remote, friendName } = input;
  const cart = flow.cart;
  if (cart) {
    const own = ownership(cart.appId, local, remote);
    if (flow.launched) {
      return {
        appId: cart.appId,
        headline: cart.name,
        detail:
          input.launchProblem ??
          `${flow.launchedAlone ? 'Started on your PC.' : 'Launched for both of you.'} Pull the cartridge out to pick another.`,
        tone: input.launchProblem ? 'warn' : 'go',
      };
    }
    if (flow.startsHere(own) && flow.armed) {
      const secs = flow.secondsLeft(input.nowMs);
      const where = own === 'both' ? 'for both of you' : 'on your PC only';
      return {
        appId: cart.appId,
        headline: cart.name,
        detail:
          (secs === null ? 'Launching…' : `Launching ${where} in ${secs}…`) +
          (input.canLaunchHere ? '' : ' (the helper is not running on this PC)'),
        tone: 'go',
      };
    }
    if (own === 'both') {
      return {
        appId: cart.appId,
        headline: cart.name,
        detail: 'In the console. Pull it out and push it back in to launch.',
        tone: 'info',
      };
    }
    return {
      appId: cart.appId,
      headline: cart.name,
      detail: notStartingLine(own, flow.byLocal, friendName),
      tone: 'warn',
    };
  }

  if (input.focus) {
    const own = ownership(input.focus.appId, local, remote);
    const playable = own === 'both' || own === 'only-local' || own === 'friend-unknown';
    return {
      appId: input.focus.appId,
      headline: input.focus.name,
      detail: playable
        ? `${ownershipLine(own, friendName)}. ${input.focus.held ? 'Drop it on the console' : 'Grab it and drop it on the console'} to start it ${own === 'both' ? 'for both of you' : 'on your PC'}.`
        : `${ownershipLine(own, friendName)}.`,
      tone: playable ? 'info' : 'idle',
    };
  }

  if (local === null && remote === null) {
    return {
      appId: null,
      headline: 'Game shelf',
      detail: 'Turn the back of your hand towards your face and press "Load my games" (or "Game Shelf" on the page) to put your VR games on the desk as cartridges.',
      tone: 'idle',
    };
  }
  if (local === null) {
    return {
      appId: null,
      headline: 'Game shelf',
      detail: `${friendName}'s games are on the desk. Press "Game Shelf" on the page to add yours.`,
      tone: 'idle',
    };
  }
  if (local.length === 0 && !remote?.length) {
    return { appId: null, headline: 'Game shelf', detail: 'No games on the desk yet. Choose yours on the page.', tone: 'idle' };
  }
  const sharedCount = local.filter((g) => remote?.some((r) => r.appId === g.appId)).length;
  return {
    appId: null,
    headline: 'Insert a cartridge',
    detail:
      remote === null
        ? input.friendConnected
          ? `Drop one on the console to start it on your PC. ${friendName}'s games appear once they turn on their game shelf.`
          : 'Drop one on the console to start it on your PC.'
        : sharedCount > 0
          ? `You both have ${sharedCount} (marked green): dropping one on the console starts it for both of you. Others start only for their owner.`
          : 'You have no games in common, so each one starts only on its owner\'s PC.',
    tone: 'idle',
  };
}
