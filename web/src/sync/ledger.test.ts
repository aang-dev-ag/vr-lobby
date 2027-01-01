import { describe, expect, it } from 'vitest';

import { bury, conflicts, merge, observe, pick, removed, same, valuesOf, type Entry, type Item } from './ledger.ts';

const item = (fields: Record<string, unknown>, born = ''): Item => ({ born, fields });
/** Two browsers that hold the same thing. */
function agreed(fields: Record<string, unknown>): [Entry, Entry] {
  const a = observe(undefined, item(fields), 'a');
  const b = merge(undefined, a);
  return [a, b];
}
/** Each hears the other, as on joining. */
const exchange = (a: Entry, b: Entry): [Entry, Entry] => [merge(a, b), merge(b, a)];

describe('merging shared things', () => {
  it('takes the only change, and changes of different fields, without asking', () => {
    let [a, b] = agreed({ name: 'x', colour: 'red' });
    a = observe(a, item({ name: 'y', colour: 'red' }), 'a');
    b = observe(b, item({ name: 'x', colour: 'blue' }), 'b');
    [a, b] = exchange(a, b);
    expect(valuesOf(a)).toEqual({ name: 'y', colour: 'blue' });
    expect(valuesOf(b)).toEqual(valuesOf(a));
    expect(conflicts(a)).toEqual([]);
  });

  it('keeps each value where both changed one field, until a pick, which counts for both', () => {
    let [a, b] = agreed({ name: 'x' });
    a = observe(a, item({ name: 'mine' }), 'a');
    b = observe(b, item({ name: 'theirs' }), 'b');
    [a, b] = exchange(a, b);
    expect([valuesOf(a).name, valuesOf(b).name]).toEqual(['mine', 'theirs']);
    expect([conflicts(a), conflicts(b)]).toEqual([['name'], ['name']]);
    a = pick(a, 'name', 'theirs', 'a');
    b = merge(b, a);
    expect([valuesOf(a).name, valuesOf(b).name]).toEqual(['theirs', 'theirs']);
    expect([conflicts(a), conflicts(b)]).toEqual([[], []]);
    expect(same(merge(a, b), a)).toBe(true);
  });

  it('asks nothing when both made the same change, and later takes a change of one of them', () => {
    let [a, b] = agreed({ n: 1 });
    a = observe(a, item({ n: 2 }), 'a');
    b = observe(b, item({ n: 2 }), 'b');
    [a, b] = exchange(a, b);
    a = observe(a, item({ n: 3 }), 'a');
    [a, b] = exchange(a, b);
    expect(valuesOf(b)).toEqual({ n: 3 });
    expect(conflicts(b)).toEqual([]);
  });

  it('keeps a removed thing removed, whatever the other did to it meanwhile, and lets the id be used again', () => {
    let [a, b] = agreed({ n: 1 });
    a = bury(a, a.born);
    b = observe(b, item({ n: 2 }), 'b');
    [a, b] = exchange(a, b);
    expect([removed(a), removed(b)]).toEqual([true, true]);
    a = observe(a, item({ n: 9 }, 'second'), 'a');
    [a, b] = exchange(a, b);
    expect([removed(b), valuesOf(b).n]).toEqual([false, 9]);
  });

  it('takes off a field that was taken off, and compares two things made apart under one id', () => {
    let [a, b] = agreed({ n: 1, label: 'l' });
    a = observe(a, item({ n: 1 }), 'a');
    b = merge(b, a);
    expect(valuesOf(b)).toEqual({ n: 1 });
    const [c, d] = exchange(observe(undefined, item({ n: 1 }, 'c'), 'a'), observe(undefined, item({ n: 2 }, 'd'), 'b'));
    expect([c.born, d.born]).toEqual(['c', 'c']);
    expect(conflicts(c)).toEqual(['n']);
  });

  it('keeps a thing removed that was made and removed more often than removals are remembered', () => {
    // A game builds its things anew at every start: one id, many lives. `born` in an order that is not the order of time.
    const lives = Array.from({ length: 80 }, (_, n) => `${(n * 7) % 80}`.padStart(2, '0'));
    let a: Entry | undefined;
    let b: Entry | undefined;
    for (const born of lives) {
      a = bury(observe(a, item({ shape: 'rung' }, born), 'a'), born);
      expect(removed(a), born).toBe(true);
      [a, b] = [merge(a, b ?? a), merge(b, a)];
      expect(removed(a), born).toBe(true);
      expect(removed(b), born).toBe(true);
      expect(same(a, b)).toBe(true);
    }
    // The other side removes the last life too, having heard of other removals: still removed, on both.
    const last = '99';
    a = observe(a, item({ shape: 'rung' }, last), 'a');
    b = bury(merge(b, a), last);
    for (const born of ['a0', 'a1', 'a2']) b = { ...b, dead: [...b.dead, born] };
    [a, b] = exchange(a, b);
    expect(removed(a)).toBe(true);
    expect(removed(b)).toBe(true);
  });

  it('knows the copy a friend kept as an old one after a game was started over many times without them', () => {
    // Before this page noticed that the friend had gone: each life was written down. `born` in no order of time.
    let [host, guest] = [observe(undefined, item({ pos: 0 }, 'zz'), 'a'), undefined as Entry | undefined];
    for (let n = 0; n < 70; n++) host = observe(host, item({ pos: 0 }, `m${(n * 7) % 70}`), 'a');
    host = observe(host, item({ pos: 1 }, 'kept'), 'a');
    guest = observe(merge(undefined, host), item({ pos: 2 }, 'kept'), 'b');
    host = merge(host, guest);
    for (let n = 0; n < 34; n++) host = observe(host, item({ pos: 0 }, `${n % 2 ? 'a' : 'x'}${n}`), 'a');
    host = observe(host, item({ pos: 5 }, host.born), 'a');
    [host, guest] = exchange(host, guest);
    expect([valuesOf(host), valuesOf(guest)]).toEqual([{ pos: 5 }, { pos: 5 }]);
    expect([conflicts(host), conflicts(guest)]).toEqual([[], []]);
  });
});
