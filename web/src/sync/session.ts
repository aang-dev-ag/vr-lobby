/**
 * The two pages' comparison of what they share (docs/STORAGE.md §5): on meeting each sends what it holds,
 * takes what is newer, and answers with what the other lacks. Afterwards saved changes follow as they are
 * made. Only the meeting can find a conflict for a player to pick: once a kind has been compared, two
 * changes that crossed on the way are settled without asking, the host's standing. Messages go over the
 * control channel as `sync`, in chunks. No DOM here.
 */
import { PERSONA_CHUNK_CHARS } from '../protocol/controlMessages.ts';
import type { Collection } from '../store/store.ts';
import { bury, canonical, conflicts, merge, observe, pick, removed, same, valuesOf, type Entry, type Item } from './ledger.ts';
import type { Source } from './sources.ts';

/** Its own version number; the older side's is used (AGENTS.md). */
export const SYNC_PROTOCOL = 1;
const MAX_MESSAGE_CHARS = 8 * 1024 * 1024;
const MAX_PARTS = Math.ceil(MAX_MESSAGE_CHARS / PERSONA_CHUNK_CHARS);
const MAX_ENTRIES = 4096;
const SEND_AFTER_MS = 500;

export interface SyncChunk {
  type: 'sync';
  id: number;
  part: number;
  parts: number;
  data: string;
}

/** `again`: sent by a build that took over the page while the two were together, which is no new meeting. */
type Message = { t: 'hello'; v: number; kinds: string[]; reply?: true; again?: true } | { t: 'state'; kind: string; entries: Record<string, Entry> };

export interface Conflict {
  kind: string;
  id: string;
  field: string;
  label: string;
  mine: unknown;
  theirs: unknown;
}

export interface SessionOptions {
  sources: readonly Source[];
  /** What has been compared before, by `kind/id`. */
  ledger: Collection<Entry>;
  replica: string;
  send: (chunk: SyncChunk) => void;
  /**
   * Whether this side's value stands where two changes crossed while the two are together: the host's does,
   * as in the live room. The two pages must answer differently. Without it every such crossing is a conflict.
   */
  stands?: () => boolean;
  /** This build took over the page while the friend was there: they were not apart, so nothing is asked. */
  together?: boolean;
  /** The friend speaks this too, and shares these kinds. */
  onPeer?: (kinds: readonly string[]) => void;
  /** What the friend holds of `kind` has been taken in. */
  onTaken?: (kind: string) => void;
  /** An entry of `kind` said a thing is there and held nothing of it; it now counts as removed. */
  onHollow?: (kind: string, id: string) => void;
  onConflicts?: (all: Conflict[]) => void;
}

const isVersion = (v: unknown): boolean => !!v && typeof v === 'object' && Object.values(v).every((n) => Number.isSafeInteger(n) && (n as number) >= 0);

/** An entry of the friend's, or null. Its values are checked by whoever takes them. */
function readRemote(value: unknown): Entry | null {
  const e = value as Entry;
  if (!e || typeof e.born !== 'string' || !Array.isArray(e.dead) || !e.dead.every((d) => typeof d === 'string') || !e.fields || typeof e.fields !== 'object') return null;
  if (!Object.values(e.fields).every((f) => !!f && isVersion(f.v))) return null;
  return { born: e.born, dead: e.dead, fields: Object.fromEntries(Object.entries(e.fields).map(([k, f]) => [k, { value: f.value, v: f.v }])) };
}

/** What goes over the wire: without the other side's values, which it has. */
const bare = (entry: Entry): Entry => ({
  born: entry.born,
  dead: entry.dead,
  fields: Object.fromEntries(Object.entries(entry.fields).map(([k, f]) => [k, { value: f.value, v: f.v }])),
});

const itemOf = (entry: Entry): Item | null => (removed(entry) ? null : { born: entry.born, fields: valuesOf(entry) });

export function createSession(opts: SessionOptions) {
  const sources = new Map(opts.sources.map((s) => [s.kind, s]));
  let open = false;
  /** The friend's page of the moment has been sent all of ours. */
  let sentAll = false;
  let serial = 0;
  const pending = new Map<number, { parts: string[]; got: number; size: number }>();
  /** What the friend was last sent or said of each entry, so that only news goes. */
  const theirs = new Map<string, string>();
  const changedKinds = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** While taking the friend's things in, the writes are not this player's changes. */
  let taking = false;
  /** The kinds compared since the two met: from then on they are together, and their changes are live. */
  const compared = new Set<string>();
  /** The two did not part: one of the pages was renewed by a live update. */
  let together = opts.together === true;

  const key = (kind: string, id: string): string => `${kind}/${id}`;

  const send = (message: Message): void => {
    const text = JSON.stringify(message);
    if (text.length > MAX_MESSAGE_CHARS) {
      console.warn('[sync] too much to send at once');
      return;
    }
    const id = ++serial;
    const parts = Math.max(1, Math.ceil(text.length / PERSONA_CHUNK_CHARS));
    for (let part = 0; part < parts; part++) {
      opts.send({ type: 'sync', id, part, parts, data: text.slice(part * PERSONA_CHUNK_CHARS, (part + 1) * PERSONA_CHUNK_CHARS) });
    }
  };

  const sendState = (kind: string, entries: Array<[string, Entry]>): void => {
    for (const [id, entry] of entries) theirs.set(key(kind, id), canonical(bare(entry)));
    send({ t: 'state', kind, entries: Object.fromEntries(entries.map(([id, e]) => [id, bare(e)])) });
  };

  const entriesOf = (kind: string): Array<[string, Entry]> =>
    opts.ledger.all().flatMap(([k, entry]): Array<[string, Entry]> => (k.startsWith(`${kind}/`) ? [[k.slice(kind.length + 1), entry]] : []));

  const keep = (kind: string, id: string, entry: Entry): void => {
    if (!same(opts.ledger.get(key(kind, id)), entry)) opts.ledger.put(key(kind, id), entry);
  };

  /**
   * An entry that says a thing is there and holds nothing of it is what is left of one that lost its fields
   * (sync/ledger.ts, before 2fb87ff). It counts as removed, which the friend's side is told like any removal:
   * handed on as it is, it would be made into an empty thing over there.
   */
  const sound = (source: Source, id: string, entry: Entry): Entry => {
    if (removed(entry) || !source.hollow?.(id, valuesOf(entry))) return entry;
    opts.onHollow?.(source.kind, id);
    return bury(entry, entry.born);
  };

  /** Writes down what was done here since last time. */
  const refresh = (source: Source): void => {
    const { items, removed: gone } = source.read();
    for (const [id, found] of items) {
      const before = opts.ledger.get(key(source.kind, id));
      // Here, though that very one is known as removed, or as there with nothing left of it, which the friend
      // may know as removed: it was brought back by hand, and is a thing of its own.
      const lost = before && before.born === found.born && (removed(before) || source.hollow?.(id, valuesOf(before)) === true);
      const item = lost && !source.hollow?.(id, found.fields) ? (source.reborn?.(id) ?? found) : found;
      keep(source.kind, id, sound(source, id, observe(before, item, opts.replica)));
    }
    for (const [id, born] of gone) keep(source.kind, id, bury(opts.ledger.get(key(source.kind, id)), born));
    // What is neither here nor removed here is in the ledger alone: from the friend, or from before.
    for (const [id, entry] of entriesOf(source.kind)) if (!items.has(id) && !gone.has(id)) keep(source.kind, id, sound(source, id, entry));
  };

  const all = (): Conflict[] =>
    opts.sources.flatMap((source) =>
      entriesOf(source.kind).flatMap(([id, entry]) =>
        conflicts(entry).map((field) => ({
          kind: source.kind,
          id,
          field,
          label: source.label(id, valuesOf(entry)),
          mine: entry.fields[field]!.value,
          theirs: entry.fields[field]!.other!.value,
        })),
      ),
    );

  /** Gives a source what the ledger now says, where that differs from what it has. */
  const put = (source: Source, id: string, entry: Entry, items: Map<string, Item>, picked: boolean, together = false): void => {
    const next = itemOf(entry);
    const now = items.get(id) ?? null;
    if (next === null ? now === null && !picked : now !== null && now.born === next.born && same(now.fields, next.fields)) return;
    taking = true;
    try {
      source.write(id, next, picked, together);
    } finally {
      taking = false;
    }
  };

  const take = (source: Source, heard: Record<string, unknown>): void => {
    const live = opts.stands && (together || compared.has(source.kind));
    const stands = live ? (opts.stands!() ? 'mine' : 'theirs') : undefined;
    compared.add(source.kind);
    refresh(source);
    const { items } = source.read();
    const answer: Array<[string, Entry]> = [];
    for (const [id, raw] of Object.entries(heard).slice(0, MAX_ENTRIES)) {
      const remote = readRemote(raw);
      if (!remote) continue;
      const before = opts.ledger.get(key(source.kind, id));
      const next = sound(source, id, merge(before, remote, stands));
      keep(source.kind, id, next);
      put(source, id, next, items, false, stands !== undefined);
      const told = canonical(bare(remote));
      theirs.set(key(source.kind, id), told);
      // Only when something was learnt here that they may lack; else the two would answer for ever.
      if (canonical(bare(next)) !== told && (!before || canonical(bare(next)) !== canonical(bare(before)))) answer.push([id, next]);
    }
    if (answer.length > 0) sendState(source.kind, answer);
    opts.onTaken?.(source.kind);
    opts.onConflicts?.(all());
  };

  const hello = (reply?: true): void =>
    send({ t: 'hello', v: SYNC_PROTOCOL, kinds: [...sources.keys()], ...(reply ? { reply } : opts.together ? { again: true as const } : {}) });

  const handle = (message: Message): void => {
    if (message.t === 'hello') {
      if (!(message.v >= SYNC_PROTOCOL - 1) || !Array.isArray(message.kinds)) return;
      open = true;
      // They may have come first, or renewed their page: then ours goes again, all of it.
      if (!message.reply) {
        hello(true);
        sentAll = false;
        // A page that was reloaded has been away; one that a live update renewed has not.
        together = message.again === true;
        compared.clear();
      }
      opts.onPeer?.(message.kinds);
      if (sentAll) return;
      sentAll = true;
      theirs.clear();
      for (const source of sources.values()) {
        if (!message.kinds.includes(source.kind)) continue;
        refresh(source);
        const mine = entriesOf(source.kind);
        sendState(source.kind, mine);
      }
    } else if (message.t === 'state' && message.entries && typeof message.entries === 'object') {
      const source = sources.get(message.kind);
      if (source) take(source, message.entries);
    }
  };

  /** Sends what changed here since the friend last heard of it. */
  const flush = (): void => {
    timer = undefined;
    for (const kind of changedKinds) {
      const source = sources.get(kind)!;
      refresh(source);
      const news = entriesOf(kind).filter(([id, e]) => theirs.get(key(kind, id)) !== canonical(bare(e)));
      if (news.length > 0) sendState(kind, news);
    }
    changedKinds.clear();
    opts.onConflicts?.(all());
  };

  const offs = opts.sources.map((source) =>
    source.subscribe(() => {
      if (taking || !open) return;
      changedKinds.add(source.kind);
      timer ??= setTimeout(flush, SEND_AFTER_MS);
    }),
  );

  return {
    /** The control channel is up. */
    start(): void {
      if (open) return;
      open = true;
      hello();
    },
    receive(chunk: SyncChunk): void {
      if (chunk.parts > MAX_PARTS) return;
      let message = pending.get(chunk.id);
      if (!message) pending.set(chunk.id, (message = { parts: new Array<string>(chunk.parts).fill(''), got: 0, size: 0 }));
      message.parts[chunk.part] = chunk.data;
      message.size += chunk.data.length;
      if (++message.got < chunk.parts && message.size <= MAX_MESSAGE_CHARS) return;
      pending.delete(chunk.id);
      if (message.got < chunk.parts) return;
      try {
        handle(JSON.parse(message.parts.join('')) as Message);
      } catch (err) {
        console.warn('[sync] dropped a message from the friend:', err);
      }
    },
    flush,
    conflicts: all,
    /** A player of this page chose a side; it counts for both. */
    resolve(chosen: ReadonlyArray<Pick<Conflict, 'kind' | 'id' | 'field'>>, side: 'mine' | 'theirs'): void {
      const sent = new Map<string, Array<[string, Entry]>>();
      for (const { kind, id, field } of chosen) {
        const source = sources.get(kind);
        const before = source && opts.ledger.get(key(kind, id));
        if (!source || !before) continue;
        const next = pick(before, field, side, opts.replica);
        keep(kind, id, next);
        put(source, id, next, source.read().items, true);
        sent.set(kind, [...(sent.get(kind) ?? []).filter(([other]) => other !== id), [id, next]]);
      }
      for (const [kind, entries] of sent) sendState(kind, entries);
      opts.onConflicts?.(all());
    },
    close(): void {
      for (const off of offs) off();
      clearTimeout(timer);
      pending.clear();
      open = false;
    },
  };
}

export type Session = ReturnType<typeof createSession>;
