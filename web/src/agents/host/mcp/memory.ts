/**
 * The notes of each instance (docs/AGENT-LAYERS.md §6), in IndexedDB (the `memories` store) and not in the
 * agent's working folder, so they are the same for every agent. No instance reads another's. A refreshed
 * one is given a copy of its predecessor's, and, if the player wants, of what was said to it.
 */
import { WORLD_ID_PATTERN, WorldError } from '../../../world/types.ts';
import type { MinimalStorage, StoredMemory } from '../../../minimalBridge/contracts.ts';

export type MemoryNote = StoredMemory['notes'][number];
export type CarriedLine = NonNullable<StoredMemory['history']>[number];

export const MAX_NOTES = 40;
export const MAX_NOTE_CHARS = 4000;
export const MAX_NOTE_ABOUT_CHARS = 200;

export interface MemoryStore {
  notes(convo: string): readonly MemoryNote[];
  read(convo: string, note: string): MemoryNote;
  /** `owner`: what the instance is called, for its owner to find it by. */
  save(convo: string, owner: string, note: string, about: string, text: string): MemoryNote;
  remove(convo: string, note: string): void;
  history(convo: string): readonly CarriedLine[];
  /** For a successor: the notes of `from` where `notes`, and the lines given. */
  carry(from: string, to: string, owner: string, notes: boolean, history: readonly CarriedLine[]): void;
  /** Deletes all that is kept of an instance, or without one of every instance. */
  forget(convo?: string): void;
  /** Every instance that has notes. */
  all(): readonly StoredMemory[];
  onChange(listener: () => void): () => void;
  /** Settles when all that was changed is written. */
  flush(): Promise<void>;
}

export interface MemoryStoreOptions {
  storage: MinimalStorage;
  now?: () => number;
  /** A change could not be written; it stays in memory. */
  onError?: (error: unknown) => void;
}

export async function openMemoryStore({ storage, now = Date.now, onError }: MemoryStoreOptions): Promise<MemoryStore> {
  const byConvo = new Map<string, StoredMemory>();
  for (const stored of await storage.list('memories')) byConvo.set(stored.convo, stored);
  const listeners = new Set<() => void>();
  let writing: Promise<void> = Promise.resolve();

  const write = (memory: StoredMemory): void => {
    const empty = memory.notes.length === 0 && !memory.history?.length;
    if (empty) byConvo.delete(memory.convo);
    else byConvo.set(memory.convo, memory);
    const copy = structuredClone(memory);
    writing = writing
      .then(() => (empty ? storage.delete('memories', copy.convo) : storage.put('memories', copy.convo, copy)))
      .catch((error: unknown) => onError?.(error));
    for (const listener of listeners) listener();
  };
  const of = (convo: string): StoredMemory => byConvo.get(convo) ?? { convo, name: '', notes: [] };
  const checkName = (note: string): string => {
    if (!WORLD_ID_PATTERN.test(note)) throw new WorldError('invalid', "a note's name is lower-case letters, digits, - and _, at most 48");
    return note;
  };
  const find = (convo: string, note: string): MemoryNote => {
    const found = of(convo).notes.find((n) => n.name === checkName(note));
    if (!found) throw new WorldError('not_found', `you have no note "${note}". memory_list says which you have`);
    return found;
  };

  return {
    notes: (convo) => of(convo).notes,
    read: find,
    save(convo, owner, note, about, text) {
      checkName(note);
      const line = about.trim();
      if (!line || about.length > MAX_NOTE_ABOUT_CHARS || /[\r\n]/.test(about)) {
        throw new WorldError('invalid', `about is one line of at most ${MAX_NOTE_ABOUT_CHARS} characters: what the note is for`);
      }
      if (!text.trim()) throw new WorldError('invalid', 'a note needs text; memory_remove takes one away');
      if (text.length > MAX_NOTE_CHARS) throw new WorldError('limit', `a note is at most ${MAX_NOTE_CHARS} characters: keep what matters, or split it`);
      const memory = of(convo);
      const others = memory.notes.filter((n) => n.name !== note);
      if (others.length >= MAX_NOTES) throw new WorldError('limit', `at most ${MAX_NOTES} notes are kept: take one away with memory_remove`);
      const kept = { name: note, about: line, text, updated_ms: now() };
      write({ ...memory, name: owner, notes: [...others, kept].sort((a, b) => (a.name < b.name ? -1 : 1)) });
      return kept;
    },
    remove(convo, note) {
      find(convo, note);
      const memory = of(convo);
      write({ ...memory, notes: memory.notes.filter((n) => n.name !== note) });
    },
    history: (convo) => of(convo).history ?? [],
    carry(from, to, owner, notes, history) {
      const kept = notes ? of(from).notes : [];
      if (kept.length === 0 && history.length === 0) return;
      write({ convo: to, name: owner, notes: structuredClone(kept), ...(history.length > 0 ? { history: [...history] } : {}) });
    },
    forget(convo) {
      for (const key of convo === undefined ? [...byConvo.keys()] : [convo]) {
        if (byConvo.has(key)) write({ convo: key, name: '', notes: [] });
      }
    },
    all: () => [...byConvo.values()].filter((m) => m.notes.length > 0),
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    flush: () => writing,
  };
}
