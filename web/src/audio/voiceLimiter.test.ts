import { describe, expect, it } from 'vitest';
import { limited, limiterCurve, VOICE_LIMIT, voiceBus } from './voiceLimiter.ts';

/** What the browser's wave shaper gives for a sample: between the two nearest points of the curve, the ends beyond. */
function shaped(curve: Float32Array, x: number): number {
  const at = ((Math.max(-1, Math.min(1, x)) + 1) / 2) * (curve.length - 1);
  const low = Math.floor(at);
  const high = Math.min(curve.length - 1, low + 1);
  return curve[low]! + (curve[high]! - curve[low]!) * (at - low);
}

describe('the limiter of agents’ voices', () => {
  it('leaves a voice under the knee exactly as it is', () => {
    for (const sample of [0, 0.01, -0.3, 0.5, VOICE_LIMIT.knee, -VOICE_LIMIT.knee]) expect(limited(sample)).toBe(sample);
  });

  it('never lets anything out above full scale, however loud it goes in', () => {
    for (const sample of [0.71, 0.9, 1, 1.5, 2, 4, 7.5, 8, 100, -1, -4, -100]) {
      const out = limited(sample);
      expect(Math.abs(out)).toBeLessThanOrEqual(VOICE_LIMIT.ceiling);
      expect(Math.sign(out)).toBe(Math.sign(sample));
    }
    // A voice at full scale loses about a decibel at its peaks; one twice as loud ends just under full scale.
    expect(VOICE_LIMIT.ceiling).toBeLessThan(1);
    expect(20 * Math.log10(limited(1))).toBeGreaterThan(-1.5);
    expect(limited(2)).toBeGreaterThan(0.97);
  });

  it('bends over without a corner or a step: louder in is never quieter out', () => {
    let before = limited(0);
    for (let sample = 0.001; sample <= VOICE_LIMIT.headroom; sample += 0.001) {
      const out = limited(sample);
      expect(out).toBeGreaterThanOrEqual(before);
      // Never steeper than the sound itself, so nothing is made louder.
      expect(out - before).toBeLessThanOrEqual(0.001 + 1e-9);
      before = out;
    }
  });

  it('is drawn finely enough that the shaper does what the curve says, for the voice of a loud engine near the head', () => {
    const curve = limiterCurve();
    expect(curve).toHaveLength(VOICE_LIMIT.points);
    expect(curve[(VOICE_LIMIT.points - 1) / 2]).toBe(0);
    // A full-scale sine at each loudness a voice can reach: both volumes at their most, and the near ear's gain on top.
    for (const loudness of [0.25, 1, 2, 4, 6]) {
      let peak = 0;
      for (let n = 0; n < 4800; n++) {
        const sample = loudness * Math.sin((2 * Math.PI * 220 * n) / 48_000);
        const out = shaped(curve, sample / VOICE_LIMIT.headroom);
        expect(out).toBeCloseTo(limited(sample), 3);
        peak = Math.max(peak, Math.abs(out));
      }
      expect(peak).toBeLessThanOrEqual(VOICE_LIMIT.ceiling + 1e-6);
      if (loudness <= VOICE_LIMIT.knee) expect(peak).toBeCloseTo(loudness, 3);
    }
    // Louder than there is room for: held at the end of the curve, still under full scale.
    expect(Math.abs(shaped(curve, 5))).toBeLessThan(1);
  });

  it('is one for a page’s audio, and stands between the voices and the output', () => {
    const made: Array<{ kind: string; to: unknown; gain: { value: number }; curve: Float32Array | null; oversample: string }> = [];
    const node = (kind: string) => {
      const n = { kind, to: null as unknown, gain: { value: 1 }, curve: null as Float32Array | null, oversample: 'none', connect: <T>(to: T): T => ((n.to = to), to) };
      made.push(n);
      return n;
    };
    const ctx = { destination: { kind: 'out' }, createGain: () => node('gain'), createWaveShaper: () => node('shaper') } as unknown as AudioContext;
    const bus = voiceBus(ctx);
    expect(voiceBus(ctx)).toBe(bus);
    expect(made.map((n) => n.kind)).toEqual(['shaper', 'gain']);
    const [shaper, gain] = made;
    expect(bus).toBe(gain);
    expect(gain!.gain.value).toBe(1 / VOICE_LIMIT.headroom);
    expect(gain!.to).toBe(shaper);
    expect(shaper!.to).toBe(ctx.destination);
    expect(shaper!.curve).toHaveLength(VOICE_LIMIT.points);
    expect(shaper!.oversample).toBe('2x');
  });
});
