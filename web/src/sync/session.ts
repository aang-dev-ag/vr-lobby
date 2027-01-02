/**
 * The two pages' comparison of what they share (docs/STORAGE.md §5): on meeting each sends what it holds,
 * takes what is newer, and answers with what the other lacks. Afterwards saved changes follow as they are
 * made. Only the meeting can find a conflict for a player to pick: once a kind has been compared, two
 * changes that crossed on the way are settled without asking, the host's standing. Messages go over the
 * control channel as `sync`, in chunks. No DOM here.
 */
import { createJoiner, MAX_MESSAGE_CHARS, pieces, type Chunk } from '../protocol/chunks.ts';
import type { Collection } from '../store/store.ts';
import { bury, canonical, conflicts, merge, observe, pick, removed, same, valuesOf, type Entry, type Item } from './ledger.ts';
import { readSyncMessage, type SyncMessage } from './messages.ts';
import type { Source } from './sources.ts';

/** Its own version number; the older side's is used (AGENTS.md). */
export const SYNC_PROTOCOL = 1;
const MAX_ENTRIES = 4096;
const SEND_AFTER_MS = 500;
/** As much of one message, which holds at most MAX_MESSAGE_CHARS with all that is around it; the rest goes in another. */
const MAX_STATE_CHARS = MAX_MESSAGE_CHARS / 2;

export interface SyncChunk extends Chunk {
  type: 'sync';
}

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
  const incoming = createJoiner();
  /** What the friend was last sent or said of each entry, so that only news goes. */
  const theirs = new Map<string, string>();
  /** By kind, the ids of what was changed here and is yet to be looked at. */
  const changed = new Map<string, Set<string>>();
  /** The keys in the ledger with something for a player to pick. */
  const disputed = new Set(opts.ledger.all().flatMap(([k, entry]) => (conflicts(entry).length > 0 ? [k] : [])));
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** While taking the friend's things in, the writes are not this player's changes. */
  let taking = false;
  /** The kinds compared since the two met: from then on they are together, and their changes are live. */
  const compared = new Set<string>();
  /** The two did not part: one of the pages was renewed by a live update. */
  let together = opts.together === true;
  let peerAudioZones = false;
  let peerAudioZonesMic = false;

  const key = (kind: string, id: string): string => `${kind}/${id}`;

  const send = (message: SyncMessage): void => {
    const text = JSON.stringify(message);
    if (text.length > MAX_MESSAGE_CHARS) {
      console.warn('[sync] too much to send at once');
      return;
    }
    const id = ++serial;
    const all = pieces(text);
    all.forEach((data, part) => opts.send({ type: 'sync', id, part, parts: all.length, data }));
  };

  /** Strips fields an N-1 peer would drop when reading saved room entities. */
  const wireEntry = (kind: string, entry: Entry): Entry => {
    const out = bare(entry);
    if (kind !== 'room' || !('audio_zone' in out.fields)) return out;
    if (!peerAudioZones) {
      delete out.fields.audio_zone;
    } else if (!peerAudioZonesMic) {
      const field = out.fields.audio_zone;
      if (field?.value && typeof field.value === 'object' && 'mute_mic' in field.value) {
        const stripped = { ...(field.value as Record<string, unknown>) };
        delete stripped.mute_mic;
        out.fields.audio_zone = { ...field, value: stripped };
      }
    }
    return out;
  };

  const note = (kind: string, id: string): void => {
    const ids = changed.get(kind);
    if (ids) ids.add(id);
    else changed.set(kind, new Set([id]));
  };

  /** In as many messages as it takes. A page from before takes each as news of its own. */
  const sendState = (kind: string, entries: Array<[string, Entry]>): void => {
    let part: Array<[string, Entry]> = [];
    let chars = 0;
    for (const [id, entry] of entries) {
      const sent = wireEntry(kind, entry);
      const told = canonical(sent);
      theirs.set(key(kind, id), told);
      if (part.length >= MAX_ENTRIES || (part.length > 0 && chars + told.length > MAX_STATE_CHARS)) {
        send({ t: 'state', kind, more: true, entries: Object.fromEntries(part) });
        part = [];
        chars = 0;
      }
      part.push([id, sent]);
      chars += told.length;
    }
    send({ t: 'state', kind, entries: Object.fromEntries(part) });
  };

  const entriesOf = (kind: string): Array<[string, Entry]> =>
    opts.ledger.all().flatMap(([k, entry]): Array<[string, Entry]> => (k.startsWith(`${kind}/`) ? [[k.slice(kind.length + 1), entry]] : []));

  const keep = (kind: string, id: string, entry: Entry): void => {
    const k = key(kind, id);
    if (!same(opts.ledger.get(k), entry)) opts.ledger.put(k, entry);
    if (conflicts(entry).length > 0) disputed.add(k);
    else disputed.delete(k);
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

  /** Writes down what was done here to one thing since last time; `found` is what its source has of it. */
  const refreshOne = (source: Source, id: string, found: Item | string | null): void => {
    const before = opts.ledger.get(key(source.kind, id));
    if (typeof found === 'string') return keep(source.kind, id, bury(before, found));
    if (!found) {
      // What is neither here nor removed here is in the ledger alone: from the friend, or from before.
      if (before) keep(source.kind, id, sound(source, id, before));
      return;
    }
    // Here, though that very one is known as removed, or as there with nothing left of it, which the friend
    // may know as removed: it was brought back by hand, and is a thing of its own.
    const lost = before && before.born === found.born && (removed(before) || source.hollow?.(id, valuesOf(before)) === true);
    const item = lost && !source.hollow?.(id, found.fields) ? (source.reborn?.(id) ?? found) : found;
    keep(source.kind, id, sound(source, id, observe(before, item, opts.replica)));
  };

  /** The same for everything of the kind, as when the two meet. */
  const refresh = (source: Source): void => {
    const { items, removed: gone } = source.read();
    for (const [id, found] of items) refreshOne(source, id, found);
    for (const [id, born] of gone) refreshOne(source, id, born);
    for (const [id] of entriesOf(source.kind)) if (!items.has(id) && !gone.has(id)) refreshOne(source, id, null);
  };

  const all = (): Conflict[] =>
    opts.sources.flatMap((source) =>
      [...disputed].flatMap((k) => {
        if (!k.startsWith(`${source.kind}/`)) return [];
        const id = k.slice(source.kind.length + 1);
        const entry = opts.ledger.get(k)!;
        return conflicts(entry).map((field) => ({
          kind: source.kind,
          id,
          field,
          label: source.label(id, valuesOf(entry)),
          mine: entry.fields[field]!.value,
          theirs: entry.fields[field]!.other!.value,
        }));
      }),
    );

  /** Gives a source what the ledger now says, where that differs from what it has. */
  const put = (source: Source, id: string, entry: Entry, picked: boolean, together = false): void => {
    const next = itemOf(entry);
    const found = source.readOne(id);
    const now = typeof found === 'string' ? null : found;
    if (next === null ? now === null && !picked : now !== null && now.born === next.born && same(now.fields, next.fields)) return;
    taking = true;
    try {
      source.write(id, next, picked, together);
    } finally {
      taking = false;
    }
  };

  const take = (source: Source, heard: Record<string, Entry | null>, more: boolean): void => {
    const live = opts.stands && (together || compared.has(source.kind));
    const stands = live ? (opts.stands!() ? 'mine' : 'theirs') : undefined;
    if (!more) compared.add(source.kind);
    const answer: Array<[string, Entry]> = [];
    for (const [id, remote] of Object.entries(heard).slice(0, MAX_ENTRIES)) {
      if (!remote) continue;
      refreshOne(source, id, source.readOne(id));
      const before = opts.ledger.get(key(source.kind, id));
      const next = sound(source, id, merge(before, remote, stands));
      keep(source.kind, id, next);
      put(source, id, next, false, stands !== undefined);
      const told = canonical(bare(remote));
      theirs.set(key(source.kind, id), told);
      // Only when something was learnt here that they may lack; else the two would answer for ever.
      const nextWire = canonical(wireEntry(source.kind, next));
      if (nextWire === told) continue;
      if (!before || nextWire !== canonical(wireEntry(source.kind, before))) answer.push([id, next]);
      // Goes with what is next changed here.
      else note(source.kind, id);
    }
    if (answer.length > 0) sendState(source.kind, answer);
    if (more) return;
    opts.onTaken?.(source.kind);
    opts.onConflicts?.(all());
  };

  const hello = (reply?: true): void =>
    send({
      t: 'hello',
      v: SYNC_PROTOCOL,
      kinds: [...sources.keys()],
      audio_zones: true,
      audio_zones_mic: true,
      ...(reply ? { reply } : opts.together ? { again: true as const } : {}),
    });

  const handle = (message: SyncMessage): void => {
    if (message.t === 'hello') {
      if (message.v < SYNC_PROTOCOL - 1) return;
      peerAudioZones = message.audio_zones === true;
      peerAudioZonesMic = message.audio_zones_mic === true;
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
    } else {
      const source = sources.get(message.kind);
      if (source) take(source, message.entries, message.more === true);
    }
  };

  /** Sends what changed here since the friend last heard of it. */
  const flush = (): void => {
    timer = undefined;
    for (const [kind, ids] of [...changed]) {
      changed.delete(kind);
      const source = sources.get(kind)!;
      const news: Array<[string, Entry]> = [];
      for (const id of ids) {
        refreshOne(source, id, source.readOne(id));
        const entry = opts.ledger.get(key(kind, id));
        if (entry && theirs.get(key(kind, id)) !== canonical(wireEntry(kind, entry))) news.push([id, entry]);
      }
      if (news.length > 0) sendState(kind, news);
    }
    opts.onConflicts?.(all());
  };

  const offs = opts.sources.map((source) =>
    source.subscribe((id) => {
      if (!open) return;
      // What taking the friend's things in wrote is looked at with the next change made here.
      note(source.kind, id);
      if (taking) return;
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
      const message = readSyncMessage(incoming.take(chunk));
      try {
        if (message) handle(message);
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
        put(source, id, next, true);
        sent.set(kind, [...(sent.get(kind) ?? []).filter(([other]) => other !== id), [id, next]]);
      }
      for (const [kind, entries] of sent) sendState(kind, entries);
      opts.onConflicts?.(all());
    },
    close(): void {
      for (const off of offs) off();
      clearTimeout(timer);
      incoming.clear();
      open = false;
    },
  };
}

export type Session = ReturnType<typeof createSession>;
