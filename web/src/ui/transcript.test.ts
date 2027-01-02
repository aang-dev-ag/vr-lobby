import { describe, expect, it, vi } from 'vitest';
import { Transcript } from './elements.ts';
import { roughMeasure } from './fonts.ts';
import { layoutElements, type Op } from './layout.ts';
import { PALETTE } from './theme.ts';
import { TRANSCRIPT_ROW_PX } from './transcript.ts';

type TextOp = Extract<Op, { op: 'text' }>;
const W = 952;

describe('transcript', () => {
  it('keeps a single-line plain paragraph at TRANSCRIPT_ROW_PX and preserves marks', () => {
    const layout = layoutElements(
      [Transcript([{ kind: 'text', text: 'line 1', markdown: true, id: 7 }])],
      W,
      roughMeasure,
    );
    expect(layout.height).toBe(TRANSCRIPT_ROW_PX);
    expect(layout.marks).toEqual([{ id: 7, y: 0 }]);
  });

  it('renders Markdown formatting and clickable links inside markdown transcript lines', () => {
    const onLink = vi.fn();
    const layout = layoutElements(
      [
        Transcript(
          [
            { kind: 'who', text: 'Agent', tone: 'agent', id: 1 },
            { kind: 'text', text: '# Plan\n\nUse **bold** and `code` with [docs](https://example.org/docs) and [a.ts](/abs/a.ts).', markdown: true, id: 1 },
          ],
          '',
          true,
        ),
      ],
      W,
      roughMeasure,
      () => undefined,
      undefined,
      onLink,
    );
    const texts = layout.ops.filter((op): op is TextOp => op.op === 'text');
    expect(texts.find((t) => t.text.includes('Plan'))!.size).toBeGreaterThan(38);
    expect(texts.find((t) => t.text.includes('bold'))!.weight).toBe(700);
    expect(texts.find((t) => t.text.includes('code'))!.mono).toBe(true);
    expect(texts.find((t) => t.text.includes('docs'))!.color).toBe(PALETTE.accent);
    expect(layout.hits).toHaveLength(2);
    layout.hits[0]!.press!();
    layout.hits[1]!.press!();
    expect(onLink).toHaveBeenNthCalledWith(1, 'https://example.org/docs', 'docs');
    expect(onLink).toHaveBeenNthCalledWith(2, '/abs/a.ts', 'a.ts');
  });

  it('blocks local file links when allowLocalLinks is false and linkifies bare URLs in plain text', () => {
    const onLink = vi.fn();
    const layout = layoutElements(
      [
        Transcript(
          [
            { kind: 'text', text: 'Check [file](/abs/secret.ts) and [site](https://example.org)', markdown: true },
            { kind: 'text', text: 'Plain https://example.org/bare link' },
          ],
          '',
          false,
        ),
      ],
      W,
      roughMeasure,
      () => undefined,
      undefined,
      onLink,
    );
    expect(layout.hits).toHaveLength(2);
    layout.hits[0]!.press!();
    layout.hits[1]!.press!();
    expect(onLink).toHaveBeenNthCalledWith(1, 'https://example.org/', 'site');
    expect(onLink).toHaveBeenNthCalledWith(2, 'https://example.org/bare', 'https://example.org/bare');
  });

  it('renders thought cards, log rails with badges, dividers, friend tone, and timestamps', () => {
    const layout = layoutElements(
      [
        Transcript([
          { kind: 'who', text: 'Bob', tone: 'friend', at: '12:34' },
          { kind: 'thought', text: 'Working out the plan.', at: '12:34' },
          { kind: 'log', text: '✓ Read main.ts', tone: 'good', badge: 'ok' },
          { kind: 'log', text: '✕ Build failed', tone: 'warn', badge: 'err' },
          { kind: 'divider', text: 'Refreshed · earlier messages above' },
        ]),
      ],
      W,
      roughMeasure,
    );
    const texts = layout.ops.filter((op): op is TextOp => op.op === 'text');
    const boxes = layout.ops.filter((op) => op.op === 'box');
    expect(texts.some((t) => t.text === 'Bob' && t.color === PALETTE.friend)).toBe(true);
    expect(texts.some((t) => t.text === ' · 12:34')).toBe(true);
    expect(texts.some((t) => t.text === 'Thought · 12:34')).toBe(true);
    expect(texts.some((t) => t.text === 'ok' && t.mono)).toBe(true);
    expect(texts.some((t) => t.text === 'err' && t.mono)).toBe(true);
    expect(texts.some((t) => t.text === 'Refreshed · earlier messages above')).toBe(true);
    expect(boxes.length).toBeGreaterThanOrEqual(6);
  });
});
