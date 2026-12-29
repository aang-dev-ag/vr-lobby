import { describe, expect, it } from 'vitest';
import { CLIP_RATE, StreamResampler, isSilent } from './clip.ts';

const tone = (hz: number, rate: number, sec: number, gain = 0.5): Float32Array =>
  Float32Array.from({ length: Math.round(rate * sec) }, (_, i) => gain * Math.sin((2 * Math.PI * hz * i) / rate));

function resample(input: Float32Array, rate: number, piece = input.length): Float32Array {
  const r = new StreamResampler(rate);
  const out: number[] = [];
  for (let i = 0; i < input.length; i += piece) out.push(...r.push(input.subarray(i, i + piece)));
  out.push(...r.flush());
  return Float32Array.from(out);
}

/** Loudness away from both ends, where the filter runs in and out. */
function rms(samples: Float32Array): number {
  const mid = samples.subarray(200, samples.length - 200);
  return Math.sqrt(mid.reduce((sum, s) => sum + s * s, 0) / mid.length);
}

describe('StreamResampler', () => {
  it.each([48_000, 44_100, 16_000, 8000])('keeps a voice tone in time and level from %i Hz', (rate) => {
    const out = resample(tone(440, rate, 0.5), rate);
    expect(Math.abs(out.length - CLIP_RATE / 2)).toBeLessThanOrEqual(1);
    const want = tone(440, CLIP_RATE, 0.5);
    for (let i = 200; i < out.length - 200; i++) expect(Math.abs(out[i] - want[i])).toBeLessThan(0.01);
  });

  it('removes what 16 kHz cannot carry, instead of folding it into the speech', () => {
    expect(rms(resample(tone(11_000, 48_000, 0.5), 48_000))).toBeLessThan(0.002);
    expect(rms(resample(tone(3000, 48_000, 0.5), 48_000))).toBeCloseTo(0.5 / Math.SQRT2, 2);
  });

  it.each([1, 7, 128, 1024])('gives the same in pieces of %i as in one', (piece) => {
    for (const rate of [48_000, 44_100]) {
      const input = tone(700, rate, 0.1);
      const whole = resample(input, rate);
      const pieces = resample(input, rate, piece);
      expect(pieces.length).toBe(whole.length);
      whole.forEach((s, i) => expect(pieces[i]).toBeCloseTo(s, 5));
    }
  });
});

describe('isSilent', () => {
  it('tells a word in a quiet room from the quiet room', () => {
    const room = Float32Array.from({ length: CLIP_RATE }, (_, i) => 0.001 * Math.sin(i));
    expect(isSilent(room)).toBe(true);
    expect(isSilent(new Float32Array(0))).toBe(true);
    room.set(tone(200, CLIP_RATE, 0.15, 0.05), 6000);
    expect(isSilent(room)).toBe(false);
  });
});
