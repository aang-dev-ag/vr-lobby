/**
 * The rule sets of this page, kept in this browser so that a game or script that was on is on again after a
 * reload (docs/STORAGE.md §6). A live update hands the running sets over itself; this is for the page that
 * starts with nothing. One record per set, written when a set comes, goes or stops, and when the page is left.
 *
 * Only this page's own sets: the friend's names and the copies of their shared scripts come from the friend.
 * Free of the DOM: the storage is handed in.
 */
import { LOBBY } from '../rooms/roomIds.ts';
import { RULES_LIST_LOG_LINES, RULES_MAX_SETS, type RulesHost, type RulesSnapshot } from './types.ts';

export const KEPT_RULES_KEY = 'vr-lobby.rule-sets.v1';

/**
 * Where the sets of `room` are kept: each room has its own games, which stop when the players leave it and
 * are on again when they come back (rooms/rooms.ts). The lobby's are where they were before there were rooms.
 */
export const keptRulesKey = (room: string = LOBBY): string => (room === LOBBY ? KEPT_RULES_KEY : `${KEPT_RULES_KEY}@${room}`);

type SnapshotSet = RulesSnapshot['sets'][number];
/** A set as it is kept: when it was loaded instead of how long ago, so that it reads the same each time it is written. */
type KeptSet = Omit<SnapshotSet, 'age_ms'> & { loaded_at: number };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Whatever comes from disk; the host checks names, variables, rules and scripts itself. */
function isKeptSet(value: unknown): value is KeptSet {
  if (!isObject(value)) return false;
  const { name, kind, state, script, first_vars, vars, poses, log, loaded_at } = value;
  return (
    typeof name === 'string' &&
    (kind === 'table' || kind === 'script') &&
    (state === 'running' || state === 'stopped' || state === 'error') &&
    (kind === 'script' ? typeof script === 'string' : value.rules !== undefined) &&
    isObject(first_vars) &&
    isObject(vars) &&
    Array.isArray(poses) &&
    poses.every((pose) => Array.isArray(pose) && typeof pose[0] === 'string' && Array.isArray(pose[1]) && Array.isArray(pose[2])) &&
    Array.isArray(log) &&
    log.every((line) => typeof line === 'string') &&
    typeof loaded_at === 'number'
  );
}

/** What was kept, as the host's `restore` takes it; undefined where nothing was. */
export function readKeptRules(storage: Pick<Storage, 'getItem'>, nowMs = Date.now(), room: string = LOBBY): RulesSnapshot | undefined {
  let stored: unknown;
  try {
    stored = JSON.parse(storage.getItem(keptRulesKey(room)) ?? '[]');
  } catch {
    // Unreadable or unavailable storage: start with none.
    return undefined;
  }
  if (!Array.isArray(stored)) return undefined;
  const sets = stored
    .filter(isKeptSet)
    .slice(0, RULES_MAX_SETS)
    .map(({ loaded_at, ...set }): SnapshotSet => ({ ...set, age_ms: Math.max(0, nowMs - loaded_at) }));
  return sets.length > 0 ? { sets, friend: [] } : undefined;
}

/**
 * Keeps the sets as they are now. Never throws: a full or closed storage costs the next reload, not this frame.
 * A host that was disposed of has no sets, and keeping that would switch everything off: it is left alone.
 */
export function keepRules(storage: Pick<Storage, 'setItem'>, host: Pick<RulesHost, 'snapshot' | 'disposed'>, nowMs = Date.now(), room: string = LOBBY): void {
  if (host.disposed) return;
  const kept = host.snapshot().sets.map(({ age_ms, ...set }): KeptSet => ({
    ...set,
    log: set.log.slice(-RULES_LIST_LOG_LINES),
    // To the second: the two clocks this is worked out from do not agree to the millisecond.
    loaded_at: Math.round((nowMs - age_ms) / 1000) * 1000,
  }));
  try {
    storage.setItem(keptRulesKey(room), JSON.stringify(kept));
  } catch (err) {
    console.warn('[rules] The running rule sets could not be kept in this browser:', err);
  }
}
