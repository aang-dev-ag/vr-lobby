import { expect, it, vi } from 'vitest';
import { createExchange, MAX_SAY_CHARS, type Exchange } from './exchange.ts';

function pair() {
  let waiting: number | null = 0;
  const ends: Exchange[] = [];
  const make = (to: number): Exchange => createExchange({ send: (chunk) => ends[to]?.receive(structuredClone(chunk)), line: { queued: () => waiting, drained: async () => {} } });
  ends.push(make(1), make(0));
  return { a: ends[0]!, b: ends[1]!, wait: (bytes: number | null) => (waiting = bytes) };
}

it('two copies of a plugin find each other and talk, and hear nothing of another\'s', () => {
  const { a, b, wait } = pair();
  const mine = a.open('tv', 'h1');
  const here = vi.fn();
  mine.onPeer(here);
  mine.started();
  expect(here).not.toHaveBeenCalled();
  const theirs = b.open('tv', 'h1');
  const heard = vi.fn();
  const other = vi.fn();
  theirs.onMessage(heard);
  b.open('golf', 'h1').onMessage(other);
  theirs.started();
  expect(here).toHaveBeenLastCalledWith(true);
  const late = vi.fn();
  theirs.onPeer(late);
  expect(late).toHaveBeenCalledWith(true);

  expect(mine.say({ channel: 3 })).toBe(true);
  expect(heard).toHaveBeenCalledWith({ channel: 3 });
  expect(other).not.toHaveBeenCalled();

  expect(mine.say('x'.repeat(MAX_SAY_CHARS))).toBe(false);
  expect(mine.say(undefined)).toBe(false);
  wait(1e6);
  expect(mine.say(1)).toBe(false);
  wait(null);
  expect(mine.say(1)).toBe(false);

  expect([a.theirHash('tv'), a.theirHash('golf')]).toEqual(['h1', null]);
  theirs.close();
  expect(a.theirHash('tv')).toBeNull();
  expect(here).toHaveBeenLastCalledWith(false);
});

it('one that throws as it hears something does not stop the others', () => {
  const { a, b } = pair();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const copy = b.open('tv', 'h1');
  const second = vi.fn();
  copy.onMessage(() => {
    throw new Error('no');
  });
  copy.onMessage(second);
  a.open('tv', 'h1').say(1);
  expect(second).toHaveBeenCalledWith(1);
  error.mockRestore();
});
