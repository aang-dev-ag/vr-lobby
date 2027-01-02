import { describe, expect, it, vi } from 'vitest';
import { fetchCode, findCode, hashOf, type Copies } from './code.ts';
import { createGuard } from './guard.ts';

const URL_ = 'https://example.org/tv.js';
const copiesOf = (...all: Array<[string, string]>): Copies & { all: Map<string, string> } => {
  const map = new Map(all);
  return { all: map, get: async (hash) => map.get(hash) ?? null, put: async (hash, text) => void map.set(hash, text), only: async () => {} };
};

describe('which file runs', () => {
  it('is the one that was added, from wherever it still is', async () => {
    const hash = await hashOf('one');
    const changed = async () => ({ text: 'two', hash: await hashOf('two') });
    const same = vi.fn(async () => ({ text: 'one', hash }));
    const nobody = async () => null;

    const copies = copiesOf();
    expect(await findCode(URL_, hash, { copies, fetched: same, fromFriend: nobody })).toBe('one');
    // From then on without the network.
    expect(await findCode(URL_, hash, { copies, fetched: same, fromFriend: nobody })).toBe('one');
    expect(same).toHaveBeenCalledTimes(1);

    expect(await findCode(URL_, hash, { copies: copiesOf(), fetched: changed, fromFriend: async () => 'one' })).toBe('one');
    await expect(findCode(URL_, hash, { copies: copiesOf(), fetched: changed, fromFriend: nobody })).rejects.toThrow(/has changed/);
    await expect(findCode(URL_, hash, { copies: copiesOf(), fetched: changed, fromFriend: async () => 'three' })).rejects.toThrow(/has changed/);
    // A copy that is not what it says is no copy.
    expect(await findCode(URL_, hash, { copies: copiesOf([hash, 'broken']), fetched: same, fromFriend: nobody })).toBe('one');
  });

  it('is said in words when there is none at the address', async () => {
    const answers = (body: string, status = 200) => (async () => new Response(body, { status })) as typeof fetch;
    await expect(fetchCode(URL_, answers('<!DOCTYPE html><p>'))).rejects.toThrow(/web page/);
    await expect(fetchCode(URL_, answers('', 404))).rejects.toThrow(/404/);
    await expect(fetchCode(URL_, (async () => Promise.reject(new TypeError('x'))) as typeof fetch)).rejects.toThrow(/does not answer/);
    expect((await fetchCode(URL_, answers('export {}'))).text).toBe('export {}');
  });
});

it('the guard names what a page never came back from, and nothing of a page that went in good order', () => {
  const kept = new Map<string, string>();
  const box = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
  const first = createGuard(box);
  first.begin('a');
  first.begin('b');
  first.begin('b');
  first.end('a');
  first.end('b');
  const second = createGuard(box);
  expect(second.stuck).toEqual(['b']);
  second.begin('c');
  second.clear();
  expect(createGuard(box).stuck).toEqual([]);
});
