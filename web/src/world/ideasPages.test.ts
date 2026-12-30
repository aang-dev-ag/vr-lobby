import { describe, expect, it } from 'vitest';
import { splitPages } from './ideasPages.ts';

describe('the pages of a long document', () => {
  it('keeps a short one whole', () => {
    expect(splitPages('# A\n\ntext')).toEqual(['# A\n\ntext']);
  });

  it('loses nothing and begins a page at a heading', () => {
    const section = (n: number) => `## Section ${n}\n${'word '.repeat(600)}`;
    const text = Array.from({ length: 6 }, (_, i) => section(i)).join('\n');
    const pages = splitPages(text);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((p) => p.length <= 8000 && p.startsWith('## Section'))).toBe(true);
    expect(pages.join('\n')).toBe(text);
  });

  it('cuts a line longer than a page', () => {
    expect(splitPages('x'.repeat(20_000)).map((p) => p.length)).toEqual([8000, 8000, 4000]);
  });
});
