import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCREEN_LIMITS,
  FORWARDED_BITRATE,
  SHARE_BITRATE_PROFILES,
  SHARE_TIERS,
  ShareGovernor,
  encodingFor,
} from './shareQuality.ts';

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
    expect(encodingFor(2560, 1440, SHARE_TIERS[4]).scaleResolutionDownBy).toBeCloseTo(2);
    expect(encodingFor(1920, 1080, DEFAULT_SCREEN_LIMITS)).toEqual({
      scaleResolutionDownBy: 1,
      maxFramerate: 60,
      maxBitrate: Math.round(6_000_000 * Math.sqrt(2)),
    });
    expect(encodingFor(1920, 1080, SHARE_TIERS[3])).toEqual({
      scaleResolutionDownBy: 1,
      maxFramerate: 30,
      maxBitrate: 6_000_000,
    });
    expect(encodingFor(800, 600, SHARE_TIERS[4]).scaleResolutionDownBy).toBe(1);
    expect(encodingFor(0, 0, SHARE_TIERS[4]).scaleResolutionDownBy).toBe(1);
  });

  it('gives a forwarded picture more bits and scales smoothly for 1440p and 4K 60fps', () => {
    expect(encodingFor(1920, 1080, SHARE_TIERS[3], FORWARDED_BITRATE).maxBitrate).toBe(12_000_000);
    expect(encodingFor(1920, 1080, SHARE_TIERS[4], FORWARDED_BITRATE).maxBitrate).toBe(8_000_000);
    const max4k = encodingFor(3840, 2160, SHARE_TIERS[0], SHARE_BITRATE_PROFILES.max.forwarded, SHARE_BITRATE_PROFILES.max.ceiling);
    expect(max4k.maxBitrate).toBe(50_000_000);
    const max1440 = encodingFor(2560, 1440, SHARE_TIERS[1], SHARE_BITRATE_PROFILES.max.capture, SHARE_BITRATE_PROFILES.max.ceiling);
    expect(max1440.maxBitrate).toBeGreaterThan(20_000_000);
    expect(max1440.maxBitrate).toBeLessThanOrEqual(50_000_000);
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
    expect(run(g, { ms: 0 }, 90, 30, true)).toBe(SHARE_TIERS.length - 1);
    expect(run(new ShareGovernor(), { ms: 0 }, 60, 30, true, false)).toBe(0);
  });

  it('takes the full video back after a passing slowdown', () => {
    const g = new ShareGovernor();
    const clock = { ms: 0 };
    run(g, clock, 7, 72, false);
    expect(run(g, clock, 7, 45, true)).toBe(1);
    expect(run(g, clock, 70, 72, true)).toBe(1);
    expect(g.limits).toBe(SHARE_TIERS[0]);
  });

  it('climbs back when smaller video did not help, so the video was not the cause', () => {
    const g = new ShareGovernor();
    const clock = { ms: 0 };
    run(g, clock, 7, 90, false);
    run(g, clock, 60, 60, true);
    expect(g.limits).toBe(SHARE_TIERS.at(-1));
    run(g, clock, 400, 60, true);
    expect(g.limits).toBe(SHARE_TIERS[0]);
  });

  it('tries less and less often while the larger video really is too much', () => {
    const g = new ShareGovernor();
    const clock = { ms: 0 };
    run(g, clock, 7, 72, false);
    let tries = 0;
    for (let s = 0; s < 1800; s++) {
      const before = g.limits;
      run(g, clock, 1, before === SHARE_TIERS[0] ? 45 : 72, true);
      if (g.limits === SHARE_TIERS[0] && before !== SHARE_TIERS[0]) tries++;
    }
    // After 60, 120 and 240 s, then every 300 s; one a minute would be nearly 30.
    expect(tries).toBeGreaterThanOrEqual(5);
    expect(tries).toBeLessThanOrEqual(8);
  });

  it('never asks for more than the tier it started at', () => {
    const g = new ShareGovernor(1);
    const clock = { ms: 0 };
    run(g, clock, 7, 72, false);
    expect(run(g, clock, 600, 72, true)).toBe(0);
    expect(g.limits).toBe(SHARE_TIERS[1]);
  });

  it('stays locked when autoAdapt is false and updates immediately on setPolicy', () => {
    const g = new ShareGovernor(0, false);
    const clock = { ms: 0 };
    run(g, clock, 7, 72, false);
    expect(run(g, clock, 30, 30, true)).toBe(0);
    expect(g.limits).toBe(SHARE_TIERS[0]);

    expect(g.setPolicy(2, true)).toBe(true);
    expect(g.limits).toBe(SHARE_TIERS[2]);
    expect(g.setPolicy(2, true)).toBe(false);
    expect(run(g, clock, 7, 72, false)).toBe(0);
    expect(run(g, clock, 7, 45, true)).toBe(1);
    expect(g.limits).toBe(SHARE_TIERS[3]);
  });
});
