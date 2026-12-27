/**
 * Game cartridges: each player's installed Steam games, shown as cartridges on a shared desk.
 * Dropping one into the console launches that game for both players when both have it.
 * This file is the rule book (no rendering, no networking) so both clients reach the same
 * conclusions from the same two libraries.
 */

import { GAME_LIBRARY_MAX_GAMES, GAME_NAME_MAX_LENGTH } from '../protocol/packets.ts';

export interface GameEntry {
  appId: number;
  name: string;
}

export interface ShelfEntry extends GameEntry {
  /** The other player has this game too, so the console can launch it. */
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
/** Cartridges that fit on one player's rack (see gameDesk.ts). */
export const SHELF_CAPACITY = 36;
export const LAUNCH_COUNTDOWN_MS = 3000;

export function isValidAppId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_APP_ID;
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
 * Which of a player's games get a cartridge, and in which rack slot. Games both players have
 * come first (they are the ones the console can launch), then alphabetical. Both clients run
 * this on the same two libraries, so a cartridge sits in the same slot for both.
 */
export function layoutShelf(
  own: ReadonlyArray<GameEntry>,
  other: ReadonlyArray<GameEntry> | null,
  capacity = SHELF_CAPACITY,
): ShelfEntry[] {
  const otherIds = new Set((other ?? []).map((g) => g.appId));
  return own
    .map((g) => ({ ...g, shared: otherIds.has(g.appId) }))
    .sort(
      (a, b) =>
        Number(b.shared) - Number(a.shared) ||
        a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) ||
        a.appId - b.appId,
    )
    .slice(0, capacity);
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
 */
export class ConsoleFlow {
  cart: ConsoleCart | null = null;
  /** The cartridge was just pushed in and has not been launched (or refused) yet. */
  armed = false;
  countdownEndMs: number | null = null;
  launched = false;

  /**
   * `launch` is true when a player has just pushed the cartridge in. It is false when a peer
   * only reports what is already in the console (after a reconnect): that must not start the
   * game again.
   */
  insert(cart: ConsoleCart, launch: boolean): void {
    const same = this.cart !== null && this.cart.owner === cart.owner && this.cart.appId === cart.appId;
    if (same && !launch) return;
    this.cart = { ...cart };
    this.armed = launch;
    this.countdownEndMs = null;
    this.launched = false;
  }

  eject(): void {
    this.cart = null;
    this.armed = false;
    this.countdownEndMs = null;
    this.launched = false;
  }

  /** Call every frame. Returns the app to launch, exactly once per insertion. */
  step(nowMs: number, own: Ownership): number | null {
    if (!this.cart || !this.armed) return null;
    if (own !== 'both') {
      this.countdownEndMs = null;
      // While a library is still loading the launch waits for it. Once it is certain that
      // one player lacks the game, the insertion is spent: nothing starts later by surprise.
      if (own !== 'friend-unknown' && own !== 'self-unknown') this.armed = false;
      return null;
    }
    if (this.countdownEndMs === null) {
      this.countdownEndMs = nowMs + LAUNCH_COUNTDOWN_MS;
      return null;
    }
    if (nowMs < this.countdownEndMs) return null;
    this.armed = false;
    this.countdownEndMs = null;
    this.launched = true;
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
      return 'You both have this game';
    case 'only-local':
      return `Only you have this game — ${friendName} does not`;
    case 'only-remote':
      return `Only ${friendName} has this game`;
    case 'friend-unknown':
      return `${friendName}'s games are not loaded yet`;
    case 'self-unknown':
      return 'Your games are not loaded yet';
    case 'none':
      return 'Nobody here has this game any more';
  }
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
        detail: input.launchProblem ?? 'Launched for both of you. Pull the cartridge out to pick another.',
        tone: input.launchProblem ? 'warn' : 'go',
      };
    }
    if (own === 'both' && flow.armed) {
      const secs = flow.secondsLeft(input.nowMs);
      return {
        appId: cart.appId,
        headline: cart.name,
        detail:
          (secs === null ? 'Launching…' : `Launching for both of you in ${secs}…`) +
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
      detail: `Not launching: ${ownershipLine(own, friendName)}.`,
      tone: 'warn',
    };
  }

  if (input.focus) {
    const own = ownership(input.focus.appId, local, remote);
    return {
      appId: input.focus.appId,
      headline: input.focus.name,
      detail:
        own === 'both'
          ? `${ownershipLine(own, friendName)}. ${input.focus.held ? 'Drop it on the console to play.' : 'Grab it and drop it on the console.'}`
          : `${ownershipLine(own, friendName)}.`,
      tone: own === 'both' ? 'info' : 'idle',
    };
  }

  if (local === null && remote === null) {
    return {
      appId: null,
      headline: 'Game shelf',
      detail: 'Press "Game Shelf" on the page (before entering VR) to put your Steam games on the desk as cartridges.',
      tone: 'idle',
    };
  }
  if (local === null) {
    return {
      appId: null,
      headline: 'Game shelf',
      detail: `${friendName}'s games are here. Press "Game Shelf" on the page to add yours.`,
      tone: 'idle',
    };
  }
  if (remote === null) {
    return {
      appId: null,
      headline: 'Game shelf',
      detail: input.friendConnected
        ? `Your games are here. ${friendName} has not loaded theirs yet.`
        : 'Your games are here. Waiting for your friend to join.',
      tone: 'idle',
    };
  }
  const sharedCount = local.filter((g) => remote.some((r) => r.appId === g.appId)).length;
  return {
    appId: null,
    headline: sharedCount > 0 ? 'Insert a cartridge' : 'No games in common',
    detail:
      sharedCount > 0
        ? `You have ${sharedCount} game${sharedCount === 1 ? '' : 's'} in common (green edge). Drop one on the console to launch it for both of you.`
        : `None of your installed games match ${friendName}'s.`,
    tone: 'idle',
  };
}
