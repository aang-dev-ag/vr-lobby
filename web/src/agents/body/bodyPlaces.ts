import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import { readStored, writeStored } from '../../storedSettings.ts';

/**
 * Where each agent's body stood when last seen, so that it is there again after a reload of the page or a restart of
 * the bridge. By what stays the same across those (`Talkable.home`) and the seat, as a place is in the room's frame.
 */
export interface BodyPlace {
  pos: Vec3Tuple;
  rot: QuatTuple;
}

export interface BodyPlaces {
  get(seat: number, home: string): BodyPlace | undefined;
  set(seat: number, home: string, place: BodyPlace): void;
  /**
   * Whether the body of `home` was taken out of the room on purpose and not asked back. Kept like the places, so
   * that it is not there again after a reload or a live update, as if nobody had taken it away. A store without
   * these remembers none.
   */
  isAway?(home: string): boolean;
  setAway?(home: string, away: boolean): void;
  /** The room the agent of `home` is in (bodyRooms.ts). A store without these remembers none. */
  roomOf?(home: string): string | undefined;
  setRoom?(home: string, room: string): void;
}

/** So many are kept, the ones written last. */
export const MAX_BODY_PLACES = 60;
/** And so many bodies that were taken away, the ones taken last. */
export const MAX_BODIES_AWAY = 30;

const numbers = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every((x) => typeof x === 'number' && Number.isFinite(x));

const KEY = 'vr-lobby.ai.bodyPlaces';
const AWAY_KEY = 'vr-lobby.ai.bodiesAway';
const ROOMS_KEY = 'vr-lobby.ai.bodyRooms';
const inBrowser = {
  read: () => readStored(KEY),
  write: (value: string) => writeStored(KEY, value),
  readAway: () => readStored(AWAY_KEY),
  writeAway: (value: string) => writeStored(AWAY_KEY, value),
  readRooms: () => readStored(ROOMS_KEY),
  writeRooms: (value: string) => writeStored(ROOMS_KEY, value),
};

export interface BodyPlaceStore {
  read: () => string | null;
  write: (value: string) => void;
  /** The homes of the bodies that were taken away, as a JSON list. Without these, none is remembered. */
  readAway?: () => string | null;
  writeAway?: (value: string) => void;
  /** The room each agent is in, as a JSON list of pairs of its home and the room. */
  readRooms?: () => string | null;
  writeRooms?: (value: string) => void;
}

/** Those that are open, each with its own copy of what is stored. */
const open = new Set<(homes: ReadonlySet<string>) => void>();

/** Told the homes of agents that are deleted. Gives the way to stop being told. */
export function onForgottenHomes(listener: (homes: ReadonlySet<string>) => void): () => void {
  open.add(listener);
  return () => void open.delete(listener);
}

/** Drops the places of agents that are gone for good, and tells who holds a body of one. */
export function forgetBodyPlaces(homes: readonly string[]): void {
  const gone = new Set(homes);
  for (const forget of open) forget(gone);
}

export function bodyPlaces(store: BodyPlaceStore = inBrowser): BodyPlaces {
  const all = new Map<string, BodyPlace>();
  try {
    const stored = JSON.parse(store.read() || '[]') as unknown;
    for (const row of Array.isArray(stored) ? stored.slice(-MAX_BODY_PLACES) : []) {
      const [id, pos, rot] = Array.isArray(row) ? row : [];
      if (typeof id === 'string' && numbers(pos, 3) && numbers(rot, 4)) all.set(id, { pos: pos as Vec3Tuple, rot: rot as QuatTuple });
    }
  } catch {
    // Not ours to read: nothing is remembered.
  }
  const away = new Set<string>();
  try {
    const stored = JSON.parse(store.readAway?.() || '[]') as unknown;
    for (const home of Array.isArray(stored) ? stored.slice(-MAX_BODIES_AWAY) : []) if (typeof home === 'string') away.add(home);
  } catch {
    // As above.
  }
  const rooms = new Map<string, string>();
  try {
    const stored = JSON.parse(store.readRooms?.() || '[]') as unknown;
    for (const row of Array.isArray(stored) ? stored.slice(-MAX_BODY_PLACES) : []) {
      const [home, room] = Array.isArray(row) ? row : [];
      if (typeof home === 'string' && typeof room === 'string') rooms.set(home, room);
    }
  } catch {
    // As above.
  }
  const writeRooms = (): void => store.writeRooms?.(JSON.stringify([...rooms]));
  const writeAway = (): void => store.writeAway?.(JSON.stringify([...away]));
  const id = (seat: number, home: string): string => `${seat}|${home}`;
  const write = (): void => store.write(JSON.stringify([...all].map(([key, p]) => [key, p.pos, p.rot])));
  open.add((homes) => {
    for (const key of all.keys()) if (homes.has(key.slice(key.indexOf('|') + 1))) all.delete(key);
    write();
    const before = away.size;
    for (const home of homes) away.delete(home);
    if (away.size !== before) writeAway();
    if ([...homes].filter((home) => rooms.delete(home)).length > 0) writeRooms();
  });
  return {
    get: (seat, home) => all.get(id(seat, home)),
    set(seat, home, place) {
      all.delete(id(seat, home));
      all.set(id(seat, home), place);
      for (const oldest of all.keys()) {
        if (all.size <= MAX_BODY_PLACES) break;
        all.delete(oldest);
      }
      write();
    },
    isAway: (home) => away.has(home),
    setAway(home, gone) {
      if (away.has(home) === gone) return;
      away.delete(home);
      if (gone) away.add(home);
      for (const oldest of away) {
        if (away.size <= MAX_BODIES_AWAY) break;
        away.delete(oldest);
      }
      writeAway();
    },
    roomOf: (home) => rooms.get(home),
    setRoom(home, room) {
      rooms.delete(home);
      rooms.set(home, room);
      for (const oldest of rooms.keys()) {
        if (rooms.size <= MAX_BODY_PLACES) break;
        rooms.delete(oldest);
      }
      writeRooms();
    },
  };
}
