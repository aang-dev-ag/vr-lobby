import { describe, expect, it, vi } from 'vitest';
import { createDictationHistory, formatClock, MAX_HISTORY, readDictationHistory } from './dictationHistory.ts';

describe('dictation history store', () => {
  it('formats static 24-hour HH:MM timestamps', () => {
    expect(formatClock(new Date(2026, 11, 29, 7, 5))).toBe('07:05');
    expect(formatClock(new Date(2026, 11, 29, 23, 59))).toBe('23:59');
  });

  it('cleans text, bumps exact duplicates to the top, caps length, and persists changes', () => {
    let saved = '';
    let tick = 0;
    const now = () => new Date(2026, 11, 29, 9, tick++);
    const store = vi.fn((v: string) => {
      saved = v;
    });
    const history = createDictationHistory('', store, now);

    expect(history.record('   \n  ', 'your screen')).toBeNull();
    expect(store).not.toHaveBeenCalled();

    const first = history.record(' hello\nthere ', 'Work PC')!;
    expect(first.text).toBe('hello there');
    expect(first.where).toBe('Work PC');
    expect(first.at).toBe('09:00');
    expect(first.id).toMatch(/^[A-Za-z0-9_-]{1,32}$/);

    const second = history.record('second line', 'Agent')!;
    expect(history.entries().map((e) => e.text)).toEqual(['second line', 'hello there']);

    const bumped = history.record('hello there', 'Notes')!;
    expect(history.entries().map((e) => e.text)).toEqual(['hello there', 'second line']);
    expect(bumped.where).toBe('Notes');
    expect(history.find(bumped.id)?.text).toBe('hello there');
    expect(history.find(first.id)).toBeUndefined();

    expect(history.remove('missing')).toBe(false);
    expect(history.remove(second.id)).toBe(true);
    expect(history.entries()).toHaveLength(1);

    const ref = history.entries();
    expect(history.entries()).toBe(ref);

    for (let i = 0; i < MAX_HISTORY + 10; i++) history.record(`item ${i}`, 'Agent');
    expect(history.entries()).toHaveLength(MAX_HISTORY);
    expect(history.entries()[0]!.text).toBe(`item ${MAX_HISTORY + 9}`);

    const reloaded = readDictationHistory(saved);
    expect(reloaded).toEqual(history.entries());

    history.clear();
    expect(history.entries()).toEqual([]);
    const calls = store.mock.calls.length;
    history.clear();
    expect(store).toHaveBeenCalledTimes(calls);
  });

  it('parses stored JSON tolerantly and rejects colon ids, empties, and duplicates', () => {
    expect(readDictationHistory('')).toEqual([]);
    expect(readDictationHistory('{bad')).toEqual([]);
    expect(readDictationHistory('{}')).toEqual([]);
    const raw = JSON.stringify([
      null,
      { id: 'bad:id', text: 'skip colon', where: 'x', at: '10:00' },
      { id: 'empty', text: '  \n ', where: 'x', at: '10:00' },
      { id: 'ok1', text: 'alpha\nbeta', where: '  Work\tPC ', at: '10:01' },
      { id: 'ok1', text: 'dup id', where: 'x', at: '10:02' },
      { id: 'ok2', text: 'alpha beta', where: 'dup text', at: '10:03' },
      { id: 'ok3', text: 'gamma', where: '', at: '' },
    ]);
    expect(readDictationHistory(raw)).toEqual([
      { id: 'ok1', text: 'alpha beta', where: 'Work PC', at: '10:01' },
      { id: 'ok3', text: 'gamma', where: 'dictation', at: '' },
    ]);
  });
});
