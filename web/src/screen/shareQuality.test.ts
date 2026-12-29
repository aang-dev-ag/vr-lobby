import { describe, expect, it } from 'vitest';
import { DEFAULT_SCREEN_LIMITS, FORWARDED_BITRATE, SHARE_TIERS, ShareGovernor, encodingFor } from './shareQuality.ts';

/** Feeds `seconds` of frames at `fps`; returns how often the governor stepped down. */
function run(g: ShareGovernor, clock: { ms: number }, seconds: number, fps: number, receiving: boolean, vr = true): number {
  let steps = 0;
  for (let i = 0; i < seconds * fps; i++) {
    clock.ms += 1000 / fps;
    if (g.frame(clock.ms, receiving, vr)) steps++;
  }
  return steps;
}

describe('encodingFor', () => {
  it('shrinks a large capture and never enlarges a small one', () => {
    expect(encodingFor(2560, 1440, SHARE_TIERS[1]).scaleResolutionDownBy).toBeCloseTo(2);
    expect(encodingFor(1920, 1080, DEFAULT_SCREEN_LIMITS)).toEqual({
      scaleResolutionDownBy: 1,
      maxFramerate: 30,
      maxBitrate: 6_000_000,
    });
    expect(encodingFor(800, 600, SHARE_TIERS[1]).scaleResolutionDownBy).toBe(1);
    expect(encodingFor(0, 0, SHARE_TIERS[1]).scaleResolutionDownBy).toBe(1);
  });

  it('gives a forwarded picture more bits, still less for a smaller one', () => {
    expect(encodingFor(1920, 1080, DEFAULT_SCREEN_LIMITS, FORWARDED_BITRATE).maxBitrate).toBe(12_000_000);
    expect(encodingFor(1920, 1080, SHARE_TIERS[1], FORWARDED_BITRATE).maxBitrate).toBe(8_000_000);
  });
});

describe('ShareGovernor', () => {
  it('steps down when a share costs frame rate, then stops once it is smooth', () => {
    const g = new ShareGovernor();
    const clock = { ms: 0 };
    run(g, clock, 7, 72, false);
    expect(run(g, clock, 7, 45, true)).toBe(1);
    expect(g.limits).toBe(SHARE_TIERS[1]);
    expect(run(g, clock, 30, 70, true)).toBe(0);
  });

  it('does nothing when the frame rate holds, or was already low without a share', () => {
    const g = new ShareGovernor();
    const clock = { ms: 0 };
    run(g, clock, 7, 50, false);
    expect(run(g, clock, 30, 48, true)).toBe(0);
  });

  it('ignores a paused page and a brief hitch', () => {
    const g = new ShareGovernor();
    const clock = { ms: 0 };
    run(g, clock, 7, 72, false);
    clock.ms += 20_000;
    expect(run(g, clock, 10, 72, true)).toBe(0);
    expect(run(g, clock, 3, 40, true) + run(g, clock, 9, 72, true)).toBe(0);
  });

  it('expects 72 fps in VR when the share was already on, and stops at the lowest tier', () => {
    const g = new ShareGovernor();
    expect(run(g, { ms: 0 }, 60, 30, true)).toBe(SHARE_TIERS.length - 1);
    expect(run(new ShareGovernor(), { ms: 0 }, 60, 30, true, false)).toBe(0);
  });
});
