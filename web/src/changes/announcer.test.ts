import { describe, expect, it, vi } from 'vitest';
import { ANNOUNCED_KEY, Announcer } from './announcer.ts';
import type { Change } from './log.ts';

const newest: Change = { id: 'c2', at: '2026-12-29T00:00:00Z', who: 'Sam', title: 'A new thing', tryIt: '' };

function setup(updated: boolean, announced?: string) {
  const items = new Map(announced ? [[ANNOUNCED_KEY, announced]] : []);
  const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
  const param = { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} };
  const node = () => ({ gain: { ...param }, frequency: { ...param }, context: null as unknown, connect: (to: unknown) => to, start() {}, stop() {} });
  const gains: ReturnType<typeof node>[] = [];
  const ctx = {
    state: 'running',
    currentTime: 0,
    destination: {},
    createGain: () => {
      const g = node();
      g.context = ctx;
      gains.push(g);
      return g;
    },
    createOscillator: node,
  } as unknown as AudioContext;
  const audio = vi.fn<() => AudioContext | null>(() => ctx);
  const caption = vi.fn();
  const play = vi.fn(() => Promise.resolve());
  const chosen = { on: true, volume: 1 };
  const chime = vi.fn();
  const announcer = new Announcer(updated, newest, { settings: () => ({ ...chosen }), audio, caption }, storage, play, chime);
  return { announcer, audio, caption, play, chime, chosen, items, gains };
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

  it('says nothing to a player who switched it off, then or later', () => {
    const { announcer, caption, play, chosen } = setup(true);
    chosen.on = false;
    announcer.update(true, 0);
    chosen.on = true;
    announcer.update(true, 5000);
    expect(play).not.toHaveBeenCalled();
    expect(caption).not.toHaveBeenCalled();
  });

  it('tries out a new loudness with the chime, and follows it from then on', () => {
    const { announcer, chime, chosen, gains } = setup(false);
    announcer.update(true, 0);
    expect(chime).not.toHaveBeenCalled();
    chosen.volume = 0.25;
    announcer.update(true, 10);
    announcer.update(true, 20);
    expect(chime).toHaveBeenCalledTimes(1);
    expect(gains[0].gain.value).toBe(0.25);
    chosen.on = false;
    announcer.update(true, 30);
    expect(gains[0].gain.value).toBe(0);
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
