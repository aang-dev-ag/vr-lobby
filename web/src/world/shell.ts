/**
 * The check that nothing stands in the room, or is kept of it, with only its id.
 *
 * A thing that was removed could come back as "there again" with none of its fields (sync/ledger.ts, before
 * 2fb87ff): the room then held an entity of that id at [0, 1, 0] with no shape, which nobody sees and which
 * keeps the real part from being made again ("there is already an entity"). Such a shell was also saved, so
 * it came back with every reload, on either page. Nothing makes one any more; this is for those that are
 * stored already, for a friend's page from before, and so that a new way to make one is seen at once.
 *
 * Every find is counted and logged here, where `lobby_debug` reads it (diag/debugLog.ts, view `room`).
 */
import { debugEvent, provideDebugView } from '../diag/debugLog.ts';
import type { WorldEntity } from './types.ts';

/** An entity, what is saved of one, or the fields the comparison holds of one. */
type Spec = Partial<Record<keyof WorldEntity, unknown>>;

/** What says which thing it is and where, and what the page gives every thing: nothing of what it is. */
const POSE_KEYS: ReadonlySet<string> = new Set(['id', 'pos', 'rot', 'nid', 'creator', 'owner']);
const DEFAULT_POS = [0, 1, 0];
const NO_TURN = [0, 0, 0, 1];
const equals = (a: unknown, b: readonly number[]): boolean => Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);

/** Nothing but an id and a place: no shape, text, model, sound, material, body, tags, scale or grabbing. */
export function isBare(spec: Spec): boolean {
  for (const [key, value] of Object.entries(spec)) if (value !== undefined && !POSE_KEYS.has(key)) return false;
  return true;
}

/**
 * Bare, and where a spawn without a place puts a thing: what a record without fields turns into. A bare
 * thing that was put somewhere else is taken to be meant, as a mark a script steers by.
 */
export function isShell(spec: Spec): boolean {
  return isBare(spec) && (spec.pos === undefined || equals(spec.pos, DEFAULT_POS)) && (spec.rot === undefined || equals(spec.rot, NO_TURN));
}

/**
 * What was done about one: `refused` a record that would have made or saved one, `dropped` one that was
 * stored, `repaired` one in the room from the full copy kept here, `replaced` one by a spawn of its id.
 */
export type ShellFate = 'refused' | 'dropped' | 'repaired' | 'replaced';

const FATES: readonly ShellFate[] = ['refused', 'dropped', 'repaired', 'replaced'];
const LAST = 16;
const counts: Record<ShellFate, number> = { refused: 0, dropped: 0, repaired: 0, replaced: 0 };
const last: Array<{ id: string; fate: ShellFate; where: string; at_ms: number }> = [];

export interface RoomHealth extends Record<ShellFate, number> {
  /** The latest finds, oldest first. */
  last: typeof last;
}

/** Since the page loaded. All zero is how it should be. */
export const roomHealth = (): RoomHealth => ({ ...counts, last: last.map((find) => ({ ...find })) });

/** Says that a shell was found, and what became of it. `where`: the part of the page that found it. */
export function noteShell(fate: ShellFate, id: string, where: string): void {
  counts[fate]++;
  last.push({ id, fate, where, at_ms: Date.now() });
  if (last.length > LAST) last.shift();
  debugEvent('room.shell', { id, fate, where });
  console.warn(`[room] "${id}" was an entity with nothing but its id (${where}): ${fate}.`);
}

/** For tests. */
export function resetRoomHealth(): void {
  for (const fate of FATES) counts[fate] = 0;
  last.length = 0;
}

provideDebugView('room', roomHealth);
