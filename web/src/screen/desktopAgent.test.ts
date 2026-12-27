import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitForHelper } from './desktopAgent';

describe('waitForHelper', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('keeps probing until a slowly starting helper answers', async () => {
    let probes = 0;
    const result = waitForHelper(async () => ++probes === 4, 20_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBe(true);
    expect(probes).toBe(4);
  });

  it('gives up when the helper never answers', async () => {
    const result = waitForHelper(async () => false, 3_000);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await result).toBe(false);
  });

  it('stops when cancelled', async () => {
    let cancelled = false;
    const probe = vi.fn(async () => false);
    const result = waitForHelper(probe, 20_000, () => cancelled);
    await vi.advanceTimersByTimeAsync(600);
    cancelled = true;
    await vi.advanceTimersByTimeAsync(600);
    expect(await result).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);
  });
});
