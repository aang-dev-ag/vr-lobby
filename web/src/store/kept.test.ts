import { describe, expect, it, vi } from 'vitest';

import { memoryBackend, type Backend } from './db.ts';
import { openKept, type Kept } from './kept.ts';
import { defineKind, createStore } from './store.ts';

function oldStorage(entries: Record<string, string>) {
  const data = new Map(Object.entries(entries));
  return {
    data,
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
  };
}

const personas = (...ids: string[]): string => JSON.stringify(ids.map((id) => ({ id, rev: 1 })));

async function open(backend: Backend, old: ReturnType<typeof oldStorage>): Promise<Kept> {
  return openKept({ backend: async () => backend, old });
}

describe('taking over localStorage', () => {
  it('copies every key once, lists item by item and secrets apart, and leaves the old values', async () => {
    const backend = memoryBackend();
    const old = oldStorage({
      'vr-lobby.comfort': '{"a":1}',
      'vr-lobby.lobby': '{"privateKeyJSON":"k"}',
      'vr-lobby.personas': personas('b', 'a'),
      'vr-lobby.reloadedFor': 'x',
      'somebody.else': 'y',
    });
    const { keys } = await open(backend, old);
    expect(keys.getItem('vr-lobby.comfort')).toBe('{"a":1}');
    expect(keys.getItem('vr-lobby.lobby')).toBe('{"privateKeyJSON":"k"}');
    expect(keys.getItem('vr-lobby.personas')).toBe(personas('b', 'a'));
    expect(keys.getItem('vr-lobby.reloadedFor')).toBeNull();
    expect((await backend.ofKind('records', 'persona')).map(([id]) => id)).toEqual(['a', 'b']);
    expect((await backend.ofKind('secrets', 'secret')).map(([id]) => id)).toEqual(['vr-lobby.lobby']);
    expect((await backend.ofKind('records', 'setting')).map(([id]) => id)).toEqual(['vr-lobby.comfort']);
    expect(old.data.size).toBe(5);
  });

  it('does not copy again over what was changed here', async () => {
    const backend = memoryBackend();
    const old = oldStorage({ 'vr-lobby.backdrop': 'void', 'vr-lobby.agent': 'pairing', 'vr-lobby.personas': personas('a') });
    const first = await open(backend, old);
    first.keys.setItem('vr-lobby.backdrop', 'aurora');
    first.keys.removeItem('vr-lobby.agent');
    first.keys.setItem('vr-lobby.personas', personas('b'));
    await first.store.stored();
    const second = await open(backend, old);
    expect(second.keys.getItem('vr-lobby.backdrop')).toBe('aurora');
    expect(second.keys.getItem('vr-lobby.agent')).toBeNull();
    expect(second.keys.getItem('vr-lobby.personas')).toBe(personas('b'));
  });

  it('takes what a build from before wrote since, without dropping list items added here', async () => {
    const backend = memoryBackend();
    const old = oldStorage({ 'vr-lobby.backdrop': 'void', 'vr-lobby.personas': personas('a'), 'vr-lobby.talkPick': 'list' });
    const kept = await open(backend, old);
    kept.keys.setItem('vr-lobby.personas', personas('a', 'mine'));
    old.data.set('vr-lobby.backdrop', 'marble');
    old.data.set('vr-lobby.personas', personas('a', 'theirs'));
    old.data.delete('vr-lobby.talkPick');
    kept.adoptOld();
    expect(kept.keys.getItem('vr-lobby.backdrop')).toBe('marble');
    expect(kept.keys.getItem('vr-lobby.personas')).toBe(personas('a', 'mine', 'theirs'));
    expect(kept.keys.getItem('vr-lobby.talkPick')).toBeNull();
  });
});

describe('collections and logs', () => {
  it('keeps records in the order they came, patches and removes them, and says so', async () => {
    const backend = memoryBackend();
    const kind = defineKind<{ name: string; n: number }>({ name: 'thing' });
    const store = createStore(backend);
    const things = await store.collection(kind);
    const changed: string[] = [];
    things.subscribe((id) => changed.push(id));
    things.put('z', { name: 'z', n: 1 });
    things.put('a', { name: 'a', n: 2 });
    things.patch('z', { n: 3 });
    expect(things.all().map(([id]) => id)).toEqual(['z', 'a']);
    await store.stored();
    expect((await createStore(backend).collection(kind)).all()).toEqual(things.all());
    expect(things.removeWhere((t) => t.n > 2)).toBe(1);
    expect(things.get('z')).toBeUndefined();
    expect(changed).toEqual(['z', 'a', 'z', 'z']);
  });

  it('writes what changes in one go in one transaction, in order, and more with the next', async () => {
    const backend = memoryBackend();
    const write = vi.spyOn(backend, 'write');
    const store = createStore(backend);
    const things = await store.collection(defineKind<number>({ name: 'thing' }));
    for (let i = 0; i < 100; i++) things.put(`t${i}`, i);
    things.put('t0', 7);
    things.remove('t1');
    await store.stored();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]![0]).toHaveLength(102);
    things.put('t2', 8);
    await store.stored();
    expect(write).toHaveBeenCalledTimes(2);
    const onDisk = (await backend.ofKind('records', 'thing')).map(([id, row]) => [id, (row as { value: number }).value]);
    expect(Object.fromEntries(onDisk)).toEqual(Object.fromEntries(things.all()));
  });

  it('drops the oldest of a log, pages it newest first and clears it', async () => {
    const log = createStore(memoryBackend()).log<number>('activity', 3);
    for (const n of [1, 2, 3, 4]) await log.append(n);
    const first = await log.page({ limit: 2 });
    expect(first.map((e) => e.value)).toEqual([4, 3]);
    expect((await log.page({ before: first[1]!.seq })).map((e) => e.value)).toEqual([2]);
    expect(await log.clear((n) => n > 2)).toBe(2);
    expect((await log.page()).map((e) => e.value)).toEqual([2]);
  });
});
