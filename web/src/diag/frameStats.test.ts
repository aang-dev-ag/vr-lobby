import { describe, expect, it } from 'vitest';
import { FrameStats } from './frameStats.ts';

describe('FrameStats', () => {
  it('counts frames per second and the late ones, and skips a pause', () => {
    const stats = new FrameStats();
    let t = 0;
    for (let i = 0; i < 100; i++) stats.frame((t += 10), 2);
    stats.frame((t += 5000), 2);
    stats.frame((t += 40), 2);
    const s = stats.summary(1000)!;
    expect(s.worstMs).toBe(40);
    expect(s.cpuMs).toBeCloseTo(2);
    expect(s.fps).toBeGreaterThan(90);
    expect(s.lateShare).toBeGreaterThan(0);
    stats.reset();
    expect(stats.summary()).toBeNull();
  });
});
