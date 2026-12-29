import type { UiElement } from './elements.ts';
import type { Pass } from './ops.ts';
import { wrapText, type Measure } from './text.ts';
import { PALETTE, SPACE, TYPE, type Font } from './theme.ts';

/**
 * Text `Field` layout: wraps text with exact UTF-16 character offsets so tapping places the caret,
 * dragging highlights a span for selective dictation, and inline Clear/Done buttons keep the box
 * geometry unchanged across activation so an in-progress drag never drops.
 */

export const FIELD_PAD_X = 20;
export const FIELD_PAD_Y = 16;
const FIELD_BTN_H = 48;
const FIELD_BTN_GAP = 12;
const FIELD_BTN_PAD = 16;
const MAX_VISIBLE_LINES = 8;

export interface FieldLine {
  text: string;
  start: number;
  end: number;
  wrapped: boolean;
}

/** Surrogate-pair-safe UTF-16 cut offsets inside `s`, starting at `0` and ending at `s.length`. */
function codePointSteps(s: string): number[] {
  const steps = [0];
  let i = 0;
  while (i < s.length) {
    const code = s.charCodeAt(i);
    const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
    i += code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
    steps.push(i);
  }
  return steps;
}

/** Breaks a single overlong token on code-point boundaries, leaving the final fitting tail open. */
function breakFieldToken(
  text: string,
  from: number,
  to: number,
  font: Font,
  maxW: number,
  measure: Measure,
  out: FieldLine[],
): [number, number] {
  let cur = from;
  while (cur < to) {
    const rest = text.slice(cur, to);
    if (measure(rest.trimEnd(), font) <= maxW) return [cur, to];
    const steps = codePointSteps(rest);
    let lo = 1;
    let hi = steps.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (measure(rest.slice(0, steps[mid]!).trimEnd(), font) <= maxW) lo = mid;
      else hi = mid - 1;
    }
    const cut = steps[lo]!;
    out.push({ text: text.slice(cur, cur + cut), start: cur, end: cur + cut, wrapped: true });
    cur += cut;
  }
  return [to, to];
}

/** Wraps `text` into visual lines preserving `line.text === text.slice(line.start, line.end)`. */
export function wrapFieldLines(text: string, font: Font, maxW: number, measure: Measure): FieldLine[] {
  const out: FieldLine[] = [];
  let pos = 0;
  while (true) {
    const nl = text.indexOf('\n', pos);
    const paraEnd = nl < 0 ? text.length : nl;
    const para = text.slice(pos, paraEnd);
    let lineStart = pos;
    let lineEnd = pos;
    const beforePara = out.length;
    const tokens = para.matchAll(/\S+\s*|\s+/g);
    for (const match of tokens) {
      const tokStart = pos + (match.index ?? 0);
      const tokEnd = tokStart + match[0].length;
      if (measure(text.slice(lineStart, tokEnd).trimEnd(), font) <= maxW) {
        lineEnd = tokEnd;
        continue;
      }
      if (lineStart < lineEnd) {
        out.push({ text: text.slice(lineStart, lineEnd), start: lineStart, end: lineEnd, wrapped: true });
      }
      const next = breakFieldToken(text, tokStart, tokEnd, font, maxW, measure, out);
      lineStart = next[0];
      lineEnd = next[1];
    }
    if (lineStart < lineEnd || out.length === beforePara) {
      out.push({ text: text.slice(lineStart, lineEnd), start: lineStart, end: lineEnd, wrapped: false });
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return out;
}

/** Chooses up to 8 lines to show; inactive long fields reserve the last row for `…`. */
export function visibleFieldLines(
  all: readonly FieldLine[],
  active: boolean,
  focusOffset?: number,
): { lines: FieldLine[]; truncated: boolean } {
  if (all.length <= MAX_VISIBLE_LINES) return { lines: [...all], truncated: false };
  if (!active) return { lines: all.slice(0, MAX_VISIBLE_LINES - 1), truncated: true };
  const focus = focusOffset ?? all.at(-1)!.end;
  let focusLine = all.length - 1;
  for (let i = 0; i < all.length; i++) {
    const line = all[i]!;
    if (focus >= line.start && (focus < line.end || (focus === line.end && (!line.wrapped || i === all.length - 1)))) {
      focusLine = i;
      break;
    }
  }
  const start = Math.max(0, Math.min(all.length - MAX_VISIBLE_LINES, focusLine - (MAX_VISIBLE_LINES - 1)));
  return { lines: all.slice(start, start + MAX_VISIBLE_LINES), truncated: false };
}

/** Maps box-local `(dx, dy)` to the nearest UTF-16 code-point boundary on `lines`. */
export function offsetAtPoint(lines: readonly FieldLine[], dx: number, dy: number, font: Font, measure: Measure): number {
  if (lines.length === 0) return 0;
  const row = Math.max(0, Math.min(lines.length - 1, Math.floor((dy - FIELD_PAD_Y) / font.line)));
  const line = lines[row]!;
  const visible = line.wrapped && /\s$/.test(line.text) ? line.text.trimEnd() : line.text;
  const x = dx - FIELD_PAD_X;
  if (x <= 0 || visible.length === 0) return line.start;
  if (x >= measure(visible, font)) return line.start + visible.length;
  const steps = codePointSteps(visible);
  let lo = 0;
  let hi = steps.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (measure(visible.slice(0, steps[mid]!), font) <= x) lo = mid;
    else hi = mid;
  }
  const leftW = measure(visible.slice(0, steps[lo]!), font);
  const rightW = measure(visible.slice(0, steps[lo + 1]!), font);
  return line.start + (x - leftW <= rightW - x ? steps[lo]! : steps[lo + 1]!);
}

function clampSelection(value: string, selection?: readonly [number, number]): [number, number] {
  const len = value.length;
  if (!selection) return [len, len];
  const clamp = (n: number): number => Math.min(len, Math.max(0, Math.round(n)));
  const a = clamp(selection[0]);
  const b = clamp(selection[1]);
  return a <= b ? [a, b] : [b, a];
}

function drawSelectionAndCaret(
  p: Pass,
  lines: readonly FieldLine[],
  value: string,
  sel: readonly [number, number],
  x: number,
  w: number,
  boxY: number,
  boxH: number,
): void {
  const [selStart, selEnd] = sel;
  const font = TYPE.body;
  const lineTop = (i: number): number => boxY + FIELD_PAD_Y + i * font.line;
  if (selStart < selEnd) {
    lines.forEach((line, i) => {
      if (line.start === line.end) {
        if (selStart <= line.start && selEnd > line.start) {
          p.ops.push({ op: 'box', x: x + FIELD_PAD_X, y: lineTop(i) + 2, w: 12, h: font.line - 4, r: 4, fill: PALETTE.selection, stroke: '', hit: -1 });
        }
        return;
      }
      if (selEnd <= line.start || selStart >= line.end) return;
      const from = Math.max(selStart, line.start) - line.start;
      const to = Math.min(selEnd, line.end) - line.start;
      const x1 = x + FIELD_PAD_X + p.measure(line.text.slice(0, from), font);
      const x2 = x + FIELD_PAD_X + p.measure(line.text.slice(0, to), font);
      p.ops.push({ op: 'box', x: x1, y: lineTop(i) + 2, w: Math.max(4, x2 - x1), h: font.line - 4, r: 4, fill: PALETTE.selection, stroke: '', hit: -1 });
    });
    return;
  }
  const caretH = font.line - 8;
  if (value === '') {
    p.ops.push({ op: 'box', x: x + FIELD_PAD_X - 1.5, y: boxY + (boxH - caretH) / 2, w: 3, h: caretH, r: 1.5, fill: PALETTE.accent, stroke: '', hit: -1 });
    return;
  }
  let idx = lines.length - 1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (selStart <= line.end && (!line.wrapped || selStart < line.end || i === lines.length - 1)) {
      idx = i;
      break;
    }
  }
  const line = lines[idx]!;
  const offset = Math.min(line.text.length, Math.max(0, selStart - line.start));
  const cx = Math.min(x + w - FIELD_PAD_X, x + FIELD_PAD_X + p.measure(line.text.slice(0, offset), font));
  p.ops.push({ op: 'box', x: cx - 1.5, y: lineTop(idx) + 4, w: 3, h: caretH, r: 1.5, fill: PALETTE.accent, stroke: '', hit: -1 });
}

function layoutActionButton(
  p: Pass,
  label: string,
  bx: number,
  by: number,
  bw: number,
  fill: string,
  key: string | undefined,
  press: (() => void) | undefined,
): void {
  let region = -1;
  if (press) {
    p.hits.push({ x: bx, y: by, w: bw, h: FIELD_BTN_H, ...(key !== undefined ? { key } : {}), press });
    region = p.hits.length - 1;
  }
  p.ops.push({ op: 'box', x: bx, y: by, w: bw, h: FIELD_BTN_H, r: SPACE.radius, fill, stroke: '', hit: region });
  p.ops.push({
    op: 'text',
    x: bx + bw / 2,
    y: by + FIELD_BTN_H / 2 + 1,
    text: label,
    size: TYPE.label.size,
    weight: TYPE.label.weight,
    color: press ? PALETTE.ink : PALETTE.muted,
    align: 'center',
  });
}

/** A label with optional inline Clear/Done controls and the text box under it. */
export function layoutField(p: Pass, el: Extract<UiElement, { type: 'Field' }>, x: number, y: number, w: number): number {
  const hasControls = el.onClear !== undefined || el.onDone !== undefined;
  const clearW = el.onClear ? Math.max(110, p.measure('Clear', TYPE.label) + 40) : 0;
  const doneW = el.onDone ? Math.max(110, p.measure('Done', TYPE.label) + 40) : 0;
  const btnGap = el.onClear && el.onDone ? FIELD_BTN_GAP : 0;
  const controlsW = hasControls ? clearW + doneW + btnGap + FIELD_BTN_PAD : 0;
  const labelW = Math.max(120, w - controlsW);
  const labelLines = wrapText(el.label, TYPE.label, labelW, 2, p.measure);
  const labelTextH = labelLines.length * TYPE.label.line;
  const labelRowH = hasControls ? Math.max(FIELD_BTN_H, labelTextH) : labelTextH;
  const labelH = labelRowH + 8;

  const innerW = Math.max(1, w - FIELD_PAD_X * 2);
  const all = wrapFieldLines(el.value, TYPE.body, innerW, p.measure);
  const sel = clampSelection(el.value, el.selection);
  const { lines, truncated } = visibleFieldLines(all, el.active, el.active ? sel[1] : undefined);
  const rowCount = lines.length + (truncated ? 1 : 0);
  const boxY = y + labelH;
  const boxH = Math.max(SPACE.row, rowCount * TYPE.body.line + FIELD_PAD_Y * 2);

  // Register the text box hit first so its rect and index stay stable across activation.
  let region = -1;
  const key = el.key === undefined ? {} : { key: el.key };
  if (el.onSelect) {
    p.hits.push({
      x,
      y: boxY,
      w,
      h: boxH,
      ...key,
      select: {
        offsetAt: (dx, dy) => offsetAtPoint(lines, dx, dy, TYPE.body, p.measure),
        set: (start, end) => el.onSelect!(start, end),
        ...(!el.active && el.press ? { tap: el.press } : {}),
      },
    });
    region = p.hits.length - 1;
  } else if (el.press) {
    p.hits.push({ x, y, w, h: labelH + boxH, ...key, press: el.press });
    region = p.hits.length - 1;
  }

  const labelTop = y + (labelRowH - labelTextH) / 2;
  labelLines.forEach((s, i) => {
    p.ops.push({
      op: 'text',
      x,
      y: labelTop + TYPE.label.line * (i + 0.5),
      text: s,
      size: TYPE.label.size,
      weight: TYPE.label.weight,
      color: el.active ? PALETTE.accent : PALETTE.muted,
      align: 'left',
    });
  });

  if (el.active && hasControls) {
    const by = y + (labelRowH - FIELD_BTN_H) / 2;
    let bx = x + w - clearW - doneW - btnGap;
    if (el.onClear) {
      layoutActionButton(p, 'Clear', bx, by, clearW, PALETTE.button, el.key === undefined ? undefined : `${el.key}:clear`, el.value === '' ? undefined : el.onClear);
      bx += clearW + btnGap;
    }
    if (el.onDone) {
      layoutActionButton(p, 'Done', bx, by, doneW, PALETTE.primary, el.key === undefined ? undefined : `${el.key}:done`, el.onDone);
    }
  }

  p.ops.push({
    op: 'box',
    x,
    y: boxY,
    w,
    h: boxH,
    r: SPACE.radius,
    fill: PALETTE.card,
    stroke: el.active ? PALETTE.accent : PALETTE.line,
    hit: el.active ? -1 : region,
  });

  if (el.active) drawSelectionAndCaret(p, lines, el.value, sel, x, w, boxY, boxH);

  if (el.value === '') {
    p.ops.push({
      op: 'text',
      x: x + FIELD_PAD_X + (el.active ? 8 : 0),
      y: boxY + boxH / 2,
      text: el.active ? 'Type, or hold push-to-talk' : 'Press to write',
      size: TYPE.body.size,
      weight: TYPE.body.weight,
      color: PALETTE.muted,
      align: 'left',
    });
  } else {
    lines.forEach((line, i) => {
      p.ops.push({
        op: 'text',
        x: x + FIELD_PAD_X,
        y: boxY + FIELD_PAD_Y + TYPE.body.line * (i + 0.5),
        text: line.text,
        size: TYPE.body.size,
        weight: TYPE.body.weight,
        color: PALETTE.ink,
        align: 'left',
      });
    });
    if (truncated) {
      p.ops.push({
        op: 'text',
        x: x + FIELD_PAD_X,
        y: boxY + FIELD_PAD_Y + TYPE.body.line * (lines.length + 0.5),
        text: '…',
        size: TYPE.body.size,
        weight: TYPE.body.weight,
        color: PALETTE.muted,
        align: 'left',
      });
    }
  }
  return labelH + boxH;
}
