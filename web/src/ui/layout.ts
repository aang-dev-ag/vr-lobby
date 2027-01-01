import type { UiElement } from './elements.ts';
import { layoutField } from './field.ts';
import { alignedX, BUTTON_MIN_W, fontOf, ICON, layoutFlex, SWITCH, textLines } from './flex.ts';
import { layoutHtml } from './html.ts';
import { layoutMarkdown } from './markdown.ts';
import type { Hit, Layout, Op, Pass } from './ops.ts';
import { statusLook } from './status.ts';
import { fitEnds, fitText, wrapText, type Measure } from './text.ts';
import { PALETTE, SPACE, TYPE, toneColor, type Font } from './theme.ts';
import { layoutTranscript } from './transcript.ts';
import { CONTROL_FILL } from './paint.ts';
import { layoutVideo, type VideoSlots } from './video.ts';

export type { Hit, Layout, Op, Pass };

/**
 * Where everything in a window goes: a pure function of the elements and a width, with the width of
 * text supplied from outside. It returns a flat list of things to draw and the regions that answer to
 * the pointer. Units are logical pixels.
 */

const BADGE_H = 54;

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

function text(p: Pass, x: number, y: number, s: string, font: Font, color: string, align: 'left' | 'center' | 'right' = 'left'): void {
  p.ops.push({ op: 'text', x, y, text: s, size: font.size, weight: font.weight, color, align });
}

/** Wrapped lines from `y` down; returns their height. */
function paragraph(p: Pass, s: string, font: Font, color: string, x: number, y: number, w: number, maxLines: number): number {
  const lines = wrapText(s, font, w, maxLines, p.measure);
  lines.forEach((line, i) => text(p, x, y + font.line * (i + 0.5), line, font, color));
  return lines.length * font.line;
}

function box(p: Pass, x: number, y: number, w: number, h: number, r: number, fill: string, hit = -1, stroke = ''): Extract<Op, { op: 'box' }> {
  const op = { op: 'box' as const, x, y, w, h, r, fill, stroke, hit };
  p.ops.push(op);
  return op;
}

/** Makes a region answer to the pointer, if there is something for it to do. */
function hit(p: Pass, region: Hit): number {
  if (!region.press && !region.slide && !region.select) return -1;
  p.hits.push(region);
  return p.hits.length - 1;
}

/** `el` in a column at `x`,`y`, `w` across, and `h` tall where it is given more room than it takes; returns its height. */
function place(p: Pass, el: UiElement, x: number, y: number, w: number, h?: number): number {
  switch (el.type) {
    case 'Column':
      return stack(p, el.children, x, y, w, SPACE.gap);
    case 'List':
      return stack(p, el.children, x, y, w, SPACE.gap / 2);
    case 'Row':
      return row(p, el.children, x, y, w);
    case 'Flex':
      return layoutFlex(p, place, el, x, y, w, h);
    case 'Card':
      return card(p, el, x, y, w, h);
    case 'Title':
    case 'Text':
    case 'Label': {
      const font = fontOf(el);
      const align = el.align ?? 'left';
      const lines = textLines(el, w, p.measure);
      lines.forEach((line, i) => text(p, alignedX(align, x, w), y + font.line * (i + 0.5), line, font, toneColor(el.tone), align));
      return lines.length * font.line;
    }
    case 'Value': {
      const font = TYPE[el.font ?? 'value'];
      const align = el.align ?? 'left';
      text(p, alignedX(align, x, w), y + font.line / 2, fitText(el.value, font, w, p.measure), font, toneColor(el.tone), align);
      return el.caption === '' ? font.line : font.line + paragraph(p, el.caption, TYPE.label, PALETTE.muted, x, y + font.line, w, 3);
    }
    case 'Badge': {
      const s = fitText(el.text, TYPE.label, w - 40, p.measure);
      const width = Math.min(w, p.measure(s, TYPE.label) + 40);
      box(p, x, y, width, BADGE_H, BADGE_H / 2, PALETTE.card, -1, toneColor(el.tone));
      text(p, x + width / 2, y + BADGE_H / 2 + 1, s, TYPE.label, toneColor(el.tone), 'center');
      return BADGE_H;
    }
    case 'Progress': {
      let top = 0;
      if (el.caption !== '') top = paragraph(p, el.caption, TYPE.label, PALETTE.muted, x, y, w, 2) + 8;
      p.ops.push({ op: 'bar', x, y: y + top, w, h: 22, frac: clamp01(el.value), color: toneColor(el.tone) });
      return top + 22;
    }
    case 'Divider':
      box(p, x, y, w, 3, 1.5, PALETTE.line);
      return 3;
    case 'Spacer':
      return el.size ?? SPACE.gap;
    case 'Item':
      return item(p, el, x, y, w);
    case 'Button':
      return button(p, el, x, y, w, h);
    case 'Tile':
      return tile(p, el, x, y, w, h);
    case 'Toggle':
      return toggle(p, el, x, y, w, h);
    case 'Slider':
      return slider(p, el, x, y, w);
    case 'Status':
      return status(p, el, x, y, w);
    case 'Field':
      return layoutField(p, el, x, y, w);
    case 'Markdown':
      return layoutMarkdown(p, el, x, y, w);
    case 'Html':
      return layoutHtml(p, el, x, y, w);
    case 'Video':
      return layoutVideo(p, el, x, y, w);
    case 'Transcript':
      return layoutTranscript(p, el, x, y, w);
  }
}

const TILE_H = 210;

function tile(p: Pass, el: Extract<UiElement, { type: 'Tile' }>, x: number, y: number, w: number, h = TILE_H): number {
  const { label, selected, picture, swatch, press, key } = el;
  const at = hit(p, { x, y, w, h, ...(press ? { press } : {}), ...(key === undefined ? {} : { key }) });
  p.ops.push({ op: 'tile', x, y, w, h, label, selected, swatch, ...(picture ? { picture } : {}), hit: at });
  return h;
}

function stack(p: Pass, children: readonly UiElement[], x: number, y: number, w: number, gap: number): number {
  let h = 0;
  for (const child of children) {
    const own = place(p, child, x, y + h, w);
    if (own > 0) h += own + gap;
  }
  return Math.max(0, h - gap);
}

/** How wide an element is by itself, or undefined for one that takes what is left. */
function naturalWidth(p: Pass, el: UiElement): number | undefined {
  switch (el.type) {
    case 'Button':
      return el.icon ? SPACE.button : Math.max(BUTTON_MIN_W, p.measure(el.label, TYPE.button) + 72);
    case 'Badge':
      return p.measure(el.text, TYPE.label) + 40;
    case 'Label':
      return p.measure(el.text, TYPE.label) + 2;
    case 'Status': {
      const word = el.word ?? statusLook(el.activity).word;
      return ICON + 18 + p.measure(word, TYPE.button) + (el.detail === '' ? 0 : 18 + p.measure(el.detail, TYPE.body));
    }
    default:
      return undefined;
  }
}

function rowWidths(p: Pass, children: readonly UiElement[], inner: number): number[] {
  // Buttons side by side are equally wide: they are a choice.
  const square = (c: UiElement): boolean => c.type === 'Button' && c.icon !== undefined;
  if (children.every((c) => c.type === 'Button')) {
    // Those with a sign are as wide as they are high, and the rest share what is left.
    const signs = children.filter(square).length;
    if (signs > 0 && signs < children.length) return children.map((c) => (square(c) ? SPACE.button : (inner - signs * SPACE.button) / (children.length - signs)));
    return children.map(() => inner / children.length);
  }
  const natural = children.map((c) => naturalWidth(p, c));
  const fixed = natural.reduce<number>((sum, n) => sum + (n ?? 0), 0);
  const flexible = natural.filter((n) => n === undefined).length;
  // Where there is no room left for the flexible ones, all share equally.
  if (fixed > inner || (flexible > 0 && (inner - fixed) / flexible < 120)) return children.map(() => inner / children.length);
  return natural.map((n) => n ?? (inner - fixed) / flexible);
}

function row(p: Pass, children: readonly UiElement[], x: number, y: number, w: number): number {
  if (children.length === 0) return 0;
  const inner = w - SPACE.gap * (children.length - 1);
  const widths = rowWidths(p, children, inner);
  const placed: Array<{ ops: [number, number]; hits: [number, number]; h: number }> = [];
  let cx = x;
  children.forEach((child, i) => {
    const ops = p.ops.length;
    const hits = p.hits.length;
    const h = place(p, child, cx, y, widths[i]!);
    placed.push({ ops: [ops, p.ops.length], hits: [hits, p.hits.length], h });
    cx += widths[i]! + SPACE.gap;
  });
  const height = Math.max(...placed.map((c) => c.h));
  // Cards are as tall as the row; anything smaller stands in the middle of it.
  placed.forEach((c, i) => {
    if (children[i]!.type === 'Card') {
      const face = p.ops[c.ops[0]];
      if (face?.op === 'box') face.h = height;
      return;
    }
    const dy = (height - c.h) / 2;
    if (dy <= 0) return;
    for (let k = c.ops[0]; k < c.ops[1]; k++) p.ops[k]!.y += dy;
    for (let k = c.hits[0]; k < c.hits[1]; k++) p.hits[k]!.y += dy;
  });
  return height;
}

/** `given`: how tall it has to be; a child that is alone in it gets the room under the title. */
function card(p: Pass, el: Extract<UiElement, { type: 'Card' }>, x: number, y: number, w: number, given?: number): number {
  const face = box(p, x, y, w, 0, SPACE.radius, PALETTE.card);
  const inner = w - SPACE.cardPad * 2;
  let h: number = SPACE.cardPad;
  if (el.title !== '') h += paragraph(p, el.title, TYPE.label, PALETTE.muted, x + SPACE.cardPad, y + h, inner, 2) + SPACE.gap / 2;
  if (given !== undefined && el.children.length === 1) {
    place(p, el.children[0]!, x + SPACE.cardPad, y + h, inner, Math.max(0, given - h - SPACE.cardPad));
    h = given;
  } else h += stack(p, el.children, x + SPACE.cardPad, y + h, inner, SPACE.gap) + SPACE.cardPad;
  face.h = h;
  return h;
}

function item(p: Pass, el: Extract<UiElement, { type: 'Item' }>, x: number, y: number, w: number): number {
  const inner = w - SPACE.cardPad * 2;
  const titles = wrapText(el.title, TYPE.body, inner, 2, p.measure);
  const details = el.detail === '' ? [] : wrapText(el.detail, TYPE.small, inner, 2, p.measure);
  const h = Math.max(SPACE.row, titles.length * TYPE.body.line + details.length * TYPE.small.line + 24);
  const region = hit(p, { x, y, w, h, ...owned(el), ...(el.press ? { press: el.press } : {}) });
  box(p, x, y, w, h, SPACE.radius, el.press ? PALETTE.button : PALETTE.card, region);
  let cy = y + (h - titles.length * TYPE.body.line - details.length * TYPE.small.line) / 2;
  for (const line of titles) {
    text(p, x + SPACE.cardPad, cy + TYPE.body.line / 2, line, TYPE.body, PALETTE.ink);
    cy += TYPE.body.line;
  }
  for (const line of details) {
    text(p, x + SPACE.cardPad, cy + TYPE.small.line / 2, line, TYPE.small, PALETTE.muted);
    cy += TYPE.small.line;
  }
  return h;
}

const owned = (el: { ownerOnly?: true }): { ownerOnly?: true } => (el.ownerOnly ? { ownerOnly: true } : {});

const keyed = (el: { key?: string }): { key?: string } => (el.key === undefined ? {} : { key: el.key });

function button(p: Pass, el: Extract<UiElement, { type: 'Button' }>, x: number, y: number, w: number, h: number = SPACE.button): number {
  const region = hit(p, { x, y, w, h, ...keyed(el), ...owned(el), ...(el.press ? { press: el.press } : {}) });
  const fill = CONTROL_FILL[el.on ? 'on' : el.style === 'normal' ? 'plain' : el.style];
  box(p, x, y, w, h, SPACE.radius, fill, region);
  if (el.icon) {
    p.ops.push({ op: 'icon', x: x + (w - ICON) / 2, y: y + (h - ICON) / 2, size: ICON, icon: el.icon, color: el.press ? PALETTE.ink : PALETTE.muted });
    return h;
  }
  const label = (el.cut === 'middle' ? fitEnds : fitText)(el.label, TYPE.button, w - 32, p.measure);
  text(p, x + w / 2, y + h / 2 + 1, label, TYPE.button, el.press ? PALETTE.ink : PALETTE.muted, 'center');
  return h;
}

function toggle(p: Pass, el: Extract<UiElement, { type: 'Toggle' }>, x: number, y: number, w: number, h: number = SPACE.row): number {
  const region = hit(p, { x, y, w, h, ...keyed(el), ...owned(el), ...(el.set ? { press: () => el.set!(!el.on) } : {}) });
  box(p, x, y, w, h, SPACE.radius, 'transparent', region);
  if (el.label !== '') text(p, x + 12, y + h / 2, fitText(el.label, TYPE.body, w - SWITCH.w - 36, p.measure), TYPE.body, PALETTE.ink);
  const at = el.label === '' ? x + (w - SWITCH.w) / 2 : x + w - SWITCH.w - 12;
  p.ops.push({ op: 'switch', x: at, y: y + (h - SWITCH.h) / 2, w: SWITCH.w, h: SWITCH.h, on: el.on });
  return h;
}

function status(p: Pass, el: Extract<UiElement, { type: 'Status' }>, x: number, y: number, w: number): number {
  const look = statusLook(el.activity);
  const tone = toneColor(el.tone ?? look.tone);
  const line = TYPE.body.line;
  p.ops.push({ op: 'icon', x, y: y + (line - ICON) / 2, size: ICON, icon: look.icon, color: tone });
  const tx = x + ICON + 18;
  const word = fitText(el.word ?? look.word, TYPE.button, w - ICON - 18, p.measure);
  if (word !== '') text(p, tx, y + line / 2, word, TYPE.button, tone);
  const rest = w - ICON - 36 - p.measure(word, TYPE.button);
  if (el.detail !== '' && rest > 80) {
    text(p, tx + p.measure(word, TYPE.button) + 18, y + line / 2, fitText(el.detail, TYPE.body, rest, p.measure), TYPE.body, PALETTE.muted);
  }
  return line;
}

function slider(p: Pass, el: Extract<UiElement, { type: 'Slider' }>, x: number, y: number, w: number): number {
  const top = TYPE.body.line;
  const h = top + SPACE.row;
  const span = el.max - el.min;
  const frac = span > 0 ? clamp01((el.value - el.min) / span) : 0;
  const trackX = x + 30;
  const trackW = Math.max(1, w - 60);
  const shown = el.shown ?? String(Math.round(el.value * 100) / 100);
  const room = el.shown === undefined ? w - 180 : w - p.measure(shown, TYPE.button) - 36;
  text(p, x + 12, y + top / 2, fitText(el.label, TYPE.body, room, p.measure), TYPE.body, PALETTE.ink);
  text(p, x + w - 12, y + top / 2, shown, TYPE.button, PALETTE.accent, 'right');
  const region = hit(p, {
    x,
    y: y + top,
    w,
    h: SPACE.row,
    ...keyed(el),
    ...(el.set && span > 0 ? { slide: { trackX, trackW, min: el.min, max: el.max, step: el.step, set: el.set, done: el.done } } : {}),
  });
  box(p, x, y + top, w, SPACE.row, SPACE.radius, 'transparent', region);
  p.ops.push({ op: 'slider', x: trackX, y: y + top + SPACE.row / 2, w: trackW, frac });
  return h;
}

/** The elements one under another, `width` across, from 0,0. */
export function layoutElements(
  children: readonly UiElement[],
  width: number,
  measure: Measure,
  changed: () => void = () => {},
  videos?: VideoSlots,
  onLink?: (href: string, label: string) => void,
): Layout {
  const p: Pass = { measure, ops: [], hits: [], marks: [], changed, videos, onLink };
  const height = stack(p, children, 0, 0, width, SPACE.gap);
  return { width, height, ops: p.ops, hits: p.hits, marks: p.marks! };
}

/** The region at `x`,`y`, the topmost where they lie over each other, or -1. */
export function hitAt(hits: readonly Hit[], x: number, y: number): number {
  for (let i = hits.length - 1; i >= 0; i--) {
    const r = hits[i]!;
    if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return i;
  }
  return -1;
}

/** What a slider is set to with the pointer at `x`: on a step where it has one, else to two decimals. */
export function slideTo(slide: NonNullable<Hit['slide']>, x: number): number {
  const { min, max, step } = slide;
  const value = min + clamp01((x - slide.trackX) / slide.trackW) * (max - min);
  if (!step) return Math.round(value * 100) / 100;
  // Twelve digits: enough for any step, and 0.1 + 0.2 comes out as 0.3.
  return Math.min(max, Math.max(min, Number((min + Math.round((value - min) / step) * step).toPrecision(12))));
}
