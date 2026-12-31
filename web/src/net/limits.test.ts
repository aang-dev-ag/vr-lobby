import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { currentPace } from '../persona/paced.ts';
import { keepNetLimits, NET_LIMITS, NET_LIMITS_KEY, netLimit, resetNetLimits, setNetLimit, type NetLimit } from './limits.ts';

const kept = new Map<string, string>();

describe('the network limits a player sets', () => {
  beforeAll(() => keepNetLimits((key) => kept.get(key) ?? '', (key, value) => void kept.set(key, value)));
  afterEach(() => resetNetLimits());

  it('start at their defaults, each on a step of its slider', () => {
    for (const [name, { value, min, step, max }] of Object.entries(NET_LIMITS)) {
      expect(netLimit(name as NetLimit)).toBe(value);
      expect((value - min) % step, name).toBe(0);
      expect((max - min) % step, name).toBe(0);
    }
  });

  it('holds from the next send on, within its range', () => {
    setNetLimit('sendRate', 512);
    expect(currentPace().bytesPerSec).toBe(512 * 1024);
    expect(kept.get(NET_LIMITS_KEY)).toBe('{"sendRate":512}');
    setNetLimit('sendRate', 1_000_000);
    expect(netLimit('sendRate')).toBe(NET_LIMITS.sendRate.max);
  });

  it('never backs off to more than the top speed', () => {
    setNetLimit('sendRate', 32);
    setNetLimit('slowRate', 64);
    expect(currentPace().minBytesPerSec).toBe(32 * 1024);
  });
});
