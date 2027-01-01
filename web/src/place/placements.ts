/**
 * Where the players have put the things in the room. Each side keeps the whole record in its browser and sends
 * it to the other; of two entries for one thing, the later one counts. No three.js here.
 */
import { PLACEMENT_KEY_PATTERN, type PlacementItem } from '../protocol/controlMessages.ts';
import type { Vec3Tuple } from '../protocol/packets.ts';

export const PLACEMENTS_KEY = 'vr-lobby.placements';
/** The most that is remembered; the longest untouched go first. */
export const MAX_PLACEMENTS = 256;
/** Things stay where the players can walk to them: ±this across the floor, and this high at most. */
export const PLACE_REACH_M = 8;
export const PLACE_MAX_HEIGHT_M = 4;

export function clampPlace([x, y, z]: Readonly<Vec3Tuple>): Vec3Tuple {
  const clamp = (v: number, min: number, max: number): number => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : 0);
  return [clamp(x, -PLACE_REACH_M, PLACE_REACH_M), clamp(y, 0, PLACE_MAX_HEIGHT_M), clamp(z, -PLACE_REACH_M, PLACE_REACH_M)];
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;

export class PlacementBook {
  private readonly items = new Map<string, PlacementItem>();

  constructor(private readonly storage: Store | null = null) {
    try {
      const saved: unknown = JSON.parse(storage?.getItem(PLACEMENTS_KEY) ?? '[]');
      if (Array.isArray(saved)) for (const item of saved) if (isItem(item)) this.items.set(item.key, item);
    } catch {
      // Unreadable: start with the room as it is built.
    }
  }

  /** The entry for `key`, unless it was never moved or has been put back. */
  get(key: string): (PlacementItem & { pos: Vec3Tuple }) | null {
    const item = this.items.get(key);
    return item?.pos ? (item as PlacementItem & { pos: Vec3Tuple }) : null;
  }

  all(): PlacementItem[] {
    return [...this.items.values()];
  }

  /** A player here put `key` at `pos` (null: back where it was built). Returns the entry to send. */
  set(key: string, pos: Readonly<Vec3Tuple> | null, yaw: number, from?: Readonly<Vec3Tuple>, now = Date.now()): PlacementItem {
    const before = this.items.get(key);
    const origin = from ?? before?.from;
    const item: PlacementItem = {
      key,
      // Later than what it replaces, also when the other side's clock runs ahead.
      at: Math.max(now, (before?.at ?? 0) + 1),
      pos: pos ? clampPlace(pos) : null,
      yaw: Math.atan2(Math.sin(yaw), Math.cos(yaw)),
      ...(origin ? { from: [...origin] as Vec3Tuple } : {}),
    };
    this.items.set(key, item);
    this.save();
    return item;
  }

  /** Takes in the other side's entries. True when any was news. */
  merge(items: readonly PlacementItem[]): boolean {
    let changed = false;
    for (const item of items) {
      const before = this.items.get(item.key);
      if (before && before.at >= item.at) continue;
      this.items.set(item.key, { ...item, pos: item.pos ? clampPlace(item.pos) : null });
      changed = true;
    }
    if (changed) this.save();
    return changed;
  }

  private save(): void {
    if (this.items.size > MAX_PLACEMENTS) {
      const oldest = this.all().sort((a, b) => a.at - b.at);
      for (const item of oldest.slice(0, this.items.size - MAX_PLACEMENTS)) this.items.delete(item.key);
    }
    try {
      this.storage?.setItem(PLACEMENTS_KEY, JSON.stringify(this.all()));
    } catch {
      // Private browsing or full: remembered until the page closes.
    }
  }
}

function isItem(v: unknown): v is PlacementItem {
  if (!v || typeof v !== 'object') return false;
  const { key, at, pos, yaw } = v as Partial<PlacementItem>;
  return (
    typeof key === 'string' &&
    PLACEMENT_KEY_PATTERN.test(key) &&
    Number.isFinite(at) &&
    Number.isFinite(yaw) &&
    (pos === null || (Array.isArray(pos) && pos.length === 3 && pos.every(Number.isFinite)))
  );
}
