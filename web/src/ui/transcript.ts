import type { TranscriptLine, UiElement } from './elements.ts';
import type { Pass } from './ops.ts';
import { wrapText } from './text.ts';
import { PALETTE, TYPE } from './theme.ts';

/**
 * A conversation or a log: lines broken to the width, each row the same height, so that a window can
 * count in rows. Every message with an `id` leaves a mark where it starts. A window that shows one
 * usually sticks to its end (window.ts, `stickToEnd`).
 */

export const TRANSCRIPT_ROW_PX = TYPE.body.line;
const INDENT = 24;

interface Look {
  size: number;
  weight: number;
  italic?: boolean;
  mono?: boolean;
  color: string;
  indent: number;
}

function lookOf({ kind, tone }: TranscriptLine): Look {
  const warn = tone === 'warn';
  switch (kind) {
    case 'who':
      return { size: TYPE.small.size, weight: 600, color: warn ? PALETTE.warn : tone === 'agent' ? PALETTE.agentName : PALETTE.userName, indent: 0 };
    case 'thought':
      return { size: TYPE.small.size, weight: 500, italic: true, color: PALETTE.thought, indent: INDENT };
    case 'log':
      return { size: TYPE.small.size, weight: 500, mono: true, color: warn ? PALETTE.warn : PALETTE.muted, indent: INDENT };
    case 'text':
      return { size: TYPE.body.size, weight: TYPE.body.weight, color: warn ? PALETTE.warn : tone === 'muted' ? PALETTE.muted : PALETTE.ink, indent: 0 };
  }
}

export function layoutTranscript(p: Pass, el: Extract<UiElement, { type: 'Transcript' }>, x: number, y: number, w: number): number {
  let h = 0;
  const add = (look: Look, text: string): void => {
    p.ops.push({ op: 'text', x: x + look.indent, y: y + h + TRANSCRIPT_ROW_PX / 2, text, size: look.size, weight: look.weight, color: look.color, align: 'left', ...(look.italic ? { italic: true } : {}), ...(look.mono ? { mono: true } : {}) });
    h += TRANSCRIPT_ROW_PX;
  };
  let marked: number | undefined;
  for (const line of el.lines) {
    if (line.id !== undefined && line.id !== marked) p.marks?.push({ id: (marked = line.id), y: y + h });
    const look = lookOf(line);
    const rows = line.text.trim() === '' ? [] : wrapText(line.text, look, w - look.indent, Number.MAX_SAFE_INTEGER, p.measure);
    for (const row of line.keep === undefined ? rows : rows.slice(-line.keep)) add(look, row);
  }
  if (h === 0 && el.empty !== '') {
    const look = lookOf({ kind: 'text', text: '', tone: 'muted' });
    for (const row of wrapText(el.empty, look, w, 6, p.measure)) add(look, row);
  }
  return h;
}
