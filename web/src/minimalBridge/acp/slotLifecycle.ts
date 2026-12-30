/**
 * Pure and focused slot-lifecycle helpers for `slots.ts`: persistence records,
 * persona instance lookup/refresh/put-away, recovery candidates, and idle parking.
 */
import { ASSISTANT_ID, instanceName, type Bring, type PutAway, type StartWish } from '../../persona/instances.ts';
import type { AcpRecord, Records } from './records.ts';
import type { LiveState } from './session.ts';
import { nameOf, viewOf, type PersonaTalk, type Slot, type Standing } from './slot.ts';

/** So many put-away instances of a persona are offered to be brought back. */
export const MAX_PUT_AWAY = 9;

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
    waiting: [...slot.waiting],
    ...(slot.place !== undefined ? { place: slot.place } : {}),
  };
  if (title) record.title = title;
  const { id, version, recipe } = slot.persona;
  record.persona = { id, version, ...(recipe ? { recipe } : {}) };
  record.standing = true;
  if (live) {
    record.live = live;
    record.handle_id = live.handle_id;
  }
  return record;
}

/** The record an instance is taken up from: the one asked for, or the one put away last. */
export function keptRecord(
  records: Records,
  slots: readonly Slot[],
  source: string,
  talk: PersonaTalk,
  { instance, fresh }: StartWish,
): AcpRecord | undefined {
  if (fresh) return undefined;
  return records
    .personas()
    .find(
      (r) =>
        r.persona?.id === talk.id &&
        // The Assistant is the page's own: what it was told may have changed since, and it goes on all the same.
        (r.persona.version === talk.version || (talk.id === ASSISTANT_ID && instance !== undefined)) &&
        r.source === source &&
        !r.archived &&
        (instance === undefined ? !slots.some((s) => s.acpId === r.id) : r.key === instance),
    );
}

/** The instance a successor is to replace, in the room or put away. */
export function findReplaceable(records: Records, slots: readonly Slot[], talk: PersonaTalk, key: string): Replaceable {
  const there = slots.find((s) => s.key === key);
  const slot = there?.persona.id === talk.id ? there : undefined;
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
  if (!deps.slots.some((s) => s !== slot && s.persona.id === slot.persona.id && s.nth === nth)) slot.nth = nth;
  deps.onSuccessor?.(key, slot.key, nameOf(slot), bring);
}

/** The instances of personas that are put away, newest first (bounded per persona). */
export function listPutAway(records: Records, slots: readonly Slot[]): PutAway[] {
  const many = new Map<string, number>();
  const out: PutAway[] = [];
  for (const r of records.personas()) {
    const recipe = r.persona?.recipe;
    if (!recipe || r.archived || r.key === undefined || slots.some((s) => s.key === r.key)) continue;
    const count = many.get(recipe.id) ?? 0;
    if (count >= MAX_PUT_AWAY) continue;
    many.set(recipe.id, count + 1);
    out.push({ instance: r.key, persona: recipe, name: instanceName(recipe.name, r.nth ?? 1), title: r.title ?? '' });
  }
  return out;
}

/** Which of two conversations was made first is told by the number in their keys. */
export const made = (key = ''): number => Number(key.slice(1)) || 0;

/**
 * The instances that stood in the room when the page was left, and whose agent can be reached. In the order they
 * were made, so that they stand again in the order they were listed, each where it was.
 */
export function standingRecords(records: Records, slots: readonly Slot[], reachable: (source: string) => boolean): Standing[] {
  return records.personas().sort((a, b) => made(a.key) - made(b.key)).flatMap((r): Standing[] => {
    const recipe = r.persona?.recipe;
    // `live` alone: written by a page from before `standing` was.
    const stood = r.standing === true || r.live !== undefined;
    if (!stood || !recipe || r.archived || r.key === undefined || !reachable(r.source) || slots.some((s) => s.acpId === r.id)) return [];
    return [{ key: r.key, recipe, front: r.front === true }];
  });
}

/** Whether a background slot can safely release its process until selected again. */
export function isSafeToPark(slot: Slot, front: string | null, idleParkMs: number, now: number): boolean {
  const idle = slot.key !== front && now - Math.max(slot.activeAt, slot.usedAt) >= idleParkMs;
  // Ending the process of an agent that cannot load its session would lose the conversation.
  const safe = !slot.parked && !slot.paused && !slot.interrupted && !slot.launching && slot.waiting.length === 0;
  return idle && safe && viewOf(slot).status === 'idle' && slot.session?.canLoad === true;
}
