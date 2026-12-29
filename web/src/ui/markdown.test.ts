import { describe, expect, it, vi } from 'vitest';
import { Markdown, Row, Text } from './elements.ts';
import { roughMeasure } from './fonts.ts';
import { layoutElements, type Layout, type Op } from './layout.ts';
import { MAX_LINES, MAX_OPS, MAX_SOURCE } from './markdown.ts';
import { wrapRuns } from './richText.ts';
import type { Measure } from './text.ts';
import { PALETTE } from './theme.ts';

const W = 952;
const lay = (source: string, w = W, measure: Measure = roughMeasure): Layout => layoutElements([Markdown(source)], w, measure);
type TextOp = Extract<Op, { op: 'text' }>;
const texts = (layout: Layout): TextOp[] => layout.ops.filter((op): op is TextOp => op.op === 'text');
const said = (layout: Layout): string => texts(layout).map((op) => op.text).join('|');
/** What is read, however it falls into lines and styles. */
const reads = (layout: Layout): string => texts(layout).map((op) => op.text.trim()).join(' ');
const find = (layout: Layout, s: string): TextOp => {
  const op = texts(layout).find((t) => t.text.includes(s));
  if (!op) throw new Error(`no text "${s}" in ${said(layout)}`);
  return op;
};

describe('markdown', () => {
  it('draws headings larger than the text, and nothing under the smallest type', () => {
    const layout = lay('# One\n## Two\n### Three\n\nbody\n\n```\ncode\n```\n\n| a |\n|---|\n| b |');
    expect(find(layout, 'One').size).toBeGreaterThan(find(layout, 'Two').size);
    expect(find(layout, 'Two').size).toBeGreaterThan(find(layout, 'Three').size);
    expect(find(layout, 'Three').weight).toBeGreaterThan(find(layout, 'body').weight);
    for (const op of texts(layout)) expect(op.size).toBeGreaterThanOrEqual(32);
  });

  it('wraps a paragraph, joining its lines, and breaks it where asked', () => {
    const layout = lay(`${'word '.repeat(60)}\nsame paragraph  \nnew line`);
    const lines = texts(layout);
    expect(lines.length).toBeGreaterThan(3);
    for (const op of lines) expect(roughMeasure(op.text, op)).toBeLessThanOrEqual(W);
    expect(reads(layout)).toContain('word same paragraph');
    expect(find(layout, 'new line').text).toBe('new line');
  });

  it('styles bold, italic, strikethrough and inline code', () => {
    const layout = lay('a **bold** *slanted* ~~gone~~ `x = 1` ***both*** end');
    expect(find(layout, 'bold').weight).toBe(700);
    expect(find(layout, 'slanted').italic).toBe(true);
    expect(find(layout, 'x = 1').mono).toBe(true);
    expect(find(layout, 'both')).toMatchObject({ weight: 700, italic: true });
    const gone = find(layout, 'gone');
    expect(layout.ops.some((op) => op.op === 'box' && op.x === gone.x && op.h === 3)).toBe(true);
    expect(said(layout)).not.toMatch(/[*~`]/);
    // Left to right on one line, without overlapping.
    const row = texts(layout);
    row.slice(1).forEach((op, i) => expect(op.x).toBeGreaterThanOrEqual(row[i]!.x + roughMeasure(row[i]!.text, row[i]!) - 0.01));
  });

  it('keeps a word whole where its style changes inside it', () => {
    const run = (text: string, weight: number) => ({ text, style: { size: 20, weight, color: 'x' } });
    const { lines } = wrapRuns([run('aaaa bb', 500), run('bb cc', 700)], 60, 10, roughMeasure);
    expect(lines.map((line) => line.map((s) => s.text).join('+'))).toEqual(['aaaa', 'bb+bb', 'cc']);
  });

  it('breaks a word wider than the line without cutting a character in two', () => {
    const layout = lay('😀'.repeat(200), 300);
    expect(texts(layout).map((op) => op.text).join('')).toBe('😀'.repeat(200));
    for (const op of texts(layout)) expect(op.text).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/);
  });

  it('draws code in monospace on a background, keeping spaces and wrapping long lines', () => {
    const long = 'x'.repeat(200);
    const layout = lay(`\`\`\`js\nif (a) {\n    b **not bold**\n}\n${long}\n\`\`\``);
    expect(find(layout, 'not bold')).toMatchObject({ text: '    b **not bold**', mono: true });
    const pieces = texts(layout).filter((op) => op.text.startsWith('x'));
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.map((op) => op.text).join('')).toBe(long);
    for (const op of pieces) expect(op.x + roughMeasure(op.text, op)).toBeLessThanOrEqual(W);
    const face = layout.ops[0]!;
    expect(face.op === 'box' && face.h > 4 * 40 && face.y + face.h <= layout.height).toBe(true);
  });

  it('indents what a code line runs over to further than the line itself', () => {
    const [first, next] = texts(lay(`\`\`\`\n        ${'word '.repeat(30)}\n\`\`\``));
    expect(next!.x).toBeGreaterThan(first!.x + roughMeasure('        ', first!));
  });

  it('numbers ordered lists from where they start, and indents nested ones', () => {
    const layout = lay('3. three\n4. four\n   - inner\n     - innermost\n- [x] done\n- [ ] todo');
    expect(said(layout)).toContain('3.|three|4.|four|inner|innermost');
    expect(find(layout, 'inner').x).toBeGreaterThan(find(layout, 'four').x);
    expect(find(layout, 'innermost').x).toBeGreaterThan(find(layout, 'inner').x);
    expect(layout.ops.filter((op) => op.op === 'icon')).toHaveLength(1);
    expect(said(layout)).not.toContain('[');
  });

  it('draws quotes beside a bar, and rules', () => {
    const layout = lay('> quoted\n> > deeper\n\n---');
    expect(find(layout, 'deeper').x).toBeGreaterThan(find(layout, 'quoted').x);
    expect(layout.ops.filter((op) => op.op === 'box' && op.w === 7)).toHaveLength(2);
    expect(layout.ops.some((op) => op.op === 'box' && op.w === W && op.h === 3)).toBe(true);
  });

  it('lines a table up in columns inside the width', () => {
    const layout = lay(`| name | score | note |\n|:--|--:|---|\n| ada | 10 | ${'long '.repeat(40)} |\n| bo | 7 | short |`);
    expect(find(layout, 'ada').x).toBe(find(layout, 'bo').x);
    const right = (s: string): number => find(layout, s).x + roughMeasure(find(layout, s).text, find(layout, s));
    expect(right('10')).toBeCloseTo(right('7'));
    expect(find(layout, 'name').weight).toBe(700);
    for (const op of texts(layout)) expect(op.x + roughMeasure(op.text, op)).toBeLessThanOrEqual(W + 0.01);
  });

  it('leaves out marks nested past reason, but keeps a long rule', () => {
    expect(said(lay(`${'> '.repeat(30)}end`))).toContain('…');
    const rule = lay('- '.repeat(40));
    expect(texts(rule)).toEqual([]);
    expect(rule.ops).toHaveLength(1);
  });

  it('says what a table leaves out', () => {
    const head = Array.from({ length: 10 }, (_, i) => `c${i}`);
    const layout = lay(`|${head.join('|')}|\n|${head.map(() => '-').join('|')}|`);
    expect(said(layout)).toContain('4 more columns are not shown');
  });

  it('shows links as their text and images as their description, and HTML as written', () => {
    const layout = lay('[the docs](https://example.com/a) ![a cat](https://example.com/cat.png) <b onclick="x()">hi</b> Array<string>\n\n<script>alert(1)</script>\n\n<!-- hidden -->');
    expect(reads(layout)).toContain('the docs [image: a cat]');
    expect(said(layout)).not.toContain('example.com');
    expect(said(layout)).not.toContain('hidden');
    expect(reads(layout)).toContain('<b onclick="x()">hi</b> Array<string>');
    expect(reads(layout)).toContain('<script>alert(1)</script>');
    expect(layout.ops.some((op) => op.op === 'image')).toBe(false);
    expect(layout.hits).toEqual([]);
  });

  it('emits clickable link hits with accent color, underline, hint, and respects allowLocalLinks and baseUrl', () => {
    const onLink = vi.fn();
    const layout = layoutElements(
      [
        Markdown('[docs](https://example.org/docs) [rel](../api.html) [bad](javascript:alert(1)) [local](file:///abs/a.ts)', {
          baseUrl: 'https://example.org/guide/index.html',
          allowLocalLinks: true,
        }),
      ],
      W,
      roughMeasure,
      () => undefined,
      undefined,
      onLink,
    );
    expect(find(layout, 'docs').color).toBe(PALETTE.accent);
    expect(layout.ops.some((op) => op.op === 'box' && op.h === 2.5 && op.fill === PALETTE.accent)).toBe(true);
    // Relative resolved against baseUrl; javascript and local (with baseUrl set) are ignored.
    expect(layout.hits).toHaveLength(2);
    expect(layout.hits[0]!.hint).toBe('example.org/docs');
    expect(layout.hits[1]!.hint).toBe('example.org/api.html');
    layout.hits[0]!.press!();
    layout.hits[1]!.press!();
    expect(onLink).toHaveBeenNthCalledWith(1, 'https://example.org/docs', 'docs');
    expect(onLink).toHaveBeenNthCalledWith(2, 'https://example.org/api.html', 'rel');

    const onLocal = vi.fn();
    const localLayout = layoutElements([Markdown('[a.ts](/abs/a.ts)', { allowLocalLinks: true })], W, roughMeasure, () => undefined, undefined, onLocal);
    expect(localLayout.hits).toHaveLength(1);
    localLayout.hits[0]!.press!();
    expect(onLocal).toHaveBeenCalledWith('/abs/a.ts', 'a.ts');
  });

  it('reads character references outside code', () => {
    const layout = lay('a &amp; b &lt;c&gt; &#x41;&#66; &unknown; `&amp;`');
    expect(said(layout)).toContain('a & b <c> AB &unknown; |&amp;');
  });

  it('takes its place among other elements', () => {
    const layout = layoutElements([Row([Markdown('left'), Text('right')]), Text('below')], W, roughMeasure);
    expect(find(layout, 'right').x).toBeGreaterThan(find(layout, 'left').x);
    expect(find(layout, 'below').y).toBeGreaterThan(find(layout, 'left').y);
    expect(layoutElements([Markdown('')], W, roughMeasure).height).toBe(0);
  });
});

describe('a hostile document', () => {
  const rep = (unit: string, length = MAX_SOURCE): string => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
  const cases: Record<string, string> = {
    'nested quotes': rep('>'),
    'nested quoted lists': rep('> - '),
    'nested lists': rep('1. '),
    'indented lists': Array.from({ length: 150 }, (_, i) => `${' '.repeat(i * 2)}- a`).join('\n'),
    'emphasis never closed': rep('_*a'),
    'mixed emphasis': rep('**_a'),
    'open brackets': rep('['),
    'open links': rep('[a]('),
    'open tags': rep('<a '),
    'open comments': rep('<!--'),
    backticks: rep('` a `` '),
    newlines: rep('- a\n'),
    'one word': rep('a'),
    'one code line': `\`\`\`\n${rep('a')}`,
    'a wide table': `${rep('|a', 6000)}\n${rep('|-', 6000)}`,
    'a long table': `a|b\n-|-\n${rep('x\n')}`,
    'changing styles': rep('*a* b '),
    'a line of many lists, then many lines': rep('- ', MAX_SOURCE / 2) + rep('a\n', MAX_SOURCE / 2),
    'a list with a very long item': rep('- ', MAX_SOURCE / 2) + rep('a\n', MAX_SOURCE / 2),
    'a quote with a very long line run': rep('> ', MAX_SOURCE / 2) + rep('[a]: u\n', MAX_SOURCE / 2),
  };

  it.each(Object.entries(cases))('%s: is laid out quickly, within its limits', (_name, source) => {
    let measured = 0;
    const counting: Measure = (text, style) => {
      measured += text.length;
      return roughMeasure(text, style);
    };
    const from = performance.now();
    const layout = lay(source, W, counting);
    expect(performance.now() - from).toBeLessThan(1500);
    // What a canvas would have to measure grows with the document, not with its square.
    expect(measured).toBeLessThan(MAX_SOURCE * 60);
    // One block may run a little over before it is stopped.
    expect(layout.ops.length).toBeLessThan(MAX_OPS * 1.5);
    expect(layout.height).toBeLessThan((MAX_LINES + 100) * 90);
    for (const op of layout.ops) expect(Number.isFinite(op.x + op.y)).toBe(true);
  });

  it('says that it was cut', () => {
    expect(said(lay(rep('- a\n')))).toContain('The rest of this document is not shown.');
    expect(said(lay('short'))).not.toContain('not shown');
  });

  it('reads no more than its share of a source', () => {
    const layout = lay(`${'a '.repeat(MAX_SOURCE)}THE END`);
    expect(said(layout)).not.toContain('THE END');
    expect(said(layout)).toContain('not shown');
    const lines = lay(`${'\n'.repeat(1000)}THE END`);
    expect(said(lines)).not.toContain('THE END');
  });

  it('is survivable in any width', () => {
    for (const w of [-50, 1, 40, 200]) expect(lay('# T\n\n- a **b** `c`\n\n> q\n\n| a | b |\n|-|-|\n| 1 | 2 |\n\n```\ncode\n```', w).height).toBeGreaterThan(0);
  });
});
