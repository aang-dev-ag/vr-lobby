/**
 * Pure and focused slot-lifecycle helpers for `slots.ts`: persistence records,
 * persona instance lookup/refresh/put-away, recovery candidates, and idle parking.
 */
import { ASSISTANT_ID, instanceName, type Bring, type PutAway, type StartWish } from '../../../persona/instances.ts';
import { putAwayRecord, stoodThere } from './comeback.ts';
import type { AcpRecord, Records } from './records.ts';
import type { LiveState } from './session.ts';
import { nameOf, personaOf, viewOf, type PersonaTalk, type Slot } from './slot.ts';

/** So many put-away instances of a persona are offered to be brought back. */
export const MAX_PUT_AWAY = 5;

export interface Replaceable {
  key: string;
  slot: Slot | undefined;
  record: AcpRecord | undefined;
}

/** Builds the persisted record for an active slot. */
export function buildRecord(
  slot: Slot,
  title: string,
  front: boolean,
  known: AcpRecord | undefined,
  live: LiveState | null,
): AcpRecord {
  const record: AcpRecord = {
    id: slot.acpId!,
    source: slot.source,
    archived: known?.archived ?? false,
    updated_ms: slot.updatedMs,
    prompted: slot.prompted,
    paused: slot.paused,
    interrupted: slot.interrupted,
    front,
    key: slot.key,
    nth: slot.nth,
    ...(slot.label !== undefined ? { label: slot.label } : {}),
    waiting: [...slot.waiting],
    ...(slot.place !== undefined ? { place: slot.place } : {}),
    ...(slot.player !== undefined ? { player: slot.player } : {}),
  };
  if (title) record.title = title;
  if (slot.persona) {
    const { id, version, recipe } = slot.persona;
    record.persona = { id, version, ...(recipe ? { recipe } : {}) };
    record.standing = true;
  }
  if (live) {
    record.live = live;
    record.handle_id = live.handle_id;
  }
  return record;
}

/**
 * The record an instance is taken up from: the one asked for; else the one that stood in the room when the page
 * was left and has not come back, which is the one meant; else the one put away last.
 */
export function keptRecord(
  records: Records,
  slots: readonly Slot[],
  source: string,
  talk: PersonaTalk,
  { instance, fresh }: StartWish,
): AcpRecord | undefined {
  if (fresh) return undefined;
  const own = records.personas().filter((r) => r.persona?.id === talk.id && r.source === source && !r.archived);
  // The Assistant is this page's own words: its conversation goes on although they have changed since.
  const sameVersion = (r: AcpRecord): boolean => r.persona?.version === talk.version;
  const goesOn = (r: AcpRecord): boolean => sameVersion(r) || talk.id === ASSISTANT_ID;
  if (instance !== undefined) return own.find((r) => r.key === instance && goesOn(r));
  const away = own.filter((r) => !slots.some((s) => s.acpId === r.id));
  const stood = away.filter((r) => stoodThere(r) && goesOn(r));
  // Of several, the one the player was with.
  return stood.find((r) => r.front) ?? stood[0] ?? away.find(sameVersion);
}

/**
 * Those of `instead` are put away for good: they stood in the room when the page was left, could not come back, and
 * another now stands in their place. Left marked as standing, they would come back beside it after the next reload.
 */
function putAwayInstead(records: Records, slots: readonly Slot[], instead: readonly string[] | undefined, taken: string | undefined): void {
  for (const key of instead ?? []) {
    if (key === taken || slots.some((s) => s.key === key)) continue;
    const record = records.personas().find((r) => r.key === key);
    if (record && stoodThere(record)) records.put(putAwayRecord(record), true);
  }
}

/** The record an instance is taken up from (`keptRecord`); those it stands in for are put away (`putAwayInstead`). */
export function takeUpRecord(records: Records, slots: readonly Slot[], source: string, talk: PersonaTalk, wish: StartWish): AcpRecord | undefined {
  const kept = keptRecord(records, slots, source, talk, wish);
  putAwayInstead(records, slots, wish.instead, kept?.key);
  return kept;
}

/** The instance a successor is to replace, in the room or put away. */
export function findReplaceable(records: Records, slots: readonly Slot[], talk: PersonaTalk, key: string): Replaceable {
  const there = slots.find((s) => s.key === key);
  const slot = there?.persona?.id === talk.id ? there : undefined;
  const record = records.personas().find((r) => r.key === key && r.persona?.id === talk.id);
  if (!slot && !record) throw new Error('that one cannot be refreshed');
  return { key, slot, record };
}

/** `slot` takes the name and place of the one it replaces, which is put away. */
export function applySuccession(
  deps: {
    records: Records;
    slots: readonly Slot[];
    getFront: () => string | null;
    setFront: (key: string | null) => void;
    closeSlot: (slot: Slot) => void;
    onSuccessor?: ((from: string, to: string, name: string, bring: Bring) => void) | undefined;
  },
  { key, slot: old, record }: Replaceable,
  slot: Slot,
  bring: Bring,
): void {
  const nth = old?.nth ?? record?.nth ?? 1;
  slot.place = old?.place ?? record?.place ?? `instance:${key}`;
  // Its own from now on, so that the two never stand on one spot, should it be brought back.
  const left = `instance:${key}:before`;
  if (old) {
    old.place = left;
    if (old.key === deps.getFront()) deps.setFront(null);
    deps.closeSlot(old);
  } else if (record) {
    deps.records.put({ ...record, place: left });
  }
  if (!deps.slots.some((s) => s !== slot && personaOf(s) === personaOf(slot) && s.nth === nth)) slot.nth = nth;
  deps.onSuccessor?.(key, slot.key, nameOf(slot), bring);
}

/** What was deleted: the conversations' keys, and the places nothing else stands on. */
export interface Forgotten {
  keys: string[];
  places: string[];
}

/** Deletes the instance of `only`, or every instance: those open are closed, and only a mark is left of each. */
export function forgetInstances(
  deps: {
    records: Records;
    slots: readonly Slot[];
    getFront: () => string | null;
    setFront: (key: string | null) => void;
    closeSlot: (slot: Slot) => void;
  },
  only?: string,
): Forgotten {
  const keys = new Set<string>();
  const places = new Set<string>();
  const gone = (key: string, place: string | undefined): void => {
    keys.add(key);
    places.add(place ?? `instance:${key}`);
  };
  for (const slot of [...deps.slots]) {
    if (only !== undefined && slot.key !== only) continue;
    gone(slot.key, slot.place);
    if (slot.key === deps.getFront()) deps.setFront(null);
    deps.closeSlot(slot);
  }
  for (const r of deps.records.kept()) {
    if (only !== undefined && r.key !== only) continue;
    if (r.key !== undefined) gone(r.key, r.place);
    deps.records.forget(r.id);
  }
  // A successor stands where its predecessor did, which stays its own.
  for (const s of deps.slots) places.delete(s.place ?? `instance:${s.key}`);
  for (const r of deps.records.kept()) if (r.key !== undefined) places.delete(r.place ?? `instance:${r.key}`);
  return { keys: [...keys], places: [...places] };
}

/** The instances of personas that are put away, newest first (bounded per persona). */
export function listPutAway(records: Records, slots: readonly Slot[]): PutAway[] {
  const many = new Map<string, number>();
  const out: PutAway[] = [];
  for (const r of records.personas()) {
    const recipe = r.persona?.recipe;
    if (!recipe || r.archived || r.key === undefined || slots.some((s) => s.key === r.key)) continue;
    // Put away, it is neither marked as standing nor has a process: with either it was in the room when the page
    // was left. Those are all told, whatever the others of their persona.
    const stood = stoodThere(r);
    const count = many.get(recipe.id) ?? 0;
    if (!stood && count >= MAX_PUT_AWAY) continue;
    if (!stood) many.set(recipe.id, count + 1);
    const ran = stood ? { live: true as const } : {};
    out.push({ instance: r.key, persona: recipe, name: r.label ?? instanceName(recipe.name, r.nth ?? 1), title: r.title ?? '', ...ran });
  }
  return out;
}

/**
 * A persona's instance takes another model and effort. They are kept for when its agent next starts; true where
 * the agent that runs took them, at once or, in a turn, when that has ended (session.ts `setConfig`), which one
 * that cannot change them does not.
 */
export async function retuneSlot(slot: Slot, pick: { model?: string | undefined; effort?: string | undefined }): Promise<boolean> {
  const before = slot.persona;
  if (!before) return false;
  slot.persona = { ...before, model: pick.model, effort: pick.effort };
  let now = true;
  for (const kind of ['model', 'effort'] as const) {
    const value = pick[kind];
    if (value === before[kind]) continue;
    // Back to its usual one is not something a running agent can be asked for.
    const done = value !== undefined && (await slot.session?.setConfig(kind, value)) === true;
    now &&= done;
  }
  return now;
}

/** `slot` where it is in the room, else the record of one that is put away. */
export function renameInstance(records: Records, slot: Slot | undefined, key: string, name: string): void {
  const record = records.personas().find((r) => r.key === key);
  const label = name === '' ? undefined : name;
  if (slot) {
    if (label === undefined) delete slot.label;
    else slot.label = label;
  }
  if (!record) return;
  const { label: _, ...rest } = record;
  records.put(label === undefined ? rest : { ...rest, label }, true);
}

/** The conversations of before there were only personas: what each ran on. */
export const plainSources = (records: Records): string[] => [...new Set(records.plain().filter((r) => r.prompted && !r.archived).map((r) => r.source))];

/** Makes those of `source` instances of a persona, which keeps what was said in them. */
export function adoptPlain(records: Records, source: string, persona: NonNullable<AcpRecord['persona']>): void {
  let nth = 0;
  for (const r of records.of(source).filter((r) => r.prompted && !r.archived).reverse()) {
    const { live: _live, front: _front, standing: _standing, ...kept } = r;
    records.put({ ...kept, persona, nth: ++nth, key: r.key ?? `was:${r.id}` }, true);
  }
}

/** Plain conversations whose live process outlived a reload and can be taken up again. */
export function recoverCandidates(
  records: Records,
  slots: readonly Slot[],
  running: readonly string[],
  reachable: (source: string) => boolean,
  maxSlots: number,
): AcpRecord[] {
  return records
    .plain()
    .filter((r) => !r.archived && reachable(r.source) && r.live && running.includes(r.live.handle_id) && !slots.some((s) => s.acpId === r.id))
    .slice(0, Math.max(0, maxSlots - slots.length));
}

/** Whether a background slot can safely release its process until selected again. */
export function isSafeToPark(slot: Slot, front: string | null, idleParkMs: number, now: number): boolean {
  const idle = slot.key !== front && now - Math.max(slot.activeAt, slot.usedAt) >= idleParkMs;
  // Ending the process of an agent that cannot load its session would lose the conversation.
  const safe = !slot.parked && !slot.paused && !slot.interrupted && !slot.launching && slot.waiting.length === 0;
  return idle && safe && viewOf(slot).status === 'idle' && slot.session?.canLoad === true;
}

/** Whether a newly returned preferred agent may replace whatever stood in for it. */
export function canReplaceActive(used: boolean, slots: readonly Slot[]): boolean {
  const atWork = (s: Slot): boolean => s.waiting.length > 0 || ['working', 'waiting-permission'].includes(viewOf(s).status);
  return !used && !slots.some((s) => !s.persona && atWork(s));
}
