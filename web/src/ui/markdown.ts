import { Lexer, type Token, type Tokens } from 'marked';
import type { UiElement } from './elements.ts';
import { parseLinkTarget } from './links.ts';
import type { Pass } from './ops.ts';
import { firstLength, prefixThatFits, wrapRuns, type Run, type RunStyle, type Segment } from './richText.ts';
import { head } from './text.ts';
import { PALETTE, SPACE, TYPE, type Font } from './theme.ts';

/**
 * A Markdown document drawn in a column. `marked` reads it (only its lexer: no HTML is ever made), and
 * each token becomes things to draw. Links are their text, images their description and are never
 * loaded, and HTML is shown as what was written.
 *
 * The source is an agent's, so the work is bounded: how much is read, how deep it nests, how much
 * emphasis is looked for and how many lines are drawn.
 */

export const MAX_SOURCE = 12_000;
/** `marked` reads a list or a quote of many lines in time with their square. No more than can be drawn anyway. */
const MAX_SOURCE_LINES = 800;
/**
 * A line that opens more quotes and lists than this, one inside the other, has the rest of its marks left
 * out: `marked` reads such a line again for every line after it. A rule, which is all one mark, stays.
 */
const DEEP_MARKS = /^(?![ \t]*([-*])(?:[ \t]*\1)*[ \t]*$)((?:[ \t]*(?:[->*+]|\d{1,9}[.)])){16})(?:[ \t]*(?:[->*+]|\d{1,9}[.)]))+/gm;
/** Quotes and lists inside each other, and emphasis inside emphasis; deeper ones stay as written. */
export const MAX_NESTING = 8;
/**
 * `marked` looks for the end of each `*`, `_` and `~` through the whole of its block, which takes it
 * seconds for a block made of them. This bounds marks times length over a document; blocks beyond it
 * show their marks as they are.
 */
const MAX_MARK_WORK = 3_000_000;
export const MAX_LINES = 600;
export const MAX_OPS = 2500;
const MAX_COLUMNS = 6;
const MAX_CELL_LINES = 6;
/** Below this width nothing is indented any further. */
const MIN_W = 260;

const HEADINGS: readonly Font[] = [
  { size: 56, weight: 700, line: 72 },
  { size: 46, weight: 700, line: 60 },
  { size: 40, weight: 700, line: 52 },
  { size: 38, weight: 700, line: 50 },
];
const COMPACT_HEADINGS: readonly Font[] = [
  { size: 48, weight: 700, line: 62 },
  { size: 44, weight: 700, line: 56 },
  { size: 40, weight: 700, line: 52 },
  { size: 38, weight: 700, line: 50 },
];
const CODE = { size: TYPE.small.size, weight: 500, line: TYPE.small.line, mono: true } as const;
const CELL = TYPE.label;
const CELL_PAD = 14;
const INDENT = 52;

/** Nothing more may be drawn. */
const fallback = (src: string, type: 'paragraph' | 'text'): Token => ({ type, raw: src, text: src, tokens: [] });

function lex(source: string): Token[] {
  const lexer = new Lexer({ gfm: true });
  const blocks = lexer.blockTokens.bind(lexer);
  const inline = lexer.inlineTokens.bind(lexer);
  let blockDepth = 0;
  let inlineDepth = 0;
  let work = 0;
  // Every nested block and span is read through these two, also the ones the tokenizer asks for.
  lexer.blockTokens = ((src: string, tokens: Token[] = [], clipped?: boolean): Token[] => {
    if (blockDepth > MAX_NESTING) {
      tokens.push(fallback(src, 'paragraph'));
      return tokens;
    }
    blockDepth++;
    try {
      return blocks(src, tokens, clipped);
    } finally {
      blockDepth--;
    }
  }) as typeof lexer.blockTokens;
  lexer.inlineTokens = (src: string, tokens: Token[] = []): Token[] => {
    let marks = 0;
    for (let i = 0; i < src.length; i++) {
      const c = src.charCodeAt(i);
      if (c === 42 /* * */ || c === 95 /* _ */ || c === 126 /* ~ */) marks++;
    }
    if (inlineDepth >= MAX_NESTING || work + marks * src.length > MAX_MARK_WORK) {
      tokens.push(fallback(src, 'text'));
      return tokens;
    }
    work += marks * src.length;
    inlineDepth++;
    try {
      return inline(src, tokens);
    } finally {
      inlineDepth--;
    }
  };
  try {
    return lexer.lex(source);
  } catch {
    // Whatever the reader cannot make sense of is still shown.
    return [fallback(source, 'paragraph')];
  }
}

interface Read {
  tokens: Token[];
  /** The source was longer than is read. */
  cut: boolean;
}

/** The start of `source` that is read. */
function share(source: string): string {
  let end = -1;
  for (let line = 0; line < MAX_SOURCE_LINES; line++) {
    end = source.indexOf('\n', end + 1);
    if (end < 0) return head(source, MAX_SOURCE);
  }
  return head(source, Math.min(end, MAX_SOURCE));
}

/** A window is laid out again for every change in it; its documents are read once. */
const read = new Map<string, Read>();

function readOnce(source: string): Read {
  let doc = read.get(source);
  if (doc) return doc;
  const part = share(source);
  doc = { tokens: lex(part.replace(DEEP_MARKS, '$2 …')), cut: part.length < source.length };
  if (read.size >= 256) read.delete(read.keys().next().value!);
  read.set(source, doc);
  return doc;
}

/** Lexes Markdown safely with bounded depth and work, cached for reuse across renders. */
export const lexMarkdown = (source: string): { tokens: Token[]; cut: boolean } => readOnce(source);

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', trade: '™', hellip: '…',
  mdash: '—', ndash: '–', larr: '←', rarr: '→', times: '×', deg: '°', middot: '·', bull: '•',
};

function decode(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (all, name: string) => {
    if (name[0] !== '#') return ENTITIES[name] ?? all;
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '�';
  });
}

const oneLine = (text: string): string => text.replace(/[\t\n\r]/g, ' ');
const withoutComments = (html: string): string => html.replace(/<!--[\s\S]*?(-->|$)/g, '');

function plainTextOf(tokens: readonly Token[] | undefined): string {
  let out = '';
  for (const token of tokens ?? []) {
    if ('tokens' in token && Array.isArray(token.tokens) && token.tokens.length > 0) {
      out += plainTextOf(token.tokens as Token[]);
    } else if ('text' in token && typeof token.text === 'string') {
      out += decode(oneLine(token.text));
    } else {
      out += decode(oneLine(token.raw));
    }
  }
  return out;
}

interface LinkOpts {
  enabled: boolean;
  baseUrl?: string | undefined;
  allowLocalLinks?: boolean | undefined;
}

/** The spans of a block, as runs of text in their styles. */
function runsOf(tokens: readonly Token[] | undefined, style: RunStyle, out: Run[] = [], links: LinkOpts = { enabled: false }): Run[] {
  for (const token of tokens ?? []) {
    switch (token.type) {
      case 'strong':
        runsOf((token as Tokens.Strong).tokens, { ...style, weight: 700 }, out, links);
        break;
      case 'em':
        runsOf((token as Tokens.Em).tokens, { ...style, italic: true }, out, links);
        break;
      case 'del':
        runsOf((token as Tokens.Del).tokens, { ...style, strike: true }, out, links);
        break;
      case 'link': {
        const linkToken = token as Tokens.Link;
        const parsed = links.enabled ? parseLinkTarget(linkToken.href, { baseUrl: links.baseUrl, allowLocal: links.allowLocalLinks }) : null;
        if (parsed) {
          const label = plainTextOf(linkToken.tokens).trim() || linkToken.text || parsed.display;
          runsOf(
            linkToken.tokens,
            { ...style, color: PALETTE.accent, underline: true, link: { href: parsed.href, label, display: parsed.display } },
            out,
            links,
          );
        } else {
          runsOf(linkToken.tokens, style, out, links);
        }
        break;
      }
      case 'codespan':
        out.push({ text: (token as Tokens.Codespan).text, style: { ...style, mono: true, code: true, size: Math.min(style.size, Math.max(CODE.size, style.size - 4)) } });
        break;
      case 'image': {
        const alt = decode(oneLine((token as Tokens.Image).text)).trim();
        out.push({ text: alt === '' ? '[image]' : `[image: ${alt}]`, style: { ...style, italic: true, color: PALETTE.muted } });
        break;
      }
      case 'br':
        out.push({ text: '\n', style });
        break;
      case 'checkbox':
        break; // Drawn as the item's mark.
      case 'html':
        out.push({ text: oneLine(withoutComments((token as Tokens.HTML).text)), style });
        break;
      default: {
        const text = token as Tokens.Text;
        if (text.tokens && text.tokens.length > 0) runsOf(text.tokens, style, out, links);
        else out.push({ text: decode(oneLine(text.text ?? token.raw)), style });
      }
    }
  }
  return out;
}

export interface MarkdownLayoutOptions {
  color?: string | undefined;
  font?: Font | undefined;
  italic?: boolean | undefined;
  maxLines?: number | undefined;
  maxOps?: number | undefined;
  compact?: boolean | undefined;
  baseUrl?: string | undefined;
  allowLocalLinks?: boolean | undefined;
}

interface Doc {
  p: Pass;
  /** Where the next thing goes. */
  y: number;
  lines: number;
  opsFrom: number;
  maxLines: number;
  maxOps: number;
  bodyFont: Font;
  italic: boolean;
  compact: boolean;
  links: LinkOpts;
  cut: boolean;
}

const linesLeft = (doc: Doc): number => (doc.p.ops.length - doc.opsFrom >= doc.maxOps ? 0 : Math.max(0, doc.maxLines - doc.lines));

function box(doc: Doc, x: number, y: number, w: number, h: number, r: number, fill: string, stroke = ''): { h: number } {
  const op = { op: 'box' as const, x, y, w, h, r, fill, stroke, hit: -1 };
  doc.p.ops.push(op);
  return op;
}

/** One line of segments, its middle at `y`. */
function drawLine(doc: Doc, segments: readonly Segment[], x: number, y: number, lineH: number): void {
  const onLink = doc.p.onLink;
  for (const { text, style, x: dx, w } of segments) {
    if (style.link && onLink) {
      const { link } = style;
      const hitIndex = doc.p.hits.length;
      doc.p.hits.push({
        x: x + dx - 4,
        y: y - lineH / 2,
        w: w + 8,
        h: lineH,
        press: () => onLink(link.href, link.label),
        ownerOnly: true,
        hint: link.display,
      });
      doc.p.ops.push({ op: 'box', x: x + dx - 4, y: y - lineH / 2 + 2, w: w + 8, h: Math.max(1, lineH - 4), r: 8, fill: 'transparent', stroke: '', hit: hitIndex });
    }
    if (style.code) box(doc, x + dx - 4, y - style.size * 0.66, w + 8, style.size * 1.32, 8, PALETTE.button);
    doc.p.ops.push({
      op: 'text',
      x: x + dx,
      y,
      text,
      size: style.size,
      weight: style.weight,
      color: style.color,
      align: 'left',
      ...(style.italic ? { italic: true } : {}),
      ...(style.mono ? { mono: true } : {}),
    });
    if (style.underline) box(doc, x + dx, y + style.size * 0.48, w, 2.5, 1, style.color);
    if (style.strike) box(doc, x + dx, y - 1, w, 3, 1.5, style.color);
  }
}

function paragraph(doc: Doc, runs: readonly Run[], line: number, x: number, w: number): void {
  const wrapped = wrapRuns(runs, w, linesLeft(doc), doc.p.measure);
  for (const segments of wrapped.lines) {
    if (linesLeft(doc) === 0) break;
    drawLine(doc, segments, x, doc.y + line / 2, line);
    doc.y += line;
    doc.lines++;
  }
  if (wrapped.cut) doc.cut = true;
}

/** Code keeps its spaces; a line too long goes on under itself, indented further. */
function codeBlock(doc: Doc, source: string, x: number, w: number): void {
  const pad = 20;
  const face = box(doc, x, doc.y, w, 0, 14, PALETTE.scrim);
  const top = doc.y;
  const style = { ...CODE, color: PALETTE.ink };
  doc.y += pad - 4;
  for (const line of source.replace(/\n+$/, '').replaceAll('\t', '    ').split('\n')) {
    // Under its own indentation and a little more, while that leaves room.
    const indent = Math.min((w - pad * 2) / 2, doc.p.measure(`${/^ */.exec(line)![0]}  `, style));
    let rest = line;
    let first = true;
    do {
      if (linesLeft(doc) === 0) {
        doc.cut = true;
        break;
      }
      const at = first ? 0 : indent;
      let n = prefixThatFits(rest, style, w - pad * 2 - at, doc.p.measure);
      if (n === 0 && rest !== '') n = firstLength(rest);
      if (n < rest.length) {
        const space = rest.lastIndexOf(' ', n);
        if (space > n / 2) n = space + 1;
      }
      doc.p.ops.push({ op: 'text', x: x + pad + at, y: doc.y + CODE.line / 2, text: rest.slice(0, n), size: style.size, weight: style.weight, color: style.color, align: 'left', mono: true });
      rest = rest.slice(n);
      first = false;
      doc.y += CODE.line;
      doc.lines++;
    } while (rest !== '');
  }
  doc.y += pad - 4;
  face.h = doc.y - top;
}

/** The widths of a table's columns: what each needs where that fits, else the narrow ones whole and the rest shared. */
function columnWidths(natural: readonly number[], w: number): number[] {
  const total = natural.reduce((sum, n) => sum + n, 0);
  if (total <= w) return natural.map((n) => n + (w - total) / natural.length);
  const widths = natural.map(() => 0);
  let left = w;
  natural
    .map((n, i) => [n, i] as const)
    .sort((a, b) => a[0] - b[0])
    .forEach(([n, i], done) => {
      widths[i] = Math.min(n, left / (natural.length - done));
      left -= widths[i]!;
    });
  return widths;
}

function table(doc: Doc, token: Tokens.Table, x: number, w: number, color: string): void {
  const columns = Math.max(1, Math.min(token.header.length, MAX_COLUMNS, Math.floor(w / 110)));
  const rows = [token.header, ...token.rows.slice(0, linesLeft(doc))];
  const cells = rows.map((row, r) => row.slice(0, columns).map((cell) => runsOf(cell.tokens, { ...CELL, weight: r === 0 ? 700 : 500, color }, [], doc.links)));
  const natural = Array.from({ length: columns }, (_, i) => {
    let most = 40;
    // Wider than the table makes no difference, so only the start of a long cell is measured.
    for (const row of cells.slice(0, 40)) most = Math.max(most, row[i]!.reduce((sum, run) => sum + doc.p.measure(run.text.slice(0, 80), run.style), 0));
    return most + CELL_PAD * 2 + 2;
  });
  const widths = columnWidths(natural, w);
  const top = doc.y;
  const head = box(doc, x, top, w, 0, 10, PALETTE.card);
  for (let r = 0; r < cells.length; r++) {
    if (linesLeft(doc) === 0) {
      doc.cut = true;
      break;
    }
    let cx = x;
    let tallest = 1;
    for (let c = 0; c < columns; c++) {
      const inner = widths[c]! - CELL_PAD * 2;
      const wrapped = wrapRuns(cells[r]![c]!, inner, Math.min(MAX_CELL_LINES, linesLeft(doc)), doc.p.measure);
      wrapped.lines.forEach((segments, i) => {
        const last = segments.at(-1);
        const free = inner - (last ? last.x + last.w : 0);
        const align = token.align[c];
        const dx = align === 'right' ? free : align === 'center' ? free / 2 : 0;
        drawLine(doc, segments, cx + CELL_PAD + Math.max(0, dx), doc.y + 8 + CELL.line * (i + 0.5), CELL.line);
      });
      if (wrapped.cut) doc.p.ops.push({ op: 'text', x: cx + widths[c]! - 4, y: doc.y + 8 + CELL.line * (wrapped.lines.length - 0.5), text: '…', size: CELL.size, weight: CELL.weight, color, align: 'right' });
      tallest = Math.max(tallest, wrapped.lines.length);
      cx += widths[c]!;
    }
    const h = tallest * CELL.line + 16;
    if (r === 0) head.h = h;
    doc.y += h;
    doc.lines += tallest;
    box(doc, x, doc.y - 2, w, 2, 1, PALETTE.line);
  }
  const hidden = token.header.length - columns;
  if (hidden > 0) note(doc, hidden === 1 ? '1 more column is not shown' : `${hidden} more columns are not shown`, x, w);
}

function note(doc: Doc, text: string, x: number, w: number): void {
  const style = { ...TYPE.small, italic: true, color: PALETTE.muted };
  for (const segments of wrapRuns([{ text, style }], w, 3, doc.p.measure).lines) {
    drawLine(doc, segments, x, doc.y + TYPE.small.line / 2, TYPE.small.line);
    doc.y += TYPE.small.line;
  }
}

/** The mark before a list item, its middle at `y`, ending before `x`. */
function mark(doc: Doc, item: Tokens.ListItem, number: string, depth: number, x: number, y: number, color: string): void {
  if (item.task) {
    const size = 30;
    box(doc, x - size - 16, y - size / 2, size, size, 7, 'transparent', PALETTE.muted);
    if (item.checked) doc.p.ops.push({ op: 'icon', x: x - size - 13, y: y - size / 2 + 3, size: size - 6, icon: 'check', color: PALETTE.good });
  } else if (number !== '') {
    doc.p.ops.push({ op: 'text', x: x - 14, y, text: number, size: TYPE.body.size, weight: TYPE.body.weight, color, align: 'right' });
  } else {
    // A dot, then a ring, then a square.
    const size = 12;
    box(doc, x - 30, y - size / 2, size, size, depth < 2 ? size / 2 : 2, depth === 1 ? 'transparent' : color, depth === 1 ? color : '');
  }
}

function list(doc: Doc, token: Tokens.List, x: number, w: number, depth: number, color: string): void {
  const start = typeof token.start === 'number' ? token.start : 1;
  const widest = token.ordered ? `${start + token.items.length - 1}.` : '';
  const wanted = token.ordered ? Math.max(INDENT, doc.p.measure(widest, doc.bodyFont) + 24) : INDENT;
  const indent = w - wanted >= MIN_W ? wanted : Math.min(wanted, INDENT);
  token.items.forEach((item, i) => {
    if (linesLeft(doc) === 0) {
      doc.cut = true;
      return;
    }
    if (i > 0) doc.y += token.loose ? (doc.compact ? 12 : SPACE.gap) : 8;
    const top = doc.y;
    mark(doc, item, token.ordered ? `${start + i}.` : '', depth, x + indent, top + doc.bodyFont.line / 2, color);
    blocks(doc, item.tokens, x + indent, Math.max(1, w - indent), depth + 1, color, 8);
    // An item without text still has its line.
    if (doc.y === top) doc.y += doc.bodyFont.line;
  });
}

/** The blocks one under another from `doc.y`, `gap` apart. */
function blocks(doc: Doc, tokens: readonly Token[], x: number, w: number, depth: number, color: string, gap: number): void {
  const style: RunStyle = { ...doc.bodyFont, color, ...(doc.italic ? { italic: true } : {}) };
  const headings = doc.compact ? COMPACT_HEADINGS : HEADINGS;
  let drawn = false;
  for (const token of tokens) {
    if (token.type === 'space' || token.type === 'def' || token.type === 'checkbox') continue;
    if (token.type === 'html' && withoutComments((token as Tokens.HTML).text).trim() === '') continue;
    if (linesLeft(doc) === 0) {
      doc.cut = true;
      return;
    }
    if (drawn) doc.y += token.type === 'heading' ? gap + (doc.compact ? 8 : 14) : gap;
    drawn = true;
    switch (token.type) {
      case 'heading': {
        const heading = token as Tokens.Heading;
        const font = headings[Math.min(heading.depth, headings.length) - 1]!;
        paragraph(doc, runsOf(heading.tokens, { ...font, color: heading.depth > 3 ? PALETTE.muted : color }, [], doc.links), font.line, x, w);
        if (heading.depth === 1) {
          box(doc, x, doc.y + 4, w, 3, 1.5, PALETTE.line);
          doc.y += 7;
        }
        break;
      }
      case 'paragraph':
      case 'text':
        paragraph(doc, runsOf([token], style, [], doc.links), doc.bodyFont.line, x, w);
        break;
      case 'code':
        codeBlock(doc, (token as Tokens.Code).text, x, w);
        break;
      case 'html':
        codeBlock(doc, withoutComments((token as Tokens.HTML).text).trim(), x, w);
        break;
      case 'hr':
        box(doc, x, doc.y + 6, w, 3, 1.5, PALETTE.line);
        doc.y += 15;
        doc.lines++;
        break;
      case 'blockquote': {
        const indent = w - 34 >= MIN_W ? 34 : 14;
        const top = doc.y;
        const bar = box(doc, x, top, 7, 0, 3.5, PALETTE.accent);
        blocks(doc, (token as Tokens.Blockquote).tokens, x + indent, Math.max(1, w - indent), depth, PALETTE.muted, gap);
        if (doc.y === top) doc.y += doc.bodyFont.line;
        bar.h = doc.y - top;
        break;
      }
      case 'list':
        list(doc, token as Tokens.List, x, w, depth, color);
        break;
      case 'table':
        table(doc, token as Tokens.Table, x, w, color);
        break;
      default:
        paragraph(doc, [{ text: token.raw, style }], doc.bodyFont.line, x, w);
    }
  }
}

/** Lays Markdown blocks out at `x`,`y`, `w` across, returning their height. */
export function layoutMarkdownBlocks(p: Pass, source: string, x: number, y: number, w: number, opts: MarkdownLayoutOptions = {}): number {
  const { tokens, cut } = readOnce(source);
  const compact = opts.compact === true;
  const doc: Doc = {
    p,
    y,
    lines: 0,
    opsFrom: p.ops.length,
    maxLines: opts.maxLines ?? MAX_LINES,
    maxOps: opts.maxOps ?? MAX_OPS,
    bodyFont: opts.font ?? TYPE.body,
    italic: opts.italic === true,
    compact,
    links: { enabled: p.onLink !== undefined, baseUrl: opts.baseUrl, allowLocalLinks: opts.allowLocalLinks },
    cut,
  };
  blocks(doc, tokens, x, Math.max(1, w), 0, opts.color ?? PALETTE.ink, compact ? 12 : SPACE.gap);
  if (doc.cut) {
    doc.y += compact ? 12 : SPACE.gap;
    note(doc, 'The rest of this document is not shown.', x, Math.max(1, w));
  }
  return doc.y - y;
}

/** Lays the element out in a column at `x`,`y`, `w` across, and returns its height. */
export function layoutMarkdown(p: Pass, el: Extract<UiElement, { type: 'Markdown' }>, x: number, y: number, w: number): number {
  return layoutMarkdownBlocks(p, el.source, x, y, w, { baseUrl: el.baseUrl, allowLocalLinks: el.allowLocalLinks });
}
