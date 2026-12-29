import { describe, expect, it } from 'vitest';
import { wrapTail, type Measure } from './text.ts';

const width: Measure = (s) => s.length;
const style = { size: 1, weight: 500 };
const tail = (text: string, maxW: number): string[] => wrapTail(text, style, maxW, 2, width);

describe('wrapTail', () => {
  it('keeps short text whole', () => {
    expect(tail('hello there', 20)).toEqual(['hello there']);
    expect(tail('  ', 20)).toEqual([]);
  });

  it('shows the newest words of long text on two lines', () => {
    const lines = tail('one two three four five six', 10);
    expect(lines).toHaveLength(2);
    expect(lines[0]!.startsWith('…')).toBe(true);
    expect(lines[1]!.endsWith('six')).toBe(true);
    expect(lines.every((line) => line.length <= 10)).toBe(true);
  });

  it('keeps the end of a run without spaces, and whole characters', () => {
    expect(tail('abcdefghijklmnop', 10)).toEqual(['…hijklmnop']);
    expect(tail('😀😀😀😀', 4)).toEqual(['…😀']);
  });
});
