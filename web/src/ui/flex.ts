import type { TextAlign, UiElement } from './elements.ts';
import type { Pass, Size } from './ops.ts';
import { statusLook } from './status.ts';
import { fitEnds, fitTail, fitText, wrapEnds, wrapText, type Measure } from './text.ts';
import { PALETTE, SPACE, TYPE, type Font } from './theme.ts';

/**
 * The `Flex` element: rows and columns that say where things stand, with gaps, padding, alignment, spare
 * room shared out by `grow`, and sizes of their own. A pure function, like the rest of layout.ts, which
 * passes in how one element is laid out.
 */

export type Place = (p: Pass, el: UiElement, x: number, y: number, w: number, h?: number) => number;

type Flex = Extract<UiElement, { type: 'Flex' }>;
type Words = Extract<UiElement, { type: 'Title' | 'Text' | 'Label' | 'Badge' }>;
type Dir = Flex['direction'];

/** No control is smaller than this either way, also where it asks to be. */
export const MIN_CONTROL = SPACE.row;
/** The least width of a slider and of a progress bar that nothing gives a width. */
const SLIDER_W = 500;
const PROGRESS_W = 285;
const TEXT_LINES = 40;

export const SWITCH = { w: 116, h: 62 } as const;
export const ICON = 40;
export const BUTTON_MIN_W = 180;

export const fontOf = (el: Words): Font => TYPE[el.font ?? (el.type === 'Title' ? 'title' : el.type === 'Label' ? 'label' : 'body')];

/** The lines a `Title`, `Text` or `Label` is drawn as, `w` across. */
export function textLines(el: Words, w: number, measure: Measure): string[] {
  const font = fontOf(el);
  const lines = el.lines ?? (el.type === 'Title' ? 3 : el.type === 'Label' ? 4 : TEXT_LINES);
  if (lines === 1 && el.cut) return [(el.cut === 'start' ? fitTail : el.cut === 'middle' ? fitEnds : fitText)(el.text, font, w, measure)];
  return (el.cut === 'middle' ? wrapEnds : wrapText)(el.text, font, w, lines, measure);
}

/** Where a line of `align` begins in a box at `x`, `w` across. */
export const alignedX = (align: TextAlign, x: number, w: number): number => (align === 'center' ? x + w / 2 : align === 'right' ? x + w : x);

const isControl = (el: UiElement): boolean => el.type === 'Button' || el.type === 'Toggle' || el.type === 'Slider';

/** The least height of an element, whatever room it is given: a control has to be hit. */
const leastHeight = (el: UiElement): number => (el.type === 'Slider' ? TYPE.body.line + MIN_CONTROL : isControl(el) ? MIN_CONTROL : 0);

const growOf = (el: UiElement): number => el.sizing?.grow ?? (el.type === 'Spacer' && el.size === undefined ? 1 : 0);

/** How wide an element is by itself, where it says; `maxW`: the room there is. */
function naturalWidth(p: Pass, el: UiElement, maxW: number): number | undefined {
  switch (el.type) {
    case 'Button':
      return Math.max(BUTTON_MIN_W, p.measure(el.label, TYPE.button) + 72);
    case 'Toggle':
      return SWITCH.w + 24 + (el.label === '' ? 0 : p.measure(el.label, TYPE.body) + 24);
    case 'Slider':
      return SLIDER_W;
    case 'Progress':
      return PROGRESS_W;
    case 'Badge':
      return p.measure(el.text, TYPE.label) + 40;
    case 'Value':
      return p.measure(el.value, TYPE[el.font ?? 'value']);
    case 'Status': {
      const word = el.word ?? statusLook(el.activity).word;
      return ICON + 18 + p.measure(word, TYPE.button) + (el.detail === '' ? 0 : 18 + p.measure(el.detail, TYPE.body));
    }
    case 'Title':
    case 'Text':
    case 'Label':
      return textLines(el, maxW, p.measure).reduce((max, line) => Math.max(max, p.measure(line, fontOf(el))), 0);
    default:
      return undefined;
  }
}

/** How tall an element that is not a `Flex` is at `w`: it is laid out on a sheet that is thrown away. */
function heightAt(p: Pass, place: Place, el: UiElement, w: number): number {
  return place({ measure: p.measure, ops: [], hits: [], changed: () => {}, sizes: p.sizes! }, el, 0, 0, w);
}

/** The size an element wants when it may be `maxW` wide at most, as a child of a `dir`. */
function sizeFor(p: Pass, place: Place, el: UiElement, maxW: number, dir: Dir): Readonly<Size> {
  let known = p.sizes!.get(el);
  if (!known) p.sizes!.set(el, (known = new Map()));
  const key = dir === 'row' ? maxW : -1 - maxW;
  let size = known.get(key);
  if (!size) known.set(key, (size = sizeOf(p, place, el, maxW, dir)));
  return size;
}

/** What grew past the width it asked for, without that width: it is as tall as it is at the width it has. */
const freed = new WeakMap<UiElement, UiElement>();

/** How tall a child of a row is at `kw`, the width the row gave it. */
function heightIn(p: Pass, place: Place, kid: UiElement, kw: number): number {
  const width = kid.sizing?.width;
  if (width === undefined || kw <= width || growOf(kid) === 0) return sizeFor(p, place, kid, kw, 'row').h;
  let free = freed.get(kid);
  if (!free) {
    const { width: _width, ...sizing } = kid.sizing!;
    freed.set(kid, (free = { ...kid, sizing } as UiElement));
  }
  return sizeFor(p, place, free, kw, 'row').h;
}

/** The lines of each row that wraps, at each width it was asked for: the same lines are sized and then filled. */
const folds = new WeakMap<Flex, Map<number, Flex | null>>();

/**
 * A row that wraps and does not fit `inner`, as the column of rows it is laid out as: each line takes the
 * children that fit side by side at the width they want, and one at the least. Null where one line holds all.
 */
function folded(p: Pass, place: Place, el: Flex, inner: number): Flex | null {
  if (el.direction !== 'row' || !el.wrap || el.children.length < 2) return null;
  let known = folds.get(el);
  if (!known) folds.set(el, (known = new Map()));
  let fold = known.get(inner);
  if (fold !== undefined) return fold;
  const lines: UiElement[][] = [];
  let taken = 0;
  for (const kid of el.children) {
    const w = sizeFor(p, place, kid, inner, 'row').w;
    if (lines.length === 0 || taken + el.gap + w > inner) {
      lines.push([kid]);
      taken = w;
    } else {
      lines.at(-1)!.push(kid);
      taken += el.gap + w;
    }
  }
  const { sizing: _sizing, wrap: _wrap, ...row } = el;
  fold = lines.length < 2 ? null : { type: 'Flex', direction: 'column', gap: el.gap, padding: 0, justify: 'start', align: 'stretch', children: lines.map((children): Flex => ({ ...row, padding: 0, children })) };
  known.set(inner, fold);
  return fold;
}

function sizeOf(p: Pass, place: Place, el: UiElement, maxW: number, dir: Dir): Size {
  const { width, height } = el.sizing ?? {};
  const mw = Math.max(0, width !== undefined ? Math.min(width, maxW) : maxW);
  let w = 0;
  let h = 0;
  const lines = el.type === 'Flex' ? folded(p, place, el, Math.max(0, mw - 2 * el.padding)) : null;
  if (el.type === 'Flex' && lines) {
    const s = sizeFor(p, place, lines, Math.max(0, mw - 2 * el.padding), 'column');
    w = s.w + 2 * el.padding;
    h = s.h + 2 * el.padding;
  } else if (el.type === 'Flex') {
    const inner = Math.max(0, mw - 2 * el.padding);
    const gaps = el.gap * Math.max(0, el.children.length - 1);
    if (el.direction === 'column') {
      for (const kid of el.children) {
        const s = sizeFor(p, place, kid, inner, 'column');
        w = Math.max(w, s.w);
        h += s.h;
      }
      h += gaps;
    } else {
      rowWidths(p, place, el, inner).ws.forEach((kw, i) => {
        w += kw;
        h = Math.max(h, heightIn(p, place, el.children[i]!, kw));
      });
      w += gaps;
    }
    w += 2 * el.padding;
    h += 2 * el.padding;
  } else if (el.type === 'Spacer') {
    if (dir === 'row') w = Math.min(el.size ?? 0, mw);
    else h = el.size ?? 0;
  } else if (el.type === 'Divider') {
    // It always runs across its parent; this is only the room it takes along it.
    if (dir === 'row') w = SPACE.gap;
    else h = SPACE.gap;
  } else {
    w = Math.min(mw, naturalWidth(p, el, mw) ?? mw);
    h = heightAt(p, place, el, dir === 'column' ? mw : w);
  }
  if (width !== undefined) w = mw;
  if (height !== undefined) h = height;
  if (isControl(el)) {
    w = Math.max(MIN_CONTROL, w);
    h = Math.max(leastHeight(el), h);
  }
  return { w, h };
}

/** Widths of a row's children inside `inner`, and the room left over once those that grow have taken theirs. */
function rowWidths(p: Pass, place: Place, el: Flex, inner: number): { ws: number[]; spare: number } {
  const kids = el.children;
  const ws = kids.map((kid) => sizeFor(p, place, kid, inner, 'row').w);
  const sum = ws.reduce((all, w) => all + w, 0);
  const grow = kids.reduce((all, kid) => all + growOf(kid), 0);
  const room = inner - el.gap * Math.max(0, kids.length - 1);
  let spare = room - sum;
  if (spare < 0 && sum > 0) {
    // Too much for the row: everything gives way in proportion, controls only down to their least size.
    const factor = Math.max(0, room) / sum;
    for (let i = 0; i < ws.length; i++) {
      const w = Math.floor(ws[i]! * factor);
      ws[i] = isControl(kids[i]!) ? Math.max(MIN_CONTROL, w) : w;
    }
    spare = 0;
  } else if (spare > 0 && grow > 0) {
    for (let i = 0; i < ws.length; i++) ws[i]! += (spare * growOf(kids[i]!)) / grow;
    spare = 0;
  }
  return { ws, spare: Math.max(0, spare) };
}

/** Where the first child starts and what is added to each gap. */
function justify(el: Flex, spare: number): { lead: number; between: number } {
  if (spare <= 0) return { lead: 0, between: 0 };
  if (el.justify === 'center') return { lead: spare / 2, between: 0 };
  if (el.justify === 'end') return { lead: spare, between: 0 };
  if (el.justify === 'between' && el.children.length > 1) return { lead: 0, between: spare / (el.children.length - 1) };
  return { lead: 0, between: 0 };
}

const cross = (align: Flex['align'], room: number, size: number): number => (align === 'center' ? (room - size) / 2 : align === 'end' ? room - size : 0);

/** Puts an element into its rectangle. */
function put(p: Pass, place: Place, el: UiElement, x: number, y: number, w: number, h: number): void {
  switch (el.type) {
    case 'Flex':
      fill(p, place, el, x, y, w, h);
      return;
    case 'Spacer':
      return;
    case 'Divider': {
      const flat = w >= h;
      p.ops.push({ op: 'box', x: flat ? x : x + w / 2 - 1.5, y: flat ? y + h / 2 - 1.5 : y, w: flat ? w : 3, h: flat ? 3 : h, r: 1.5, fill: PALETTE.line, stroke: '', hit: -1 });
      return;
    }
    case 'Card':
    case 'Button':
    case 'Toggle':
      place(p, el, x, y, w, h);
      return;
    case 'Slider':
      // Its track stands at the bottom of the room it has.
      place(p, el, x, y + h - heightAt(p, place, el, w), w);
      return;
    case 'Value':
    case 'Status':
    case 'Badge':
    case 'Progress':
    case 'Label':
      place(p, el, x, y + (h - heightAt(p, place, el, w)) / 2, w);
      return;
    default:
      place(p, el, x, y, w);
  }
}

function fill(p: Pass, place: Place, el: Flex, x: number, y: number, w: number, h: number): void {
  const innerW = Math.max(0, w - 2 * el.padding);
  const innerH = Math.max(0, h - 2 * el.padding);
  const kids = el.children;
  const lines = folded(p, place, el, innerW);
  if (lines) {
    fill(p, place, lines, x + el.padding, y + el.padding, innerW, innerH);
    return;
  }
  if (el.direction === 'column') {
    const sizes = kids.map((kid) => ({ ...sizeFor(p, place, kid, innerW, 'column') }));
    const grow = kids.reduce((all, kid) => all + growOf(kid), 0);
    let spare = innerH - sizes.reduce((all, s) => all + s.h, el.gap * Math.max(0, kids.length - 1));
    if (spare > 0 && grow > 0) {
      sizes.forEach((s, i) => (s.h += (spare * growOf(kids[i]!)) / grow));
      spare = 0;
    }
    const { lead, between } = justify(el, spare);
    let cy = y + el.padding + lead;
    sizes.forEach((s, i) => {
      const kid = kids[i]!;
      const stretch = kid.type === 'Divider' || (el.align === 'stretch' && kid.sizing?.width === undefined);
      const kw = stretch ? Math.max(isControl(kid) ? MIN_CONTROL : 0, innerW) : s.w;
      put(p, place, kid, x + el.padding + (stretch ? 0 : cross(el.align, innerW, kw)), cy, kw, s.h);
      cy += s.h + el.gap + between;
    });
    return;
  }
  const { ws, spare } = rowWidths(p, place, el, innerW);
  const { lead, between } = justify(el, spare);
  let cx = x + el.padding + lead;
  ws.forEach((kw, i) => {
    const kid = kids[i]!;
    const stretch = kid.type === 'Divider' || (el.align === 'stretch' && kid.sizing?.height === undefined);
    const kh = stretch ? Math.max(leastHeight(kid), innerH) : heightIn(p, place, kid, kw);
    put(p, place, kid, cx, y + el.padding + (stretch ? 0 : cross(el.align, innerH, kh)), kw, kh);
    cx += kw + el.gap + between;
  });
}

/**
 * A measure that asks only once for the same text: nested rows try their children at many widths, and each try
 * breaks the same words again.
 */
function remembered(measure: Measure): Measure {
  const known = new Map<string, number>();
  return (text, style) => {
    const key = `${style.size} ${style.weight} ${style.italic ? 'i' : ''}${style.mono ? 'm' : ''} ${text}`;
    let width = known.get(key);
    if (width === undefined) known.set(key, (width = measure(text, style)));
    return width;
  };
}

/** `el` at `x`,`y`, `w` across and `h` tall, or as tall as it wants to be; returns its height. */
export function layoutFlex(p: Pass, place: Place, el: Flex, x: number, y: number, w: number, h?: number): number {
  if (!p.sizes) {
    p.sizes = new Map();
    p.measure = remembered(p.measure);
  }
  const height = h ?? el.sizing?.height ?? sizeFor(p, place, el, w, 'column').h;
  fill(p, place, el, x, y, w, height);
  return height;
}
