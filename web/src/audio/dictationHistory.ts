/**
 * Persistent history of everything the player dictated: single-line entries, deduplicated by exact
 * text (re-dictating bumps the item to the top), capped at `MAX_HISTORY`, with static `HH:MM`
 * timestamps so the wrist menu never ticks idly.
 */
import { cleanDictation } from './dictation.ts';

export const MAX_HISTORY = 50;

export interface DictationEntry {
  readonly id: string;
  readonly text: string;
  readonly where: string;
  readonly at: string;
}

const VALID_ID = /^[A-Za-z0-9_-]{1,32}$/;

const cleanMeta = (raw: unknown, max: number, fallback: string): string => {
  if (typeof raw !== 'string') return fallback;
  const line = raw.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  return line ? Array.from(line).slice(0, max).join('') : fallback;
};

/** Zero-padded 24-hour local `HH:MM`. */
export function formatClock(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** Reads stored history tolerantly: invalid entries, colon-ids, empty texts and duplicates are dropped. */
export function readDictationHistory(raw: string): DictationEntry[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: DictationEntry[] = [];
  const ids = new Set<string>();
  const texts = new Set<string>();
  for (const item of parsed) {
    if (out.length >= MAX_HISTORY) break;
    if (typeof item !== 'object' || item === null) continue;
    const rawItem = item as Record<string, unknown>;
    if (typeof rawItem.id !== 'string' || !VALID_ID.test(rawItem.id) || ids.has(rawItem.id)) continue;
    if (typeof rawItem.text !== 'string') continue;
    const text = cleanDictation(rawItem.text);
    if (!text || texts.has(text)) continue;
    ids.add(rawItem.id);
    texts.add(text);
    out.push({
      id: rawItem.id,
      text,
      where: cleanMeta(rawItem.where, 60, 'dictation'),
      at: cleanMeta(rawItem.at, 16, ''),
    });
  }
  return out;
}

export function createDictationHistory(
  stored: string,
  store: (value: string) => void,
  now: () => Date = () => new Date(),
) {
  let items: readonly DictationEntry[] = readDictationHistory(stored);
  let seq = 0;

  const nextId = (stamp: Date): string => {
    const taken = new Set(items.map((e) => e.id));
    let id = '';
    do {
      id = `h${stamp.getTime().toString(36)}_${++seq}`;
    } while (taken.has(id));
    return id;
  };

  const persist = (): void => {
    store(JSON.stringify(items));
  };

  return {
    record(rawText: string, where: string): DictationEntry | null {
      const text = cleanDictation(rawText);
      if (!text) return null;
      const stamp = now();
      const entry: DictationEntry = {
        id: nextId(stamp),
        text,
        where: cleanMeta(where, 60, 'dictation'),
        at: formatClock(stamp),
      };
      items = [entry, ...items.filter((e) => e.text !== text)].slice(0, MAX_HISTORY);
      persist();
      return entry;
    },

    find(id: string): DictationEntry | undefined {
      return items.find((e) => e.id === id);
    },

    remove(id: string): boolean {
      const next = items.filter((e) => e.id !== id);
      if (next.length === items.length) return false;
      items = next;
      persist();
      return true;
    },

    clear(): void {
      if (items.length === 0) return;
      items = [];
      persist();
    },

    entries(): readonly DictationEntry[] {
      return items;
    },
  };
}
