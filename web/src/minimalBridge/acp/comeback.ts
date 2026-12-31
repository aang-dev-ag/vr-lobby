/**
 * What stood in the room when the page was left, while it comes back. The page asks for each instance again
 * (persona/controller.ts) and the answers come in any order: this keeps them listed as they were and puts the one
 * that had the front in front again. What the player says meanwhile waits for that one.
 */
import type { AcpRecord, Records } from './records.ts';

/** So long what is said waits for the one that had the front; it may not be able to come back at all. */
export const COMEBACK_WAIT_MS = 10_000;

/** Which of two instances was made first is told by the number in their keys. */
export const made = (key = ''): number => Number(key.slice(1)) || 0;

export class Comeback {
  /** Those that stood in the room. */
  private stood = new Set<string>();
  /** The one that had the front and has not taken it again. */
  private awaited: string | null = null;
  private waiting: Promise<void> | null = null;
  private resolve: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly records: Records) {}

  /** From what is kept, once it is read. */
  expect(): void {
    const all = this.records.personas().filter((r) => !r.archived && r.key !== undefined && stoodThere(r));
    const over = leftovers(all);
    for (const record of over) this.records.put(putAwayRecord(record), true);
    const stood = all.filter((r) => !over.includes(r));
    this.stood = new Set(stood.map((r) => r.key!));
    // The last changed first: a page from before this wrote the front late, and may have left two.
    this.awaited = stood.find((r) => r.front)?.key ?? null;
    if (this.awaited === null) return;
    this.waiting = new Promise((done) => (this.resolve = done));
    this.timer = setTimeout(() => this.arrived(), COMEBACK_WAIT_MS);
  }

  /** Resolves when the one that had the front is there, or is no longer waited for; null when none is. */
  get returning(): Promise<void> | null {
    return this.waiting;
  }

  /** Whether the front is still another's to take: then whoever stands in for it is not written down as front. */
  get pending(): boolean {
    return this.awaited !== null;
  }

  awaits(key: string | undefined): boolean {
    return key !== undefined && key === this.awaited;
  }

  /** It takes the front again. */
  taken(): void {
    this.awaited = null;
  }

  /** It runs again, or will not. */
  arrived(): void {
    clearTimeout(this.timer);
    this.waiting = null;
    this.resolve?.();
    this.resolve = null;
  }

  /** The player turned somewhere else: the one awaited does not take the front from there. */
  giveUp(): void {
    const record = this.awaited === null ? undefined : this.records.personas().find((r) => r.key === this.awaited);
    if (record) this.records.put({ ...record, front: false }, true);
    this.awaited = null;
    this.arrived();
  }

  /** Where among `listed` the one of `key` goes: those that stood before are listed as they were. */
  placeIn(listed: readonly { key: string }[], key: string): number {
    const later = this.stood.has(key) ? listed.findIndex((s) => this.stood.has(s.key) && made(s.key) > made(key)) : -1;
    return later < 0 ? listed.length : later;
  }

  /** It was put away: it is not one that stood there any more. */
  left(key: string): void {
    this.stood.delete(key);
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}

/** As it is kept once it is put away: it does not stand in the room, and has no process to go on with. */
export function putAwayRecord(record: AcpRecord): AcpRecord {
  const { live: _live, front: _front, standing: _standing, ...kept } = record;
  return kept;
}

/**
 * Those that are marked as standing and cannot have stood there. Instances of one persona that stand in the room
 * together have a number each ("Scout", "Scout 2"), which is written with the mark. Two of one number are what a
 * page from before left: one could not come back after a reload, another was started in its place, and the first
 * stayed marked, so both came back the next time. The one made last is the one that was in the room; the others
 * are put away, where they can be brought back from.
 */
export function leftovers(stood: readonly AcpRecord[]): AcpRecord[] {
  const kept = new Map<string, AcpRecord>();
  const over: AcpRecord[] = [];
  for (const record of stood) {
    const which = `${record.persona?.id ?? ''}\u0000${record.nth ?? 1}`;
    const other = kept.get(which);
    if (other === undefined || made(record.key) > made(other.key)) {
      if (other) over.push(other);
      kept.set(which, record);
    } else {
      over.push(record);
    }
  }
  return over;
}

/** `live` alone is what a page from before `standing` wrote. */
export const stoodThere = (record: AcpRecord): boolean => record.standing === true || record.live !== undefined;
