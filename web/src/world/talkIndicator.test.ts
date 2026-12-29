import { describe, expect, it } from 'vitest';
import { meterLevel } from './talkIndicator.ts';

describe('meterLevel', () => {
  it('is empty for silence and full for loud speech', () => {
    expect(meterLevel(0)).toBe(0);
    expect(meterLevel(0.001)).toBe(0);
    expect(meterLevel(0.5)).toBe(1);
    expect(meterLevel(0.03)).toBeGreaterThan(0.4);
  });
});
