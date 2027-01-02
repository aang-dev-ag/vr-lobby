import { describe, expect, it, vi } from 'vitest';
import { createMemoryMinimalStorage } from '../../../minimalBridge/storage.ts';
import {
  MAX_TOTAL_WAKES,
  MAX_WAKE_AFTER_S,
  MAX_WAKE_EVERY_S,
  MAX_WAKE_REASON_CHARS,
  MAX_WAKE_TEXT_CHARS,
  MAX_WAKES_PER_INSTANCE,
  MIN_WAKE_AFTER_S,
  MIN_WAKE_EVERY_S,
  openWakeStore,
  type FiredWake,
  type WakeClock,
} from './wakes.ts';

class FakeWakeClock implements WakeClock {
  time = 100_000;
  private timers: Array<{ at: number; run: () => void }> = [];

  now(): number {
    return this.time;
  }

  setTimeout(run: () => void, ms: number): unknown {
    const timer = { at: this.time + ms, run };
    this.timers.push(timer);
    return timer;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((t) => t !== handle);
  }

  get pending(): number {
    return this.timers.length;
  }

  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      const next = this.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.clearTimeout(next);
      this.time = next.at;
      next.run();
    }
    this.time = end;
  }
}

describe('openWakeStore', () => {
  it('fires one-shot wakes once and deletes them from memory and storage', async () => {
    const storage = createMemoryMinimalStorage();
    const clock = new FakeWakeClock();
    const fired: FiredWake[] = [];
    const store = await openWakeStore({ storage, clock, onFire: (item) => fired.push(item) });
    const changed = vi.fn();
    store.onChange(changed);

    const wake = store.schedule({ convo: 'c1', name: 'stretch', after_s: 10, reason: 'posture', text: '  stand up  ' });
    expect(wake.text).toBe('stand up');
    expect(wake.due_ms).toBe(110_000);
    expect(store.list('c1')).toHaveLength(1);
    expect(clock.pending).toBe(1);

    clock.advance(9_999);
    expect(fired).toEqual([]);
    clock.advance(1);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ wake: { id: 'c1:stretch', text: 'stand up', reason: 'posture' } });
    expect(fired[0]).not.toHaveProperty('overdueMs');
    expect(store.list('c1')).toEqual([]);
    expect(clock.pending).toBe(0);
    expect(changed).toHaveBeenCalledTimes(2);

    await store.flush();
    expect(await storage.list('wakes')).toEqual([]);
  });

  it('delivers reminders that came due while nobody was here as one', async () => {
    const storage = createMemoryMinimalStorage();
    const clock = new FakeWakeClock();
    const store = await openWakeStore({ storage, clock });
    store.schedule({ convo: 'c1', name: 'tea', after_s: 30, text: 'tea is ready' });
    store.schedule({ convo: 'c1', name: 'stretch', after_s: 60, text: 'stand up' });
    await store.flush();
    store.stop();

    clock.time += 3_600_000;
    const fired: FiredWake[] = [];
    const reloaded = await openWakeStore({ storage, clock, onFire: (item) => fired.push(item) });
    clock.advance(0);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ wake: { convo: 'c1', name: '2 missed reminders', text: 'tea: tea is ready\nstretch: stand up' } });
    expect(reloaded.list('c1')).toEqual([]);
    reloaded.stop();
  });

  it('advances repeating wakes and coalesces missed ticks after sleep/reload into one overdue wake', async () => {
    const storage = createMemoryMinimalStorage();
    const clock = new FakeWakeClock();
    const fired: FiredWake[] = [];
    const store = await openWakeStore({ storage, clock, onFire: (item) => fired.push(item) });

    store.schedule({ convo: 'c1', name: 'tick', after_s: 30, every_s: 30, text: 'check board' });
    clock.advance(30_000);
    expect(fired).toHaveLength(1);
    expect(store.list('c1')[0]?.due_ms).toBe(160_000);
    await store.flush();
    store.stop();

    // Simulate sleeping past 3 ticks (due at 160k, 190k, 220k; wake up at 235k).
    clock.time = 235_000;
    const reloadedFired: FiredWake[] = [];
    const reloaded = await openWakeStore({ storage, clock, onFire: (item) => reloadedFired.push(item) });
    clock.advance(0);
    expect(reloadedFired).toHaveLength(1);
    expect(reloadedFired[0]?.overdueMs).toBe(75_000);
    expect(reloaded.list('c1')[0]?.due_ms).toBe(250_000);
    reloaded.stop();
  });

  it('enforces validation rules and per-instance/total bounds', async () => {
    const storage = createMemoryMinimalStorage();
    const clock = new FakeWakeClock();
    const store = await openWakeStore({ storage, clock });

    expect(() => store.schedule({ convo: '', name: 'a', after_s: 10, text: 'hi' })).toThrow();
    expect(() => store.schedule({ convo: 'c1', name: 'Bad Name', after_s: 10, text: 'hi' })).toThrow();
    expect(() => store.schedule({ convo: 'c1', name: 'a', after_s: MIN_WAKE_AFTER_S - 1, text: 'hi' })).toThrow();
    expect(() => store.schedule({ convo: 'c1', name: 'a', after_s: MAX_WAKE_AFTER_S + 1, text: 'hi' })).toThrow();
    expect(() => store.schedule({ convo: 'c1', name: 'a', after_s: 10, every_s: MIN_WAKE_EVERY_S - 1, text: 'hi' })).toThrow();
    expect(() => store.schedule({ convo: 'c1', name: 'a', after_s: 10, every_s: MAX_WAKE_EVERY_S + 1, text: 'hi' })).toThrow();
    expect(() => store.schedule({ convo: 'c1', name: 'a', after_s: 10, text: '   ' })).toThrow();
    expect(() => store.schedule({ convo: 'c1', name: 'a', after_s: 10, text: 'x'.repeat(MAX_WAKE_TEXT_CHARS + 1) })).toThrow(/at most/);
    expect(() => store.schedule({ convo: 'c1', name: 'a', after_s: 10, reason: '  ', text: 'hi' })).toThrow();
    expect(() => store.schedule({ convo: 'c1', name: 'a', after_s: 10, reason: 'a\nb', text: 'hi' })).toThrow();
    expect(() => store.schedule({ convo: 'c1', name: 'a', after_s: 10, reason: 'r'.repeat(MAX_WAKE_REASON_CHARS + 1), text: 'hi' })).toThrow();

    // Defaults reason to name when omitted.
    const defaultReason = store.schedule({ convo: 'c1', name: 'w0', after_s: 10, text: 'hi' });
    expect(defaultReason.reason).toBe('w0');

    for (let i = 1; i < MAX_WAKES_PER_INSTANCE; i++) {
      store.schedule({ convo: 'c1', name: `w${i}`, after_s: 10 + i, text: `hi ${i}` });
    }
    expect(() => store.schedule({ convo: 'c1', name: 'overflow', after_s: 10, text: 'no' })).toThrow(/per instance/);
    // Replacing an existing name succeeds at the cap.
    expect(store.schedule({ convo: 'c1', name: 'w0', after_s: 20, text: 'replaced' }).text).toBe('replaced');

    // Fill up to total limit across other conversations.
    for (let c = 2; c <= 4; c++) {
      for (let i = 0; i < MAX_WAKES_PER_INSTANCE; i++) {
        store.schedule({ convo: `c${c}`, name: `w${i}`, after_s: 10, text: 'fill' });
      }
    }
    expect(store.all()).toHaveLength(MAX_TOTAL_WAKES);
    expect(() => store.schedule({ convo: 'c5', name: 'over', after_s: 10, text: 'no' })).toThrow(/total/);
  });

  it('supports cancel, cancelAll, carry, dropConvo, and idempotent start/stop', async () => {
    const storage = createMemoryMinimalStorage();
    const clock = new FakeWakeClock();
    const fired: FiredWake[] = [];
    const store = await openWakeStore({ storage, clock });

    store.schedule({ convo: 'c1', name: 'first', after_s: 10, text: 'one' });
    store.schedule({ convo: 'c1', name: 'second', after_s: 20, text: 'two' });
    expect(clock.pending).toBe(0);

    expect(store.cancel('c1', 'missing')).toBe(false);
    expect(store.cancel('c1', 'first')).toBe(true);
    expect(store.list('c1').map((w) => w.name)).toEqual(['second']);

    // Carry from c1 to c2 moves the wake and re-keys it.
    expect(store.carry('c1', 'c1')).toBe(0);
    expect(store.carry('c1', 'c2')).toBe(1);
    expect(store.list('c1')).toEqual([]);
    expect(store.list('c2').map((w) => [w.id, w.convo, w.name])).toEqual([['c2:second', 'c2', 'second']]);

    store.start((item) => fired.push(item));
    expect(clock.pending).toBe(1);
    // Calling start again while running must not reset or duplicate timers.
    store.start();
    expect(clock.pending).toBe(1);

    clock.advance(20_000);
    expect(fired.map((f) => f.wake.id)).toEqual(['c2:second']);

    store.schedule({ convo: 'c3', name: 'a', after_s: 30, text: 'a' });
    store.schedule({ convo: 'c3', name: 'b', after_s: 40, text: 'b' });
    expect(store.dropConvo('c3')).toBe(2);
    expect(store.all()).toEqual([]);
    expect(clock.pending).toBe(0);

    store.schedule({ convo: 'c4', name: 'z', after_s: 10, text: 'z' });
    expect(clock.pending).toBe(1);
    store.stop();
    expect(clock.pending).toBe(0);
    expect(store.cancelAll('c4')).toBe(1);
    await store.flush();
    expect(await storage.list('wakes')).toEqual([]);
  });
});
