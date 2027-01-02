/**
 * Persistent per-instance scheduled wake-ups and event hooks, kept in IndexedDB (the `wakes` store). An instance arms
 * one-shot or repeating reminders or `page_refresh` hooks with `wake_schedule`; an injected clock drives the single next
 * wakeup timer and coalesces missed repeating ticks into at most one overdue wake on resume/reload.
 */
import { WORLD_ID_PATTERN, WorldError } from '../../../world/types.ts';
import type { MinimalStorage, StoredWake, WakeEvent } from '../../../minimalBridge/contracts.ts';

export const WAKE_EVENTS: readonly WakeEvent[] = ['page_refresh'];

export const MAX_WAKES_PER_INSTANCE = 8;
export const MAX_TOTAL_WAKES = 32;
export const MIN_WAKE_AFTER_S = 5;
export const MAX_WAKE_AFTER_S = 86_400;
export const MIN_WAKE_EVERY_S = 30;
export const MAX_WAKE_EVERY_S = 86_400;
export const MAX_WAKE_TEXT_CHARS = 500;
export const MAX_WAKE_REASON_CHARS = 120;
export const OVERDUE_THRESHOLD_MS = 1_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface WakeClock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemWakeClock: WakeClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface FiredWake {
  wake: StoredWake;
  overdueMs?: number;
}

export interface WakeBoot {
  id: string;
  build?: string;
}

export type ScheduleWakeInput =
  | {
      convo: string;
      name: string;
      after_s: number;
      every_s?: number;
      on?: undefined;
      repeat?: undefined;
      reason?: string;
      text: string;
    }
  | {
      convo: string;
      name: string;
      on: WakeEvent;
      repeat?: boolean;
      after_s?: undefined;
      every_s?: undefined;
      reason?: string;
      text: string;
    };

export interface WakeStore {
  now(): number;
  list(convo: string): readonly StoredWake[];
  all(): readonly StoredWake[];
  schedule(input: ScheduleWakeInput): StoredWake;
  cancel(convo: string, name: string): boolean;
  cancelAll(convo: string): number;
  /** Fires and consumes/re-stamps event hooks for `convo` registered before the current boot. */
  fireEvent(event: WakeEvent, convo: string): StoredWake[];
  /** Moves armed wakes from `from` to `to`, re-keying them under `to`. */
  carry(from: string, to: string): number;
  /** Drops every armed wake belonging to a closed or replaced conversation. */
  dropConvo(convo: string): number;
  /** Starts firing due wakes; idempotent while already running. */
  start(onFire?: (fired: FiredWake) => void): void;
  stop(): void;
  onChange(listener: () => void): () => void;
  flush(): Promise<void>;
}

export interface WakeStoreOptions {
  storage: MinimalStorage;
  boot?: WakeBoot;
  clock?: WakeClock;
  now?: () => number;
  onFire?: (fired: FiredWake) => void;
  onError?: (error: unknown) => void;
}

const randomBootId = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const byDueThenName = (a: StoredWake, b: StoredWake): number => {
  const aDue = a.due_ms ?? Number.POSITIVE_INFINITY;
  const bDue = b.due_ms ?? Number.POSITIVE_INFINITY;
  if (aDue !== bDue) return aDue - bDue;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

const wakeId = (convo: string, name: string): string => `${convo}:${name}`;

const isWakeEvent = (value: unknown): value is WakeEvent => typeof value === 'string' && WAKE_EVENTS.includes(value as WakeEvent);

function isValidEventWake(raw: StoredWake): boolean {
  if (!isWakeEvent(raw.on) || raw.due_ms !== undefined || raw.every_s !== undefined) return false;
  if (raw.repeat !== undefined && typeof raw.repeat !== 'boolean') return false;
  if (raw.boot !== undefined && typeof raw.boot !== 'string') return false;
  if (raw.build !== undefined && typeof raw.build !== 'string') return false;
  return true;
}

function isValidTimedWake(raw: StoredWake): boolean {
  if (raw.repeat !== undefined || typeof raw.due_ms !== 'number' || !Number.isFinite(raw.due_ms)) return false;
  return raw.every_s === undefined || (typeof raw.every_s === 'number' && Number.isFinite(raw.every_s) && raw.every_s >= MIN_WAKE_EVERY_S && raw.every_s <= MAX_WAKE_EVERY_S);
}

function isValidStoredWake(raw: StoredWake): boolean {
  if (!raw || typeof raw.id !== 'string' || typeof raw.convo !== 'string' || !raw.convo) return false;
  if (typeof raw.name !== 'string' || !WORLD_ID_PATTERN.test(raw.name)) return false;
  if (typeof raw.text !== 'string' || !raw.text.trim()) return false;
  return raw.on !== undefined ? isValidEventWake(raw) : isValidTimedWake(raw);
}

function checkName(name: string): string {
  if (!WORLD_ID_PATTERN.test(name)) {
    throw new WorldError('invalid', 'a wake name is lower-case letters, digits, - and _, at most 48');
  }
  return name;
}

function checkReason(raw: string | undefined, fallback: string): string {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || raw.length > MAX_WAKE_REASON_CHARS || /[\r\n]/.test(raw)) {
    throw new WorldError('invalid', `reason must be one line of 1 to ${MAX_WAKE_REASON_CHARS} characters`);
  }
  return trimmed;
}

type CheckedSchedule = {
  name: string;
  reason: string;
  text: string;
  after_s?: number;
  every_s?: number;
  on?: WakeEvent;
  repeat?: boolean;
};

function checkEventSchedule(input: { on: unknown; every_s?: unknown; repeat?: unknown }): { on: WakeEvent; repeat?: boolean } {
  if (!isWakeEvent(input.on)) {
    throw new WorldError('invalid', `on must be one of: ${WAKE_EVENTS.join(', ')}`);
  }
  if (input.every_s !== undefined) {
    throw new WorldError('invalid', 'every_s only applies with after_s; use repeat with on');
  }
  if (input.repeat !== undefined && typeof input.repeat !== 'boolean') {
    throw new WorldError('invalid', 'repeat must be a boolean');
  }
  return { on: input.on, ...(input.repeat ? { repeat: true } : {}) };
}

function checkTimedSchedule(input: { after_s: unknown; every_s?: unknown; repeat?: unknown }): { after_s: number; every_s?: number } {
  if (input.repeat !== undefined) {
    throw new WorldError('invalid', 'repeat only applies with on; use every_s with after_s');
  }
  if (typeof input.after_s !== 'number' || !Number.isFinite(input.after_s) || input.after_s < MIN_WAKE_AFTER_S || input.after_s > MAX_WAKE_AFTER_S) {
    throw new WorldError('invalid', `after_s must be between ${MIN_WAKE_AFTER_S} and ${MAX_WAKE_AFTER_S}`);
  }
  if (
    input.every_s !== undefined &&
    (typeof input.every_s !== 'number' || !Number.isFinite(input.every_s) || input.every_s < MIN_WAKE_EVERY_S || input.every_s > MAX_WAKE_EVERY_S)
  ) {
    throw new WorldError('invalid', `every_s must be between ${MIN_WAKE_EVERY_S} and ${MAX_WAKE_EVERY_S}`);
  }
  return { after_s: input.after_s, ...(input.every_s !== undefined ? { every_s: input.every_s } : {}) };
}

function checkSchedule(input: ScheduleWakeInput): CheckedSchedule {
  if (!input.convo) throw new WorldError('invalid', 'a wake requires a conversation key');
  const name = checkName(input.name);
  const text = input.text.trim();
  if (!text) throw new WorldError('invalid', 'a wake needs non-empty text');
  if (text.length > MAX_WAKE_TEXT_CHARS) {
    throw new WorldError('limit', `wake text is at most ${MAX_WAKE_TEXT_CHARS} characters`);
  }
  const reason = checkReason(input.reason, name);
  const hasAfter = input.after_s !== undefined;
  const hasOn = input.on !== undefined;
  if (hasAfter === hasOn) {
    throw new WorldError('invalid', 'give either after_s or on, not both');
  }
  return hasOn
    ? { name, reason, text, ...checkEventSchedule(input) }
    : { name, reason, text, ...checkTimedSchedule(input) };
}

export async function openWakeStore(options: WakeStoreOptions): Promise<WakeStore> {
  const { storage, onError } = options;
  const currentBoot: WakeBoot = options.boot ?? { id: randomBootId() };
  const clock: WakeClock = options.clock ?? (options.now ? { ...systemWakeClock, now: options.now } : systemWakeClock);
  const byId = new Map<string, StoredWake>();
  for (const stored of await storage.list('wakes')) {
    if (isValidStoredWake(stored)) byId.set(stored.id, structuredClone(stored));
  }

  const listeners = new Set<() => void>();
  let writing: Promise<void> = Promise.resolve();
  let running = false;
  let timer: unknown = null;
  let fireHandler: ((fired: FiredWake) => void) | undefined = options.onFire;

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const queuePut = (wake: StoredWake): void => {
    const copy = structuredClone(wake);
    writing = writing.then(() => storage.put('wakes', copy.id, copy)).catch((error: unknown) => onError?.(error));
  };

  const queueDelete = (id: string): void => {
    writing = writing.then(() => storage.delete('wakes', id)).catch((error: unknown) => onError?.(error));
  };

  const clearTimer = (): void => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
  };

  const countFor = (convo: string): number => {
    let count = 0;
    for (const wake of byId.values()) if (wake.convo === convo) count += 1;
    return count;
  };

  const listFor = (convo: string): StoredWake[] =>
    [...byId.values()]
      .filter((wake) => wake.convo === convo)
      .sort(byDueThenName)
      .map((wake) => structuredClone(wake));

  const removeConvo = (convo: string): number => {
    const ids = [...byId.values()].filter((wake) => wake.convo === convo).map((wake) => wake.id);
    if (ids.length === 0) return 0;
    for (const id of ids) {
      byId.delete(id);
      queueDelete(id);
    }
    notify();
    arm();
    return ids.length;
  };

  function arm(): void {
    clearTimer();
    if (!running || byId.size === 0) return;
    let earliest = Infinity;
    for (const wake of byId.values()) if (wake.due_ms !== undefined && wake.due_ms < earliest) earliest = wake.due_ms;
    if (!Number.isFinite(earliest)) return;
    const delay = Math.min(Math.max(0, earliest - clock.now()), MAX_TIMEOUT_MS);
    timer = clock.setTimeout(tick, delay);
  }

  /** Reminders that came due while nobody was here go to each conversation as one. */
  function merged(fired: readonly FiredWake[]): FiredWake[] {
    const late = new Map<string, FiredWake[]>();
    for (const item of fired) if (item.overdueMs !== undefined) late.set(item.wake.convo, [...(late.get(item.wake.convo) ?? []), item]);
    return fired.flatMap((item) => {
      const all = item.overdueMs === undefined ? undefined : late.get(item.wake.convo);
      if (!all || all.length < 2) return [item];
      if (item !== all[0]) return [];
      const text = all.map((f) => `${f.wake.name}: ${f.wake.text}`).join('\n');
      return [{ wake: { ...item.wake, name: `${all.length} missed reminders`, text }, overdueMs: Math.max(...all.map((f) => f.overdueMs!)) }];
    });
  }

  function tick(): void {
    timer = null;
    if (!running) return;
    const nowMs = clock.now();
    const due = [...byId.values()]
      .filter((wake): wake is StoredWake & { due_ms: number } => wake.due_ms !== undefined && wake.due_ms <= nowMs)
      .sort((a, b) => a.due_ms - b.due_ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const fired: FiredWake[] = [];
    for (const wake of due) {
      const overdue = nowMs - wake.due_ms;
      fired.push({
        wake: structuredClone(wake),
        ...(overdue >= OVERDUE_THRESHOLD_MS ? { overdueMs: overdue } : {}),
      });
      if (wake.every_s !== undefined) {
        const intervalMs = wake.every_s * 1000;
        const missed = Math.floor((nowMs - wake.due_ms) / intervalMs) + 1;
        const next: StoredWake = { ...wake, due_ms: wake.due_ms + missed * intervalMs };
        byId.set(next.id, next);
        queuePut(next);
      } else {
        byId.delete(wake.id);
        queueDelete(wake.id);
      }
    }

    if (fired.length > 0) notify();
    for (const item of merged(fired)) {
      try {
        fireHandler?.(item);
      } catch (error) {
        onError?.(error);
      }
    }
    if (running) arm();
  }

  const store: WakeStore = {
    now: () => clock.now(),

    list: listFor,

    all: () => [...byId.values()].sort(byDueThenName).map((wake) => structuredClone(wake)),

    schedule(input) {
      const checked = checkSchedule(input);
      const id = wakeId(input.convo, checked.name);
      if (!byId.has(id)) {
        if (countFor(input.convo) >= MAX_WAKES_PER_INSTANCE) {
          throw new WorldError('limit', `at most ${MAX_WAKES_PER_INSTANCE} armed wake-ups are allowed per instance; cancel one with wake_cancel`);
        }
        if (byId.size >= MAX_TOTAL_WAKES) {
          throw new WorldError('limit', `at most ${MAX_TOTAL_WAKES} armed wake-ups are allowed in total; cancel one with wake_cancel`);
        }
      }
      const created_ms = clock.now();
      const wake: StoredWake =
        checked.on !== undefined
          ? {
              id,
              convo: input.convo,
              name: checked.name,
              reason: checked.reason,
              text: checked.text,
              on: checked.on,
              ...(checked.repeat ? { repeat: true } : {}),
              boot: currentBoot.id,
              ...(currentBoot.build !== undefined ? { build: currentBoot.build } : {}),
              created_ms,
            }
          : {
              id,
              convo: input.convo,
              name: checked.name,
              reason: checked.reason,
              text: checked.text,
              due_ms: Math.round(created_ms + checked.after_s! * 1000),
              created_ms,
              ...(checked.every_s !== undefined ? { every_s: checked.every_s } : {}),
            };
      byId.set(id, wake);
      queuePut(wake);
      notify();
      arm();
      return structuredClone(wake);
    },

    cancel(convo, name) {
      const id = wakeId(convo, checkName(name));
      if (!byId.delete(id)) return false;
      queueDelete(id);
      notify();
      arm();
      return true;
    },

    cancelAll: removeConvo,

    fireEvent(event, convo) {
      const matched = [...byId.values()]
        .filter((wake) => wake.convo === convo && wake.on === event && wake.boot !== currentBoot.id)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      if (matched.length === 0) return [];
      const fired = matched.map((wake) => structuredClone(wake));
      for (const wake of matched) {
        if (wake.repeat === true) {
          const { build: _oldBuild, ...rest } = wake;
          const next: StoredWake = {
            ...rest,
            boot: currentBoot.id,
            ...(currentBoot.build !== undefined ? { build: currentBoot.build } : {}),
          };
          byId.set(next.id, next);
          queuePut(next);
        } else {
          byId.delete(wake.id);
          queueDelete(wake.id);
        }
      }
      notify();
      return fired;
    },

    carry(from, to) {
      if (from === to) return 0;
      const source = [...byId.values()].filter((wake) => wake.convo === from).sort(byDueThenName);
      if (source.length === 0) return 0;
      let existing = countFor(to);
      let moved = 0;
      for (const wake of source) {
        byId.delete(wake.id);
        queueDelete(wake.id);
        const targetId = wakeId(to, wake.name);
        if (!byId.has(targetId) && existing >= MAX_WAKES_PER_INSTANCE) continue;
        if (!byId.has(targetId)) existing += 1;
        const next: StoredWake = { ...wake, id: targetId, convo: to };
        byId.set(targetId, next);
        queuePut(next);
        moved += 1;
      }
      notify();
      arm();
      return moved;
    },

    dropConvo: removeConvo,

    start(onFire) {
      if (onFire) fireHandler = onFire;
      if (running) return;
      running = true;
      arm();
    },

    stop() {
      running = false;
      clearTimer();
    },

    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    flush: () => writing,
  };

  if (options.onFire) store.start(options.onFire);
  return store;
}
