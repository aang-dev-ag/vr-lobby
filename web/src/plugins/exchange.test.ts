import { expect, it, vi } from 'vitest';
import { createExchange, MAX_SAY_CHARS, type Exchange } from './exchange.ts';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function pair(files: Record<string, string> = {}) {
  let waiting: number | null = 0;
  const ends: Exchange[] = [];
  const make = (to: number, file: (hash: string) => Promise<string | null>): Exchange =>
    createExchange({ send: (chunk) => ends[to]?.receive(structuredClone(chunk)), line: { queued: () => waiting, drained: async () => {} }, file, askMs: 5000 });
  ends.push(make(1, async () => null), make(0, async (hash) => files[hash] ?? null));
  return { a: ends[0]!, b: ends[1]!, wait: (bytes: number | null) => (waiting = bytes) };
}

it('two copies of a plugin find each other and talk, and hear nothing of another\'s', () => {
  const { a, b, wait } = pair();
  const mine = a.open('tv');
  const here = vi.fn();
  mine.onPeer(here);
  mine.started();
  expect(here).not.toHaveBeenCalled();
  const theirs = b.open('tv');
  const heard = vi.fn();
  const other = vi.fn();
  theirs.onMessage(heard);
  b.open('golf').onMessage(other);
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

  theirs.close();
  expect(here).toHaveBeenLastCalledWith(false);
});

it('one that throws as it hears something does not stop the others', () => {
  const { a, b } = pair();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const copy = b.open('tv');
  const second = vi.fn();
  copy.onMessage(() => {
    throw new Error('no');
  });
  copy.onMessage(second);
  a.open('tv').say(1);
  expect(second).toHaveBeenCalledWith(1);
  error.mockRestore();
});

it('a file the address has no more comes from the friend, whole', async () => {
  const text = 'é"\\'.repeat(20_000);
  const { a, b, wait } = pair({ h1: text });
  expect(await a.ask('h1')).toBe(text);
  expect(await a.ask('h2')).toBeNull();
  const open = a.ask('h1');
  a.peerLeft();
  expect(await open).toBeNull();
  wait(null);
  expect(await a.ask('h1')).toBeNull();
  await tick();
  b.peerLeft();
});
