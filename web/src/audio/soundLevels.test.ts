import { describe, expect, it } from 'vitest';
import { SoundLevels } from './soundLevels.ts';

function levels(start = '') {
  let kept = start;
  const storage = { read: () => kept, write: (value: string) => void (kept = value) };
  return { levels: new SoundLevels(storage), reopen: () => new SoundLevels(storage) };
}

describe('SoundLevels', () => {
  it('is as loud as made until the player sets it, and remembers that', () => {
    const { levels: a, reopen } = levels();
    expect(a.gain('screen:c1')).toBe(1);
    a.set('screen:c1', { volume: 0.5 });
    a.set('world:bell', { muted: true });
    expect(reopen().gain('screen:c1')).toBe(0.5);
    expect(reopen().gain('world:bell')).toBe(0);
    expect(reopen().get('world:bell')).toEqual({ volume: 1, muted: true });
  });

  it('offers a mute button and a volume slider that set it', () => {
    const { levels: a } = levels();
    const [mute, volume] = a.options('agent:x');
    if (mute?.kind !== 'button' || volume?.kind !== 'slider') throw new Error('not a button and a slider');
    volume.set(1.5);
    mute.press!();
    expect(a.get('agent:x')).toEqual({ volume: 1.5, muted: true });
    expect(a.options('agent:x')[0]).toMatchObject({ label: 'Unmute sound' });
  });

  it('starts over from storage that holds something else', () => {
    expect(levels('not json').levels.gain('a')).toBe(1);
    expect(levels('{"a":1}').levels.gain('a')).toBe(1);
  });
});
