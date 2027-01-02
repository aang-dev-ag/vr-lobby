import { describe, expect, it } from 'vitest';
import { cutWav } from './cutWav.ts';
import { sniffSound, wrapWav } from './sounds.ts';

const RATE = 8000;
/** So many seconds of a loud tone, silent from `quiet` for a tenth of a second. */
function tone(seconds: number, quiet: number): Uint8Array {
  const pcm = new Int16Array(seconds * RATE);
  for (let i = 0; i < pcm.length; i++) pcm[i] = i >= quiet * RATE && i < (quiet + 0.1) * RATE ? 0 : 9000 * (i % 2 ? 1 : -1);
  return wrapWav(RATE, 2, 1, new Uint8Array(pcm.buffer));
}
const samples = (wav: Uint8Array): Uint8Array => wav.subarray(44);

describe('cutting a long sound', () => {
  it('cuts where it is quiet, loses nothing, and makes each piece a sound of its own', () => {
    const whole = tone(10, 3.4);
    const pieces = cutWav(whole, 4 * RATE * 2);
    expect(pieces.length).toBeGreaterThan(2);
    expect(samples(pieces[0]).length / (RATE * 2)).toBeGreaterThan(3.4);
    expect(samples(pieces[0]).length / (RATE * 2)).toBeLessThan(3.5);
    expect(pieces.every((p) => p.length <= 4 * RATE * 2 && sniffSound(p) === 'audio/wav')).toBe(true);
    for (const piece of pieces) expect(new DataView(piece.buffer).getUint32(40, true)).toBe(piece.length - 44);
    expect(pieces.flatMap((p) => [...samples(p)])).toEqual([...samples(whole)]);
  });

  it('leaves alone what fits, and what is no WAV', () => {
    const short = tone(1, 0);
    expect(cutWav(short, short.length)).toEqual([short]);
    const other = new Uint8Array(100).fill(0xff);
    expect(cutWav(other, 10)).toEqual([other]);
  });
});
