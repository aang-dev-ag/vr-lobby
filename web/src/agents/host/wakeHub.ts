/**
 * Unified proactive wake delivery hub for hosted conversations. Enforces the same sliding-window rate
 * limit as `world.wake` (6 wakes per minute per conversation), checks whether the target conversation
 * is open and unpaused before calling `deliver`, and records delivery/drop counters.
 */
import type { WakeEvent } from '../../minimalBridge/contracts.ts';
import type { PlayerSide } from '../../ui/guest.ts';

export const MAX_PROACTIVE_WAKES_PER_MIN = 6;
export const WAKE_WINDOW_MS = 60_000;
export const MAX_DROPPED_LOG = 50;

export type WakeSource = 'schedule' | 'timer' | 'external' | 'photo' | 'hook';

export interface ProactiveWake {
  source: WakeSource;
  name: string;
  text: string;
  event?: WakeEvent;
  detail?: string;
  overdueMs?: number;
  /** Who started the timer that fired; none for what neither player did (ui/guest.ts). */
  player?: PlayerSide;
}

export type WakeDropReason = 'unavailable' | 'rate_limited' | 'empty' | 'rejected';

export interface DroppedWake {
  at_ms: number;
  convo: string;
  source: WakeSource;
  name: string;
  reason: WakeDropReason;
}

export interface ProactiveWakeStats {
  delivered: number;
  dropped: number;
  lastDropped: DroppedWake | null;
}

export interface ProactiveWakeHubOptions {
  canDeliver: (convo: string) => boolean;
  deliver: (convo: string, wake: ProactiveWake) => boolean;
  now?: () => number;
  maxPerMinute?: number;
  windowMs?: number;
  onDrop?: (entry: DroppedWake) => void;
}

export interface ProactiveWakeHub {
  fire(convo: string, wake: ProactiveWake): boolean;
  stats(): ProactiveWakeStats;
  droppedLog(): readonly DroppedWake[];
  clear(convo?: string): void;
}

export function createProactiveWakeHub(options: ProactiveWakeHubOptions): ProactiveWakeHub {
  const {
    canDeliver,
    deliver,
    now = Date.now,
    maxPerMinute = MAX_PROACTIVE_WAKES_PER_MIN,
    windowMs = WAKE_WINDOW_MS,
    onDrop,
  } = options;
  const timestamps = new Map<string, number[]>();
  const log: DroppedWake[] = [];
  let delivered = 0;
  let dropped = 0;
  let lastDropped: DroppedWake | null = null;

  const recordDrop = (at_ms: number, convo: string, wake: ProactiveWake, reason: WakeDropReason): false => {
    const entry: DroppedWake = { at_ms, convo, source: wake.source, name: wake.name, reason };
    dropped += 1;
    lastDropped = entry;
    log.push(entry);
    if (log.length > MAX_DROPPED_LOG) log.shift();
    onDrop?.(entry);
    return false;
  };

  return {
    fire(convo, wake) {
      const at = now();
      const text = wake.text.trim();
      if (!text) return recordDrop(at, convo, wake, 'empty');
      if (!canDeliver(convo)) return recordDrop(at, convo, wake, 'unavailable');

      const recent = (timestamps.get(convo) ?? []).filter((t) => at - t < windowMs);
      if (recent.length >= maxPerMinute) {
        if (recent.length > 0) timestamps.set(convo, recent);
        else timestamps.delete(convo);
        return recordDrop(at, convo, wake, 'rate_limited');
      }

      const payload: ProactiveWake = {
        source: wake.source,
        name: wake.name,
        text,
        ...(wake.event !== undefined ? { event: wake.event } : {}),
        ...(wake.detail !== undefined ? { detail: wake.detail } : {}),
        ...(wake.overdueMs !== undefined ? { overdueMs: wake.overdueMs } : {}),
        ...(wake.player !== undefined ? { player: wake.player } : {}),
      };
      if (!deliver(convo, payload)) return recordDrop(at, convo, wake, 'rejected');

      timestamps.set(convo, [...recent, at]);
      delivered += 1;
      return true;
    },

    stats: () => ({
      delivered,
      dropped,
      lastDropped: lastDropped ? { ...lastDropped } : null,
    }),

    droppedLog: () => log.map((entry) => ({ ...entry })),

    clear(convo) {
      if (convo !== undefined) timestamps.delete(convo);
      else timestamps.clear();
    },
  };
}
