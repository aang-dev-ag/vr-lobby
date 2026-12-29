import { describe, expect, it } from 'vitest';
import { DEFAULT_AUDIO_MIX, levelOf, parseAudioMix, serializeAudioMix } from './audioMix.ts';

describe('the stored sound levels', () => {
  it('are the defaults when nothing usable is stored: own screen silent, the friend\'s on', () => {
    for (const raw of ['', 'nonsense', '[]', 'null', '{"remoteScreen":7}']) expect(parseAudioMix(raw)).toEqual(DEFAULT_AUDIO_MIX);
    expect(levelOf(DEFAULT_AUDIO_MIX.localScreen)).toBe(0);
    expect(levelOf(DEFAULT_AUDIO_MIX.remoteScreen)).toBe(0.8);
  });

  it('are kept within their range, each field by itself', () => {
    const mix = parseAudioMix('{"remoteScreen":{"gain":9,"muted":"yes"},"localScreen":{"gain":-1,"muted":false}}');
    expect(mix.remoteScreen).toEqual({ gain: 1.5, muted: false });
    expect(mix.localScreen).toEqual({ gain: 0, muted: false });
    expect(parseAudioMix('{"localScreen":{"gain":null}}').localScreen).toEqual(DEFAULT_AUDIO_MIX.localScreen);
  });

  it('come back as they were stored, beside what another build stored there', () => {
    const mix = { remoteScreen: { gain: 1.2, muted: true }, localScreen: { gain: 0.3, muted: false } };
    const raw = serializeAudioMix(mix, '{"v":1,"peerVoice":{"gain":2},"remoteScreen":{"gain":0.1}}');
    expect(parseAudioMix(raw)).toEqual(mix);
    expect(JSON.parse(raw)).toMatchObject({ v: 1, peerVoice: { gain: 2 } });
  });
});
