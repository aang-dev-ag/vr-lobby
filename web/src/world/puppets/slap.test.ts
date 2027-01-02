import { describe, expect, it } from 'vitest';
import { SLAP_AGAIN_MS, SlapDetector, type SlapTarget } from './slap.ts';

const puppet: SlapTarget = { id: 'p1', own: true, pos: [0, 1.5, 0] };

/** A hand that comes from the side at `speed` metres a second, looked at 72 times a second. */
function swing(detector: SlapDetector, speed: number, fromMs = 0): number {
  let hits = 0;
  for (let i = 0, x = 0.5; x > 0; i++, x -= speed / 72) hits += detector.update([[x, 1.5, 0], null], [puppet], fromMs + (i * 1000) / 72).length;
  return hits;
}

describe('a slap', () => {
  it('is a fast hand at the head, counted once', () => {
    expect(swing(new SlapDetector(), 2)).toBe(1);
  });

  it('is not a touch, nor a jump of the tracking', () => {
    expect(swing(new SlapDetector(), 0.4)).toBe(0);
    const detector = new SlapDetector();
    detector.update([[0.6, 1.5, 0]], [puppet], 0);
    expect(detector.update([[0.05, 1.5, 0]], [puppet], 14)).toEqual([]);
  });

  it('can be given again', () => {
    const detector = new SlapDetector();
    expect(swing(detector, 2)).toBe(1);
    expect(swing(detector, 2, SLAP_AGAIN_MS + 500)).toBe(1);
  });
});
