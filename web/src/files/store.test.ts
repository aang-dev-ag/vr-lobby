import { expect, it } from 'vitest';
import { createFileStore, memoryShelf } from './store.ts';

const HOUR = 3_600_000;
const file = (text: string): Blob => new Blob([text], { type: 'text/plain' });

it('a file is named by what is in it and stays for as long as one owner keeps it', async () => {
  const store = createFileStore(memoryShelf());
  const [a, b] = [await store.put(file('a')), await store.put(file('b'))];
  expect(await store.put(file('a'))).toBe(a);
  expect(await (await store.get(a))!.text()).toBe('a');
  await store.keep('plugin', [a, b]);
  await store.keep('share', [b]);
  // Just arrived, and kept by nobody yet.
  const c = await store.put(file('c'));
  await store.keep('plugin', []);
  expect([await store.has(a), await store.has(b), await store.has(c)]).toEqual([false, true, true]);
  await store.keep('share', [c]);
  expect([await store.has(b), await store.has(c)]).toEqual([false, true]);
});

it('what a page left behind without an owner is deleted a day later', async () => {
  let time = 0;
  const shelf = memoryShelf(() => time);
  const first = createFileStore(shelf, () => time);
  const [kept, left] = [await first.put(file('kept')), await first.put(file('left'))];
  await first.keep('plugin', [kept]);
  time = 2 * HOUR;
  const second = createFileStore(shelf, () => time);
  await second.keep('share', []);
  expect(await second.has(left)).toBe(true);
  time = 48 * HOUR;
  const third = createFileStore(shelf, () => time);
  await third.keep('share', []);
  expect([await third.has(kept), await third.has(left)]).toEqual([true, false]);
});
