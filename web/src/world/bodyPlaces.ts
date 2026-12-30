import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { readStored, writeStored } from '../storedSettings.ts';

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
}

/** So many are kept, the ones written last. */
export const MAX_BODY_PLACES = 60;

const numbers = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every((x) => typeof x === 'number' && Number.isFinite(x));

const KEY = 'vr-lobby.ai.bodyPlaces';
const inBrowser = { read: () => readStored(KEY), write: (value: string) => writeStored(KEY, value) };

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

export function bodyPlaces(store: { read: () => string | null; write: (value: string) => void } = inBrowser): BodyPlaces {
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
  const id = (seat: number, home: string): string => `${seat}|${home}`;
  const write = (): void => store.write(JSON.stringify([...all].map(([key, p]) => [key, p.pos, p.rot])));
  open.add((homes) => {
    for (const key of all.keys()) if (homes.has(key.slice(key.indexOf('|') + 1))) all.delete(key);
    write();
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
  };
}
