/**
 * Which of two copies of a shared thing is newer, and when neither is (docs/STORAGE.md §5): each field has a
 * version vector, a removal is for good, and two changes that did not see each other are kept as a conflict
 * until a player picks. No storage and no network here.
 */

/** How many times each replica (browser) has changed a field. */
export type Version = Record<string, number>;

export type Fields = Record<string, unknown>;

export interface FieldState {
  value: unknown;
  v: Version;
  /** The friend's value, where neither version saw the other: a conflict. */
  other?: { value: unknown; v: Version };
}

export interface Entry {
  /** Tells apart two things that had the same id one after the other. */
  born: string;
  /** The `born` of what was removed. It stays removed. */
  dead: string[];
  fields: Record<string, FieldState>;
}

/** A thing as it is now, in the module that owns it. */
export interface Item {
  born: string;
  fields: Fields;
}

/** As many removed incarnations of one id are remembered. */
const MAX_DEAD = 16;
/**
 * As many are kept of what was removed here until the two copies next meet. A game that is started over makes
 * its things anew each time, and until this page notices that the friend has gone every one is written down:
 * the one the friend still has must be among them, or their old copy counts as the newer one.
 */
const MAX_DEAD_APART = 64;

/** JSON with the keys in order, so that equal things read the same on both sides. */
export function canonical(value: unknown): string {
  if (value === undefined) return '';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v) || 'null').join(',')}]`;
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  return `{${entries
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    .join(',')}}`;
}

export const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

export const join = (a: Version, b: Version): Version => {
  const out = { ...a };
  for (const [replica, n] of Object.entries(b)) out[replica] = Math.max(out[replica] ?? 0, n);
  return out;
};

const covers = (a: Version, b: Version): boolean => Object.entries(b).every(([replica, n]) => (a[replica] ?? 0) >= n);

export const bump = (v: Version, me: string): Version => ({ ...v, [me]: (v[me] ?? 0) + 1 });

export const removed = (entry: Entry): boolean => entry.dead.includes(entry.born);

export const conflicts = (entry: Entry): string[] => (removed(entry) ? [] : Object.keys(entry.fields).filter((k) => entry.fields[k]!.other));

/**
 * The removals of both lists when the copies meet, the last of them where there are too many. Those of `keep` stay whatever their
 * place: the lists are kept sorted, not in the order of time, and a thing whose own removal was the one let go
 * would stand as there again, with nothing left of it.
 */
function withDead(dead: readonly string[], more: readonly string[], keep: readonly string[]): string[] {
  const all = [...new Set([...dead, ...more])];
  if (all.length <= MAX_DEAD) return all;
  const kept = all.filter((born) => keep.includes(born));
  return [...all.filter((born) => !keep.includes(born)).slice(-Math.max(0, MAX_DEAD - kept.length)), ...kept];
}

/** One more removal, made here. The latest are last; what stands in `keep` stays. */
function oneMore(dead: readonly string[], born: string, keep: string): string[] {
  const all = [...dead.filter((d) => d !== born), born];
  const spare = all.length - MAX_DEAD_APART;
  return spare > 0 ? all.filter((d, i) => i >= spare || d === keep) : all;
}

const fresh = (item: Item, dead: string[], me: string): Entry => ({
  born: item.born,
  dead,
  fields: Object.fromEntries(Object.entries(item.fields).map(([k, value]) => [k, { value, v: { [me]: 1 } }])),
});

/** Takes note of what was done here since it was last looked at. The same object when nothing was. */
export function observe(entry: Entry | undefined, item: Item, me: string): Entry {
  if (!entry) return fresh(item, [], me);
  // Another thing under the same id: the one before is gone.
  if (entry.born !== item.born) return fresh(item, oneMore(entry.dead, entry.born, entry.born), me);
  if (removed(entry)) return entry;
  let fields: Entry['fields'] | null = null;
  for (const key of new Set([...Object.keys(entry.fields), ...Object.keys(item.fields)])) {
    const before = entry.fields[key];
    const value = item.fields[key];
    if (before && same(before.value, value)) continue;
    if (!before && value === undefined) continue;
    fields ??= { ...entry.fields };
    fields[key] = { ...before, value, v: bump(before?.v ?? {}, me) };
  }
  return fields ? { ...entry, fields } : entry;
}

/**
 * The thing made as `born` was removed here, and nothing of that id is here now. The same object when that was
 * known. The one written down goes with it: a thing that came and went between two looks came after that one.
 */
export function bury(entry: Entry | undefined, born: string): Entry {
  if (entry?.dead.includes(born)) return entry;
  const before = entry && entry.born !== born ? oneMore(entry.dead, entry.born, born) : (entry?.dead ?? []);
  return { born, dead: oneMore(before, born, born), fields: {} };
}

/** A removed thing carries no fields, and two copies that agree read the same. */
function settled(entry: Entry): Entry {
  return removed(entry) ? { born: entry.born, dead: [...entry.dead].sort(), fields: {} } : { ...entry, dead: [...entry.dead].sort() };
}

/**
 * Which side stands where two changes did not see each other while the two players are in the room together:
 * there nobody is asked. Without it, as when the two meet, that is a conflict.
 */
export type Stands = 'mine' | 'theirs';

function mergeField(mine: FieldState | undefined, theirs: FieldState | undefined, stands?: Stands): FieldState {
  if (!theirs) return mine!;
  if (!mine) return { value: theirs.value, v: theirs.v };
  if (same(mine.value, theirs.value)) return { value: mine.value, v: join(mine.v, theirs.v) };
  const newer = covers(theirs.v, mine.v) && !covers(mine.v, theirs.v);
  if (newer) return { value: theirs.value, v: theirs.v };
  // They have not seen mine, and mine has seen theirs: theirs is old news.
  if (covers(mine.v, theirs.v) && !covers(theirs.v, mine.v)) return { value: mine.value, v: mine.v };
  // Both sides arrive at the same value and version, each from its own end. A conflict that waits for a pick stays one.
  if (stands && !mine.other) return { value: stands === 'mine' ? mine.value : theirs.value, v: join(mine.v, theirs.v) };
  return { value: mine.value, v: mine.v, other: { value: theirs.value, v: theirs.v } };
}

/** What this side holds after hearing what the other one holds. */
export function merge(mine: Entry | undefined, theirs: Entry, stands?: Stands): Entry {
  if (!mine) return settled({ born: theirs.born, dead: theirs.dead, fields: Object.fromEntries(Object.entries(theirs.fields).map(([k, f]) => [k, { value: f.value, v: f.v }])) });
  const dead = withDead(mine.dead, theirs.dead, [mine.born, theirs.born]);
  if (mine.born !== theirs.born) {
    const mineGone = dead.includes(mine.born);
    const theirsGone = dead.includes(theirs.born);
    // While the two are together the room is this side's, and it knows the thing as removed: what they say is there
    // is the one they were shown before it went. Taken over, it came back in the way of the next one made.
    if (stands === 'mine' && removed(mine) && !theirsGone) return settled({ born: theirs.born, dead: withDead(dead, [theirs.born], [mine.born, theirs.born]), fields: {} });
    if (mineGone && !theirsGone) return merge(undefined, { ...theirs, dead }, stands);
    if (theirsGone && !mineGone) return settled({ ...mine, dead });
    // Made apart under one id: compared like two copies of one thing, under the same `born` on both sides:
    // that of the side that stands, whose page is the one that makes and removes it.
  }
  const born = mine.born === theirs.born ? mine.born : stands ? (stands === 'mine' ? mine : theirs).born : [mine.born, theirs.born].sort()[0]!;
  const fields: Entry['fields'] = {};
  for (const key of new Set([...Object.keys(mine.fields), ...Object.keys(theirs.fields)])) fields[key] = mergeField(mine.fields[key], theirs.fields[key], stands);
  return settled({ born, dead, fields });
}

/** A player chose. The result is newer than both, so the other side takes it. */
export function pick(entry: Entry, field: string, side: 'mine' | 'theirs', me: string): Entry {
  const state = entry.fields[field];
  if (!state?.other) return entry;
  const value = side === 'mine' ? state.value : state.other.value;
  return { ...entry, fields: { ...entry.fields, [field]: { value, v: bump(join(state.v, state.other.v), me) } } };
}

export const valuesOf = (entry: Entry): Fields =>
  Object.fromEntries(Object.entries(entry.fields).filter(([, f]) => f.value !== undefined).map(([k, f]) => [k, f.value]));
