import { describe, expect, it, vi } from 'vitest';
import { ANNOUNCED_KEY, Announcer } from './announcer.ts';
import type { Change } from './log.ts';

const newest: Change = { id: 'c2', at: '2026-12-29T00:00:00Z', who: 'Sam', title: 'A new thing', tryIt: '' };

function setup(updated: boolean, announced?: string) {
  const items = new Map(announced ? [[ANNOUNCED_KEY, announced]] : []);
  const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
  const ctx = { state: 'running' } as AudioContext;
  const audio = vi.fn<() => AudioContext | null>(() => ctx);
  const caption = vi.fn();
  const play = vi.fn(() => Promise.resolve());
  const announcer = new Announcer(updated, newest, { audio, caption }, storage, play);
  return { announcer, audio, caption, play, items };
}

describe('the announcement of an update', () => {
  it('sounds once, after the page has been ready for a moment', () => {
    const { announcer, caption, play } = setup(true);
    announcer.update(true, 0);
    announcer.update(true, 1000);
    expect(play).not.toHaveBeenCalled();
    announcer.update(true, 2500);
    announcer.update(true, 9000);
    expect(play).toHaveBeenCalledTimes(1);
    expect(caption).toHaveBeenCalledWith('Lobby updated: A new thing');
  });

  it('waits while there is no sound to say it with', () => {
    const { announcer, audio, play } = setup(true);
    announcer.update(true, 0);
    audio.mockReturnValueOnce(null);
    announcer.update(true, 3000);
    announcer.update(true, 4000);
    expect(play).not.toHaveBeenCalled();
    announcer.update(true, 6500);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('is not made on a page load, nor twice for the same change', () => {
    for (const { announcer, play, items } of [setup(false), setup(true, 'c2')]) {
      announcer.update(true, 0);
      announcer.update(true, 5000);
      expect(play).not.toHaveBeenCalled();
      expect(items.get(ANNOUNCED_KEY)).toBe('c2');
    }
  });
});
