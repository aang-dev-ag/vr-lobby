import type { TranscriptLine, UiElement } from './elements.ts';
import { parseLinkTarget, splitPlainLinks } from './links.ts';
import { layoutMarkdownBlocks } from './markdown.ts';
import type { Pass } from './ops.ts';
import { wrapRuns, type Run, type RunStyle } from './richText.ts';
import { fitText, wrapText } from './text.ts';
import { PALETTE, TYPE, type Font } from './theme.ts';

/**
 * A conversation or a log: lines broken to the width, each row the same height, so that a window can
 * count in rows. Every message with an `id` leaves a mark where it starts. A window that shows one
 * usually sticks to its end (window.ts, `stickToEnd`).
 */

export const TRANSCRIPT_ROW_PX = TYPE.body.line;
const INDENT = 24;
const RAIL_W = 6;
const CARD_PAD_X = 16;
const CARD_PAD_Y = 8;
const CARD_RADIUS = 10;
const THOUGHT_BG = 'rgba(196, 181, 253, 0.10)';
const LOG_BG = 'rgba(30, 41, 59, 0.72)';
const LOG_WARN_BG = 'rgba(251, 191, 36, 0.12)';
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

const ACCENT_BY_TONE = {
  good: PALETTE.good,
  accent: PALETTE.accent,
  warn: PALETTE.warn,
  friend: PALETTE.friend,
  agent: PALETTE.agentName,
  user: PALETTE.own,
  muted: PALETTE.muted,
} as const;

function toneOfLine(tone: TranscriptLine['tone']): string {
  return tone ? ACCENT_BY_TONE[tone] : PALETTE.muted;
}

function lookOf({ kind, tone }: TranscriptLine): Look {
  switch (kind) {
    case 'who':
      return {
        size: TYPE.small.size,
        weight: 600,
        color: tone ? toneOfLine(tone) : PALETTE.own,
        indent: 0,
        font: { size: TYPE.small.size, weight: 600, line: TRANSCRIPT_ROW_PX },
      };
    case 'thought':
      return {
        size: TYPE.small.size,
        weight: 500,
        italic: true,
        color: PALETTE.thought,
        indent: INDENT,
        font: { size: TYPE.small.size, weight: 500, line: TRANSCRIPT_ROW_PX },
      };
    case 'log':
      return {
        size: TYPE.small.size,
        weight: 500,
        mono: true,
        color: tone === 'warn' ? PALETTE.warn : tone === 'accent' ? PALETTE.accent : PALETTE.ink,
        indent: INDENT,
        font: { size: TYPE.small.size, weight: 500, line: TRANSCRIPT_ROW_PX },
      };
    case 'divider':
      return { size: TYPE.small.size, weight: 500, color: PALETTE.muted, indent: 0, font: { size: TYPE.small.size, weight: 500, line: TRANSCRIPT_ROW_PX } };
    case 'text':
      return {
        size: TYPE.body.size,
        weight: TYPE.body.weight,
        color: tone === 'warn' ? PALETTE.warn : tone === 'muted' ? PALETTE.muted : PALETTE.ink,
        indent: 0,
        font: TYPE.body,
      };
  }
}

function pushText(p: Pass, x: number, y: number, text: string, look: Look, align: 'left' | 'center' | 'right' = 'left'): void {
  p.ops.push({
    op: 'text',
    x,
    y,
    text,
    size: look.size,
    weight: look.weight,
    color: look.color,
    align,
    ...(look.italic ? { italic: true } : {}),
    ...(look.mono ? { mono: true } : {}),
  });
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
        p.hits.push({ x: x + look.indent + seg.x - 4, y: y + h, w: seg.w + 8, h: TRANSCRIPT_ROW_PX, press: () => onLink(link.href, link.label), hint: link.display });
        p.ops.push({ op: 'box', x: x + look.indent + seg.x - 4, y: y + h + 2, w: seg.w + 8, h: TRANSCRIPT_ROW_PX - 4, r: 8, fill: 'transparent', stroke: '', hit: hitIndex });
      }
      p.ops.push({ op: 'text', x: x + look.indent + seg.x, y: midY, text: seg.text, size: seg.style.size, weight: seg.style.weight, color: seg.style.color, align: 'left', ...(seg.style.italic ? { italic: true } : {}), ...(seg.style.mono ? { mono: true } : {}) });
      if (seg.style.underline) p.ops.push({ op: 'box', x: x + look.indent + seg.x, y: midY + seg.style.size * 0.48, w: seg.w, h: 2.5, r: 1, fill: seg.style.color, stroke: '', hit: -1 });
    }
    h += TRANSCRIPT_ROW_PX;
  }
  return h;
}

function layoutWho(p: Pass, line: TranscriptLine, look: Look, x: number, y: number, w: number): number {
  const midY = y + TRANSCRIPT_ROW_PX / 2;
  const label = fitText(line.text, look.font, w, p.measure);
  pushText(p, x, midY, label, look);
  if (line.at) {
    const leftW = p.measure(label, look.font);
    const stamp = ` · ${line.at}`;
    if (leftW + p.measure(stamp, TYPE.small) <= w) {
      pushText(p, x + leftW, midY, stamp, { size: TYPE.small.size, weight: 500, color: PALETTE.muted, indent: 0, font: TYPE.small });
    }
  }
  return TRANSCRIPT_ROW_PX;
}

function layoutDivider(p: Pass, line: TranscriptLine, look: Look, x: number, y: number, w: number): number {
  const midY = y + TRANSCRIPT_ROW_PX / 2;
  const text = fitText(line.text, look.font, Math.max(1, w - 80), p.measure);
  const textW = p.measure(text, look.font);
  const lineW = Math.max(0, (w - textW - 32) / 2);
  if (lineW > 8) {
    p.ops.push({ op: 'box', x, y: midY - 1, w: lineW, h: 2, r: 1, fill: PALETTE.line, stroke: '', hit: -1 });
    p.ops.push({ op: 'box', x: x + w - lineW, y: midY - 1, w: lineW, h: 2, r: 1, fill: PALETTE.line, stroke: '', hit: -1 });
  }
  pushText(p, x + w / 2, midY, text, look, 'center');
  return TRANSCRIPT_ROW_PX;
}

function layoutThought(p: Pass, line: TranscriptLine, look: Look, x: number, y: number, w: number, allowLocal: boolean, budget: number): number {
  const boxOp = { op: 'box' as const, x: x + 4, y: y + 2, w: Math.max(1, w - 8), h: 0, r: CARD_RADIUS, fill: THOUGHT_BG, stroke: '', hit: -1 };
  const railOp = { op: 'box' as const, x: x + 4, y: y + 2, w: RAIL_W, h: 0, r: 3, fill: PALETTE.thought, stroke: '', hit: -1 };
  p.ops.push(boxOp, railOp);
  const innerX = x + 4 + RAIL_W + CARD_PAD_X;
  const innerW = Math.max(1, w - 8 - RAIL_W - CARD_PAD_X * 2);
  let innerH = 0;
  const header = line.at ? `Thought · ${line.at}` : 'Thought';
  pushText(p, innerX, y + CARD_PAD_Y + TRANSCRIPT_ROW_PX / 2, header, { size: TYPE.small.size, weight: 600, color: PALETTE.thought, indent: 0, font: TYPE.small });
  innerH += TRANSCRIPT_ROW_PX;
  const bodyY = y + CARD_PAD_Y + innerH;
  if (line.markdown && budget > 20) {
    innerH += layoutMarkdownBlocks(p, line.text, innerX, bodyY, innerW, {
      font: look.font,
      color: look.color,
      italic: true,
      maxLines: line.keep ?? 24,
      maxOps: Math.min(MAX_MARKDOWN_LINE_OPS, budget),
      compact: true,
      allowLocalLinks: allowLocal,
    });
  } else {
    const rows = wrapText(line.text, look, innerW, Number.MAX_SAFE_INTEGER, p.measure);
    const shown = line.keep === undefined ? rows : rows.slice(-line.keep);
    for (const row of shown) {
      pushText(p, innerX, bodyY + (innerH - TRANSCRIPT_ROW_PX) + TRANSCRIPT_ROW_PX / 2, row, look);
      innerH += TRANSCRIPT_ROW_PX;
    }
  }
  const total = innerH + CARD_PAD_Y * 2;
  boxOp.h = total - 4;
  railOp.h = total - 4;
  return total;
}

function layoutLog(p: Pass, line: TranscriptLine, look: Look, x: number, y: number, w: number): number {
  const railColor = line.tone ? toneOfLine(line.tone) : PALETTE.muted;
  const bg = line.tone === 'warn' ? LOG_WARN_BG : LOG_BG;
  const boxOp = { op: 'box' as const, x: x + 4, y: y + 2, w: Math.max(1, w - 8), h: 0, r: CARD_RADIUS, fill: bg, stroke: '', hit: -1 };
  const railOp = { op: 'box' as const, x: x + 4, y: y + 2, w: RAIL_W, h: 0, r: 3, fill: railColor, stroke: '', hit: -1 };
  p.ops.push(boxOp, railOp);
  const innerX = x + 4 + RAIL_W + CARD_PAD_X;
  const innerW = Math.max(1, w - 8 - RAIL_W - CARD_PAD_X * 2);
  const badge = line.badge ? fitText(line.badge, TYPE.small, Math.min(200, innerW * 0.35), p.measure) : '';
  const badgeW = badge ? p.measure(badge, TYPE.small) + 18 : 0;
  const firstW = Math.max(1, innerW - badgeW);
  const rows = wrapText(line.text, look, firstW, Number.MAX_SAFE_INTEGER, p.measure);
  const shown = line.keep === undefined ? rows : rows.slice(-line.keep);
  let innerH = 0;
  shown.forEach((row, i) => {
    pushText(p, innerX, y + CARD_PAD_Y + innerH + TRANSCRIPT_ROW_PX / 2, row, look);
    if (i === 0 && badge) {
      pushText(p, innerX + innerW, y + CARD_PAD_Y + innerH + TRANSCRIPT_ROW_PX / 2, badge, { size: TYPE.small.size, weight: 600, mono: true, color: railColor, indent: 0, font: TYPE.small }, 'right');
    }
    innerH += TRANSCRIPT_ROW_PX;
  });
  const total = innerH + CARD_PAD_Y * 2;
  boxOp.h = total - 4;
  railOp.h = total - 4;
  return total;
}

export function layoutTranscript(p: Pass, el: Extract<UiElement, { type: 'Transcript' }>, x: number, y: number, w: number): number {
  let h = 0;
  const opsFrom = p.ops.length;
  const add = (look: Look, text: string): void => {
    pushText(p, x + look.indent, y + h + TRANSCRIPT_ROW_PX / 2, text, look);
    h += TRANSCRIPT_ROW_PX;
  };
  let marked: number | undefined;
  for (const line of el.lines) {
    if (line.id !== undefined && line.id !== marked) p.marks?.push({ id: (marked = line.id), y: y + h });
    const look = lookOf(line);
    if (line.text.trim() === '') continue;
    const budget = MAX_TRANSCRIPT_OPS - (p.ops.length - opsFrom);
    if (line.kind === 'who') {
      h += layoutWho(p, line, look, x, y + h, w);
      continue;
    }
    if (line.kind === 'divider') {
      h += layoutDivider(p, line, look, x, y + h, w);
      continue;
    }
    if (line.kind === 'thought') {
      h += layoutThought(p, line, look, x, y + h, w, el.allowLocalLinks === true, budget);
      continue;
    }
    if (line.kind === 'log') {
      h += layoutLog(p, line, look, x, y + h, w);
      continue;
    }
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
    if (p.onLink && BARE_URL.test(line.text)) {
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
