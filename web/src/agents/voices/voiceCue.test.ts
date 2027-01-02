import { describe, expect, it } from 'vitest';
import { MAX_LEAD_S, WordTime } from './voiceCue.ts';

describe('the way to the friend’s page', () => {
  it('takes their clock from the quickest answer, and begins as far ahead as the longest way of late', () => {
    const word = new WordTime();
    expect([word.seconds, word.aheadMs]).toEqual([0, null]);
    // Their clock is 5000 ahead. A way of 20 ms each, then one of 120 there and 20 back.
    word.took(1000, 6020, 1040);
    expect(word.aheadMs).toBe(5000);
    expect(word.seconds).toBeCloseTo(0.04);
    word.took(2000, 7120, 2140);
    expect(word.aheadMs).toBe(5000);
    expect(word.seconds).toBeCloseTo(0.14);
    word.took(3000, 9000, 9000);
    expect(word.seconds).toBe(MAX_LEAD_S);
    // They are forgotten in time.
    for (let i = 0; i < 5; i++) word.took(10_000, 15_020, 10_040);
    expect(word.seconds).toBeCloseTo(0.04);
  });

  it('is half of the way there and back for a page that does not say its clock', () => {
    const word = new WordTime();
    for (const ms of [80, 900, 60]) word.took(0, undefined, ms);
    expect([word.seconds, word.aheadMs]).toEqual([0.04, null]);
  });
});
