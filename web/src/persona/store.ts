import { isDeleted, MAX_PERSONAS, readEntry, type Entry } from './types.ts';
import type { Persona } from '../world/linkFrames.ts';

/** This browser's copy of the shared personas. Of two copies of one, the higher revision wins. */

export const PERSONAS_KEY = 'vr-lobby.personas';
/** Deleted ones remembered, so that a copy that was away does not bring them back. */
const MAX_DELETED = 48;

export interface Storage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Whether `a` replaces `b`. Equal revisions are settled the same way on both sides. */
function newer(a: Entry, b: Entry): boolean {
  if (a.rev !== b.rev) return a.rev > b.rev;
  if (isDeleted(a) !== isDeleted(b)) return isDeleted(a);
  return JSON.stringify(a) > JSON.stringify(b);
}

export class PersonaStore {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly storage: Storage | null) {
    this.reload();
  }

  /** Reads what is stored again, after something else changed it: the comparison with the friend's copy. */
  reload(): void {
    const storage = this.storage;
    this.entries.clear();
    let saved: unknown;
    try {
      saved = JSON.parse(storage?.getItem(PERSONAS_KEY) ?? '[]');
    } catch {
      saved = [];
    }
    for (const raw of Array.isArray(saved) ? saved : []) {
      const entry = readEntry(raw);
      if (entry) this.entries.set(entry.id, entry);
    }
  }

  list(): Persona[] {
    return [...this.entries.values()].filter((e): e is Persona => !isDeleted(e));
  }

  all(): Entry[] {
    return [...this.entries.values()];
  }

  get(id: string): Persona | null {
    const entry = this.entries.get(id);
    return entry && !isDeleted(entry) ? entry : null;
  }

  full(): boolean {
    return this.list().length >= MAX_PERSONAS;
  }

  /** An edit by this player: the next revision. Returns what is stored. */
  put(persona: Persona): Persona {
    const next = { ...persona, rev: (this.entries.get(persona.id)?.rev ?? 0) + 1 };
    this.entries.set(next.id, next);
    this.save();
    return next;
  }

  remove(id: string): Entry | null {
    const old = this.entries.get(id);
    if (!old) return null;
    const gone: Entry = { id, rev: old.rev + 1, deleted: true };
    this.entries.delete(id);
    this.entries.set(id, gone);
    this.save();
    return gone;
  }

  /** The other player's copy of one. True when it changed ours. */
  merge(entry: Entry): boolean {
    const mine = this.entries.get(entry.id);
    if (mine && !newer(entry, mine)) return false;
    if (!mine && !isDeleted(entry) && this.full()) return false;
    this.entries.set(entry.id, entry);
    this.save();
    return true;
  }

  private save(): void {
    const deleted = [...this.entries.values()].filter(isDeleted);
    for (const old of deleted.slice(0, Math.max(0, deleted.length - MAX_DELETED))) this.entries.delete(old.id);
    try {
      this.storage?.setItem(PERSONAS_KEY, JSON.stringify([...this.entries.values()]));
    } catch (err) {
      console.warn('[vr-lobby] the personas cannot be saved:', err);
    }
  }
}
