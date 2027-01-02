import { describe, expect, it } from 'vitest';
import { createMemoryMinimalStorage } from '../../../minimalBridge/storage.ts';
import { aboutWakes, createWakeTools, isWakeTool } from './toolsWakes.ts';
import { openWakeStore } from './wakes.ts';

const session = { id: 's1', bridge: '' };

describe('wake tools', () => {
  it('recognizes wake tool names and formats opening prompt context', async () => {
    expect(isWakeTool('wake_schedule')).toBe(true);
    expect(isWakeTool('wake_list')).toBe(true);
    expect(isWakeTool('wake_cancel')).toBe(true);
    expect(isWakeTool('world_get')).toBe(false);

    const store = await openWakeStore({ storage: createMemoryMinimalStorage(), now: () => 1_000 });
    expect(aboutWakes(store, 'c1')).toBe('');
    store.schedule({ convo: 'c1', name: 'check', after_s: 30, text: 'look around' });
    store.schedule({ convo: 'c1', name: 'stretch', after_s: 60, text: 'stretch' });
    expect(aboutWakes(store, 'c1')).toContain('check, stretch');
    expect(aboutWakes(store, 'c1')).toContain('not new player instructions');
    expect(aboutWakes(store, 'c2')).toBe('');
  });

  it('offers wake_* tools only to hosted instances and supports full roundtrip', async () => {
    let time = 10_000;
    const store = await openWakeStore({ storage: createMemoryMinimalStorage(), now: () => time });
    const outsider = createWakeTools(store, () => null);
    expect(outsider.tools(session)).toEqual([]);
    expect((await outsider.call(session, 'wake_list', {}, new AbortController().signal)).isError).toBe(true);

    const tools = createWakeTools(store, () => ({ convo: 'c1', name: 'Scout' }));
    expect(tools.tools(session).map((t) => t.name)).toEqual(['wake_schedule', 'wake_list', 'wake_cancel']);
    const call = (name: string, args: Record<string, unknown> = {}) => tools.call(session, name, args, new AbortController().signal);
    const json = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await call(name, args);
      expect(result.isError).toBeFalsy();
      const first = result.content[0];
      return JSON.parse(first?.type === 'text' ? first.text : '{}') as Record<string, unknown>;
    };

    const oneShot = await json('wake_schedule', { name: 'tea', after_s: 15, text: 'check tea' });
    expect(oneShot).toEqual({ scheduled: 'tea', due_ms: 25_000, reason: 'tea' });

    const repeating = await json('wake_schedule', { name: 'poll', after_s: 30, every_s: 60, reason: 'score check', text: 'check score' });
    expect(repeating).toEqual({ scheduled: 'poll', due_ms: 40_000, every_s: 60, reason: 'score check' });

    time = 15_000;
    expect(await json('wake_list')).toEqual({
      wakes: [
        { name: 'tea', reason: 'tea', text: 'check tea', due_ms: 25_000, in_s: 10 },
        { name: 'poll', reason: 'score check', text: 'check score', due_ms: 40_000, in_s: 25, every_s: 60 },
      ],
    });

    // Validation and error paths.
    expect((await call('wake_schedule', { name: 'bad', after_s: '10', text: 'x' })).isError).toBe(true);
    expect((await call('wake_schedule', { name: 'bad', after_s: 10, every_s: '30', text: 'x' })).isError).toBe(true);
    expect((await call('wake_schedule', { name: 'bad', after_s: 10, reason: 42, text: 'x' })).isError).toBe(true);
    expect((await call('wake_cancel', { name: 'tea', all: true })).isError).toBe(true);
    expect((await call('wake_cancel', {})).isError).toBe(true);
    expect((await call('wake_cancel', { name: 'missing' })).isError).toBe(true);

    expect(await json('wake_cancel', { name: 'tea' })).toEqual({ cancelled: 'tea' });
    expect(await json('wake_cancel', { all: true })).toEqual({ cancelled: 1 });
    expect(await json('wake_list')).toEqual({ wakes: [] });
  });
});
