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

  it('registers one-shot page_refresh hooks without arming a timer and fires once on the next boot', async () => {
    const storage = createMemoryMinimalStorage();
    const clock = new FakeWakeClock();
    const boot1 = await openWakeStore({ storage, clock, boot: { id: 'boot-1', build: 'b1' } });
    boot1.start();

    const hook = boot1.schedule({ convo: 'c1', name: 'after-reload', on: 'page_refresh', reason: 'check state', text: 'Inspect board' });
    expect(hook).toMatchObject({ id: 'c1:after-reload', on: 'page_refresh', boot: 'boot-1', build: 'b1', reason: 'check state', text: 'Inspect board' });
    expect(hook).not.toHaveProperty('due_ms');
    expect(hook).not.toHaveProperty('repeat');
    expect(clock.pending).toBe(0);
    // Does not fire in the boot that registered it.
    expect(boot1.fireEvent('page_refresh', 'c1')).toEqual([]);
    await boot1.flush();
    boot1.stop();

    const boot2 = await openWakeStore({ storage, clock, boot: { id: 'boot-2', build: 'b2' } });
    const fired = boot2.fireEvent('page_refresh', 'c1');
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ name: 'after-reload', on: 'page_refresh', boot: 'boot-1', build: 'b1', text: 'Inspect board' });
    expect(boot2.list('c1')).toEqual([]);
    expect(boot2.fireEvent('page_refresh', 'c1')).toEqual([]);
    await boot2.flush();
    expect(await storage.list('wakes')).toEqual([]);
    boot2.stop();
  });

  it('re-stamps repeating page_refresh hooks per boot and avoids double-firing within the same boot', async () => {
    const storage = createMemoryMinimalStorage();
    const clock = new FakeWakeClock();
    const boot1 = await openWakeStore({ storage, clock, boot: { id: 'boot-1', build: 'b1' } });
    const hook = boot1.schedule({ convo: 'c1', name: 'always', on: 'page_refresh', repeat: true, text: 'Re-read notes' });
    expect(hook.repeat).toBe(true);
    await boot1.flush();
    boot1.stop();

    // New boot 2 fires once with previous build b1 and re-stamps to boot-2 / b2.
    const boot2 = await openWakeStore({ storage, clock, boot: { id: 'boot-2', build: 'b2' } });
    const first = boot2.fireEvent('page_refresh', 'c1');
    expect(first).toHaveLength(1);
    expect(first[0]?.build).toBe('b1');
    expect(boot2.list('c1')[0]).toMatchObject({ name: 'always', repeat: true, boot: 'boot-2', build: 'b2' });
    await boot2.flush();
    boot2.stop();

    // Reopening in the SAME boot-2 (e.g. rebuildWorld) must not double-fire.
    const boot2Again = await openWakeStore({ storage, clock, boot: { id: 'boot-2', build: 'b2' } });
    expect(boot2Again.fireEvent('page_refresh', 'c1')).toEqual([]);
    boot2Again.stop();

    // Boot 3 without build clears previous build stamp when re-stamping.
    const boot3 = await openWakeStore({ storage, clock, boot: { id: 'boot-3' } });
    const second = boot3.fireEvent('page_refresh', 'c1');
    expect(second).toHaveLength(1);
    expect(second[0]?.build).toBe('b2');
    expect(boot3.list('c1')[0]).toMatchObject({ name: 'always', repeat: true, boot: 'boot-3' });
    expect(boot3.list('c1')[0]).not.toHaveProperty('build');
    boot3.stop();
  });

  it('supports replacing timed <-> event hooks, carry, dropConvo, caps, and validation errors', async () => {
    const storage = createMemoryMinimalStorage();
    const clock = new FakeWakeClock();
    const store = await openWakeStore({ storage, clock, boot: { id: 'boot-1', build: 'b1' } });
    store.start();

    // Invalid combinations.
    expect(() => store.schedule({ convo: 'c1', name: 'x', text: 'hi' } as never)).toThrow(/either after_s or on/);
    expect(() => store.schedule({ convo: 'c1', name: 'x', after_s: 10, on: 'page_refresh', text: 'hi' } as never)).toThrow(/either after_s or on/);
    expect(() => store.schedule({ convo: 'c1', name: 'x', on: 'page_refresh', every_s: 30, text: 'hi' } as never)).toThrow(/every_s/);
    expect(() => store.schedule({ convo: 'c1', name: 'x', after_s: 10, repeat: true, text: 'hi' } as never)).toThrow(/repeat/);
    expect(() => store.schedule({ convo: 'c1', name: 'x', on: 'other' as never, text: 'hi' })).toThrow(/on must be one of/);
    expect(() => store.schedule({ convo: 'c1', name: 'x', on: 'page_refresh', repeat: 'yes' as never, text: 'hi' })).toThrow(/boolean/);

    // Timed -> event replacement cancels the obsolete timer.
    store.schedule({ convo: 'c1', name: 'slot', after_s: 30, text: 'timed' });
    expect(clock.pending).toBe(1);
    store.schedule({ convo: 'c1', name: 'slot', on: 'page_refresh', text: 'event' });
    expect(clock.pending).toBe(0);
    expect(store.list('c1')[0]).toMatchObject({ name: 'slot', on: 'page_refresh', text: 'event' });

    // Event -> timed replacement arms the timer and drops event fields.
    store.schedule({ convo: 'c1', name: 'slot', after_s: 30, text: 'timed again' });
    expect(clock.pending).toBe(1);
    expect(store.list('c1')[0]).not.toHaveProperty('on');
    expect(store.list('c1')[0]).not.toHaveProperty('boot');

    // Sorting puts timed wakes before event hooks without NaN, then by name.
    store.schedule({ convo: 'c1', name: 'zeta', on: 'page_refresh', text: 'z' });
    store.schedule({ convo: 'c1', name: 'alpha', on: 'page_refresh', text: 'a' });
    expect(store.list('c1').map((w) => w.name)).toEqual(['slot', 'alpha', 'zeta']);

    // Carry preserves event hooks under the new convo.
    expect(store.carry('c1', 'c2')).toBe(3);
    expect(store.list('c2').map((w) => w.name)).toEqual(['slot', 'alpha', 'zeta']);
    expect(store.cancel('c2', 'zeta')).toBe(true);
    expect(store.dropConvo('c2')).toBe(2);
    expect(store.all()).toEqual([]);

    // Shared per-instance cap applies across timed wakes and hooks.
    for (let i = 0; i < MAX_WAKES_PER_INSTANCE; i++) {
      if (i % 2 === 0) store.schedule({ convo: 'c1', name: `w${i}`, after_s: 30, text: 't' });
      else store.schedule({ convo: 'c1', name: `w${i}`, on: 'page_refresh', text: 'e' });
    }
    expect(() => store.schedule({ convo: 'c1', name: 'overflow', on: 'page_refresh', text: 'no' })).toThrow(/per instance/);

    // Invalid persisted event wake is ignored on load.
    await storage.put('wakes', 'c9:bad', {
      id: 'c9:bad',
      convo: 'c9',
      name: 'bad',
      reason: 'bad',
      text: 'bad',
      on: 'page_refresh',
      due_ms: 123,
      created_ms: 0,
    });
    const reloaded = await openWakeStore({ storage, clock, boot: { id: 'boot-2' } });
    expect(reloaded.list('c9')).toEqual([]);
    reloaded.stop();
    store.stop();
  });
});
