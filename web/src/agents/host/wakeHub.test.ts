import { describe, expect, it, vi } from 'vitest';
import { createProactiveWakeHub, MAX_DROPPED_LOG, MAX_PROACTIVE_WAKES_PER_MIN, WAKE_WINDOW_MS } from './wakeHub.ts';

describe('createProactiveWakeHub', () => {
  it('delivers schedule, timer, and external wakes with trimmed text and optional overdueMs', () => {
    let time = 1_000;
    const delivered: Array<{ convo: string; source: string; name: string; text: string; overdueMs?: number }> = [];
    const hub = createProactiveWakeHub({
      now: () => time,
      canDeliver: () => true,
      deliver: (convo, wake) => {
        delivered.push({ convo, ...wake });
        return true;
      },
    });

    expect(hub.fire('c1', { source: 'schedule', name: 'check', text: '  check in  ', overdueMs: 2500 })).toBe(true);
    expect(hub.fire('c1', { source: 'timer', name: 'tea', text: 'tea is ready' })).toBe(true);
    expect(hub.fire('c1', { source: 'external', name: 'hook', text: 'ping' })).toBe(true);
    expect(hub.fire('c1', { source: 'hook', event: 'page_refresh', name: 'after-reload', text: 'recheck', detail: 'The page reloaded (build b1).' })).toBe(true);

    expect(delivered).toEqual([
      { convo: 'c1', source: 'schedule', name: 'check', text: 'check in', overdueMs: 2500 },
      { convo: 'c1', source: 'timer', name: 'tea', text: 'tea is ready' },
      { convo: 'c1', source: 'external', name: 'hook', text: 'ping' },
      { convo: 'c1', source: 'hook', event: 'page_refresh', name: 'after-reload', text: 'recheck', detail: 'The page reloaded (build b1).' },
    ]);
    expect(delivered[1]).not.toHaveProperty('overdueMs');
    expect(hub.stats()).toEqual({ delivered: 4, dropped: 0, lastDropped: null });
    expect(hub.droppedLog()).toEqual([]);
  });

  it('enforces a sliding-window limit of 6 wakes/min per conversation across sources', () => {
    let time = 10_000;
    const onDrop = vi.fn();
    const hub = createProactiveWakeHub({
      now: () => time,
      canDeliver: () => true,
      deliver: () => true,
      onDrop,
    });

    for (let i = 0; i < MAX_PROACTIVE_WAKES_PER_MIN; i++) {
      time += 5_000;
      const source = i % 3 === 0 ? 'schedule' : i % 3 === 1 ? 'timer' : 'external';
      expect(hub.fire('c1', { source, name: `w${i}`, text: `wake ${i}` })).toBe(true);
    }

    // 7th within 60s of the first is dropped.
    expect(hub.fire('c1', { source: 'schedule', name: 'w6', text: 'too soon' })).toBe(false);
    // Another conversation has its own window.
    expect(hub.fire('c2', { source: 'timer', name: 'other', text: 'allowed' })).toBe(true);

    // Move just past the first wake's window (first was at 15_000).
    time = 15_000 + WAKE_WINDOW_MS;
    expect(hub.fire('c1', { source: 'external', name: 'w7', text: 'allowed again' })).toBe(true);

    expect(onDrop).toHaveBeenCalledExactlyOnceWith({
      at_ms: 40_000,
      convo: 'c1',
      source: 'schedule',
      name: 'w6',
      reason: 'rate_limited',
    });
    expect(hub.stats()).toEqual({
      delivered: 8,
      dropped: 1,
      lastDropped: {
        at_ms: 40_000,
        convo: 'c1',
        source: 'schedule',
        name: 'w6',
        reason: 'rate_limited',
      },
    });
  });

  it('skips unavailable conversations without calling deliver', () => {
    const deliver = vi.fn(() => true);
    const hub = createProactiveWakeHub({
      now: () => 500,
      canDeliver: (convo) => convo === 'open',
      deliver,
    });

    expect(hub.fire('paused', { source: 'schedule', name: 'r1', text: 'hello' })).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
    expect(hub.stats()).toEqual({
      delivered: 0,
      dropped: 1,
      lastDropped: { at_ms: 500, convo: 'paused', source: 'schedule', name: 'r1', reason: 'unavailable' },
    });
  });

  it('drops empty text and rejected deliveries without burning rate-limit slots', () => {
    let accept = false;
    const hub = createProactiveWakeHub({
      now: () => 1_000,
      canDeliver: () => true,
      deliver: () => accept,
    });

    expect(hub.fire('c1', { source: 'timer', name: 'blank', text: '   \n  ' })).toBe(false);
    expect(hub.stats().lastDropped?.reason).toBe('empty');

    for (let i = 0; i < MAX_PROACTIVE_WAKES_PER_MIN + 2; i++) {
      expect(hub.fire('c1', { source: 'schedule', name: `r${i}`, text: 'try' })).toBe(false);
    }
    expect(hub.stats().lastDropped?.reason).toBe('rejected');

    accept = true;
    for (let i = 0; i < MAX_PROACTIVE_WAKES_PER_MIN; i++) {
      expect(hub.fire('c1', { source: 'schedule', name: `ok${i}`, text: 'go' })).toBe(true);
    }
    expect(hub.stats().delivered).toBe(MAX_PROACTIVE_WAKES_PER_MIN);
  });

  it('bounds the dropped log and clears rate-limit windows', () => {
    let time = 1_000;
    const hub = createProactiveWakeHub({
      now: () => time,
      canDeliver: () => false,
      deliver: () => true,
    });

    for (let i = 0; i < MAX_DROPPED_LOG + 5; i++) {
      time += 1;
      hub.fire('c1', { source: 'schedule', name: `d${i}`, text: 'skip' });
    }
    expect(hub.droppedLog()).toHaveLength(MAX_DROPPED_LOG);
    expect(hub.droppedLog()[0]?.name).toBe('d5');
    expect(hub.stats().dropped).toBe(MAX_DROPPED_LOG + 5);

    let open = true;
    const resetHub = createProactiveWakeHub({
      now: () => 1_000,
      canDeliver: () => open,
      deliver: () => true,
    });
    for (let i = 0; i < MAX_PROACTIVE_WAKES_PER_MIN; i++) {
      expect(resetHub.fire('c1', { source: 'schedule', name: `w${i}`, text: 'hi' })).toBe(true);
    }
    expect(resetHub.fire('c1', { source: 'schedule', name: 'extra', text: 'no' })).toBe(false);
    resetHub.clear('c1');
    expect(resetHub.fire('c1', { source: 'schedule', name: 'extra', text: 'yes' })).toBe(true);
    resetHub.clear();
    expect(resetHub.fire('c1', { source: 'schedule', name: 'again', text: 'yes' })).toBe(true);
    open = false;
    expect(resetHub.fire('c1', { source: 'schedule', name: 'closed', text: 'no' })).toBe(false);
  });
});
