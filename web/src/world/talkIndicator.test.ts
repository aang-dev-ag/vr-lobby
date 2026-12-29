import { describe, expect, it } from 'vitest';
import { lastLines, meterLevel } from './talkIndicator.ts';

const width = (s: string): number => s.length;

describe('lastLines', () => {
  it('keeps short text whole', () => {
    expect(lastLines('hello there', width, 20)).toEqual(['hello there']);
    expect(lastLines('  ', width, 20)).toEqual([]);
  });

  it('shows the newest words of long text on two lines', () => {
    const lines = lastLines('one two three four five six', width, 10);
    expect(lines).toHaveLength(2);
    expect(lines[0].startsWith('…')).toBe(true);
    expect(lines[1].endsWith('six')).toBe(true);
    expect(lines.every((line) => line.length <= 10)).toBe(true);
  });

  it('keeps the end of a run without spaces', () => {
    expect(lastLines('abcdefghijklmnop', width, 10)).toEqual(['…hijklmnop']);
  });
});

describe('meterLevel', () => {
  it('is empty for silence and full for loud speech', () => {
    expect(meterLevel(0)).toBe(0);
    expect(meterLevel(0.001)).toBe(0);
    expect(meterLevel(0.5)).toBe(1);
    expect(meterLevel(0.03)).toBeGreaterThan(0.4);
  });
});
