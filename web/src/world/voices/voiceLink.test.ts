import { describe, expect, it, vi } from 'vitest';
import type { PageMessage } from '../bridgeV2.ts';
import { SAMPLE_TIMEOUT_MS, createVoiceFrames, readVoiceState } from './voiceLink.ts';

const linked = (capabilities: string[] = ['puppet_voices']) => {
  const sent: PageMessage[] = [];
  const frames = createVoiceFrames((frame) => (sent.push(frame), true));
  frames.welcome(capabilities);
  return { sent, ...frames };
};

describe('the voice frames of the bridge', () => {
  it('keeps of a state only what is sound', () => {
    expect(readVoiceState(null)).toBeNull();
    expect(readVoiceState({ available: true, voices: ['alan', '../x', 5, 'alan'], usual: 'alan', puppets: { p1: 'alba', p2: 'a b' }, problem: 'no\u0000pe' })).toEqual({
      available: true,
      voices: ['alan'],
      usual: 'alan',
      puppets: { p1: 'alba' },
      problem: readVoiceState({ problem: 'no\u0000pe' })!.problem,
    });
    expect(readVoiceState({})).toEqual({ available: false, voices: [], puppets: {} });
  });

  it('sends nothing to a bridge from before, and listens to none of it', () => {
    const { sent, link, frames } = linked(['settings']);
    expect(link.can).toBe(false);
    expect(link.set('p1', 'alan')).toBe(false);
    frames['voice.state']!({ state: { available: true, voices: ['alan'], puppets: {} } });
    expect(link.state).toBeNull();
    expect(sent).toEqual([]);
    return expect(link.sample('alan')).rejects.toThrow('update');
  });

  it('sets a puppet’s voice and takes the state that comes back', () => {
    const { sent, link, frames, gone } = linked();
    const before = link.revision;
    expect(link.set('p1', 'alan')).toBe(true);
    expect(link.set('p1', null)).toBe(true);
    expect(sent).toEqual([{ type: 'voice.set', puppet: 'p1', voice: 'alan' }, { type: 'voice.set', puppet: 'p1' }]);
    frames['voice.state']!({ state: { available: true, voices: ['alan'], puppets: { p1: 'alan' } } });
    expect(link.state?.puppets).toEqual({ p1: 'alan' });
    expect(link.revision).toBeGreaterThan(before);
    gone();
    expect(link.state).toBeNull();
    expect(link.can).toBe(false);
  });

  it('answers each sample with its sound, or with why there is none', async () => {
    vi.useFakeTimers();
    const { sent, link, frames, gone } = linked();
    const first = link.sample('alan');
    const second = link.sample(null);
    const third = link.sample('alba');
    const fourth = link.sample('alba');
    expect(sent.map((f) => (f.type === 'voice.sample' ? [f.id, f.voice] : []))).toEqual([['s1', 'alan'], ['s2', undefined], ['s3', 'alba'], ['s4', 'alba']]);
    frames['voice.sound']!({ sound: { id: 's2', error: 'replaced by a newer sample' } });
    frames['voice.sound']!({ sound: { id: 's1', audio_b64: btoa('RIFF'), mime: 'audio/wav' } });
    await expect(first).resolves.toEqual(Uint8Array.from([82, 73, 70, 70]));
    await expect(second).rejects.toThrow('replaced');
    vi.advanceTimersByTime(SAMPLE_TIMEOUT_MS);
    await expect(third).rejects.toThrow('No sample came');
    gone();
    await expect(fourth).rejects.toThrow();
    vi.useRealTimers();
  });
});
