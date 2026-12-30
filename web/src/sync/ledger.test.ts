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
});
