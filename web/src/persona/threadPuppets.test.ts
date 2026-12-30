import { describe, expect, it } from 'vitest';
import { threadOf, threadState, type ThreadPuppets } from './threadPuppets.ts';

const threads: ThreadPuppets = { list: () => [{ agent: 'a1', name: 'Mason', body: 'b7' }], say: () => undefined };

describe('thread puppets as the friend is told of them', () => {
  it('runs with its body and is granted', () => {
    expect(threadState(threads)).toMatchObject({ running: [{ id: 'guest:a1', name: 'Mason', rev: 0, bodies: ['b7'] }], granted: [{ id: 'guest:a1', rev: 0 }] });
    expect(threadState(undefined)).toEqual({ running: [], granted: [], key: '' });
  });

  it('is found by the id a voice message names, while it is there', () => {
    expect(threadOf(threads, 'guest:a1')).toBe('a1');
    expect(threadOf(threads, 'guest:a2')).toBeUndefined();
    expect(threadOf(threads, 'a1')).toBeUndefined();
  });
});
