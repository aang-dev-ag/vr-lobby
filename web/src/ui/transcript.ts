import type { TranscriptLine, UiElement } from './elements.ts';
import { parseLinkTarget, splitPlainLinks } from './links.ts';
import { layoutMarkdownBlocks } from './markdown.ts';
import type { Pass } from './ops.ts';
import { wrapRuns, type Run, type RunStyle } from './richText.ts';
import { wrapText } from './text.ts';
import { PALETTE, TYPE, type Font } from './theme.ts';

/**
 * A conversation or a log: lines broken to the width, each row the same height, so that a window can
 * count in rows. Every message with an `id` leaves a mark where it starts. A window that shows one
 * usually sticks to its end (window.ts, `stickToEnd`).
 */

export const TRANSCRIPT_ROW_PX = TYPE.body.line;
const INDENT = 24;
const MAX_TRANSCRIPT_OPS = 6000;
const MAX_MARKDOWN_LINE_OPS = 350;
const BARE_URL = /https?:\/\/|www\./i;

interface Look {
  size: number;
  weight: number;
  italic?: boolean;
  mono?: boolean;
  color: string;
  indent: number;
  font: Font;
}

function lookOf({ kind, tone }: TranscriptLine): Look {
  const warn = tone === 'warn';
  switch (kind) {
    case 'who':
      return { size: TYPE.small.size, weight: 600, color: warn ? PALETTE.warn : tone === 'agent' ? PALETTE.agentName : PALETTE.userName, indent: 0, font: { size: TYPE.small.size, weight: 600, line: TRANSCRIPT_ROW_PX } };
    case 'thought':
      return { size: TYPE.small.size, weight: 500, italic: true, color: PALETTE.thought, indent: INDENT, font: { size: TYPE.small.size, weight: 500, line: TRANSCRIPT_ROW_PX } };
    case 'log':
      return { size: TYPE.small.size, weight: 500, mono: true, color: warn ? PALETTE.warn : PALETTE.muted, indent: INDENT, font: { size: TYPE.small.size, weight: 500, line: TRANSCRIPT_ROW_PX } };
    case 'text':
      return { size: TYPE.body.size, weight: TYPE.body.weight, color: warn ? PALETTE.warn : tone === 'muted' ? PALETTE.muted : PALETTE.ink, indent: 0, font: TYPE.body };
  }
}

function drawPlainWithLinks(p: Pass, line: TranscriptLine, look: Look, x: number, y: number, w: number): number {
  const onLink = p.onLink!;
  const base: RunStyle = { size: look.size, weight: look.weight, color: look.color, ...(look.italic ? { italic: true } : {}), ...(look.mono ? { mono: true } : {}) };
  const runs: Run[] = splitPlainLinks(line.text).map((part) => {
    const parsed = part.href ? parseLinkTarget(part.href) : null;
    if (!parsed) return { text: part.text, style: base };
    return { text: part.text, style: { ...base, color: PALETTE.accent, underline: true, link: { href: parsed.href, label: part.text, display: parsed.display } } };
  });
  const rows = wrapRuns(runs, Math.max(1, w - look.indent), Number.MAX_SAFE_INTEGER, p.measure).lines;
  const shown = line.keep === undefined ? rows : rows.slice(-line.keep);
  let h = 0;
  for (const segments of shown) {
    const midY = y + h + TRANSCRIPT_ROW_PX / 2;
    for (const seg of segments) {
      if (seg.style.link) {
        const { link } = seg.style;
        const hitIndex = p.hits.length;
        p.hits.push({ x: x + look.indent + seg.x - 4, y: y + h, w: seg.w + 8, h: TRANSCRIPT_ROW_PX, press: () => onLink(link.href, link.label), ownerOnly: true, hint: link.display });
        p.ops.push({ op: 'box', x: x + look.indent + seg.x - 4, y: y + h + 2, w: seg.w + 8, h: TRANSCRIPT_ROW_PX - 4, r: 8, fill: 'transparent', stroke: '', hit: hitIndex });
      }
      p.ops.push({ op: 'text', x: x + look.indent + seg.x, y: midY, text: seg.text, size: seg.style.size, weight: seg.style.weight, color: seg.style.color, align: 'left', ...(seg.style.italic ? { italic: true } : {}), ...(seg.style.mono ? { mono: true } : {}) });
      if (seg.style.underline) p.ops.push({ op: 'box', x: x + look.indent + seg.x, y: midY + seg.style.size * 0.48, w: seg.w, h: 2.5, r: 1, fill: seg.style.color, stroke: '', hit: -1 });
    }
    h += TRANSCRIPT_ROW_PX;
  }
  return h;
}

export function layoutTranscript(p: Pass, el: Extract<UiElement, { type: 'Transcript' }>, x: number, y: number, w: number): number {
  let h = 0;
  const opsFrom = p.ops.length;
  const add = (look: Look, text: string): void => {
    p.ops.push({ op: 'text', x: x + look.indent, y: y + h + TRANSCRIPT_ROW_PX / 2, text, size: look.size, weight: look.weight, color: look.color, align: 'left', ...(look.italic ? { italic: true } : {}), ...(look.mono ? { mono: true } : {}) });
    h += TRANSCRIPT_ROW_PX;
  };
  let marked: number | undefined;
  for (const line of el.lines) {
    if (line.id !== undefined && line.id !== marked) p.marks?.push({ id: (marked = line.id), y: y + h });
    const look = lookOf(line);
    if (line.text.trim() === '') continue;
    const budget = MAX_TRANSCRIPT_OPS - (p.ops.length - opsFrom);
    if (line.markdown && budget > 20) {
      h += layoutMarkdownBlocks(p, line.text, x + look.indent, y + h, Math.max(1, w - look.indent), {
        font: look.font,
        color: look.color,
        italic: look.italic,
        maxLines: line.keep ?? 120,
        maxOps: Math.min(MAX_MARKDOWN_LINE_OPS, budget),
        compact: true,
        allowLocalLinks: el.allowLocalLinks === true,
      });
      continue;
    }
    if (p.onLink && (line.kind === 'text' || line.kind === 'log') && BARE_URL.test(line.text)) {
      h += drawPlainWithLinks(p, line, look, x, y + h, w);
      continue;
    }
    const rows = wrapText(line.text, look, w - look.indent, Number.MAX_SAFE_INTEGER, p.measure);
    for (const row of line.keep === undefined ? rows : rows.slice(-line.keep)) add(look, row);
  }
  if (h === 0 && el.empty !== '') {
    const look = lookOf({ kind: 'text', text: '', tone: 'muted' });
    for (const row of wrapText(el.empty, look, w, 6, p.measure)) add(look, row);
  }
  return h;
}
