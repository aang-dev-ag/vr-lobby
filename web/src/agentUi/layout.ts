import { autoApproveAsk, canAutoApprove, canRestart } from './hostedView.ts';
import {
  PANEL_WIDTH,
  formatValue,
  type AgentStatus,
  type Change,
  type ContainerNode,
  type Format,
  type HostedAgent,
  type PanelDoc,
  type PanelNode,
  type PanelState,
  type ProvidersState,
  type Scalar,
  type Tone,
} from './types.ts';

/**
 * Where everything on the agent panel goes: a pure function of the document, the state and the
 * host's own state, with the width of text supplied from outside so that it runs without a canvas.
 * It returns a flat list of things to draw and the regions that can be pressed. Units are logical
 * pixels, 1024 across.
 *
 * The frame belongs to the host: header, Keep/Undo bar, error footer and the permission question.
 * The agent's widgets are laid out inside the content rectangle only and are clipped to it, so they
 * can neither cover nor imitate the frame.
 */

export interface TextStyle {
  size: number;
  weight: number;
}
/** Width of `text` in logical pixels when drawn in `style`. */
export type Measure = (text: string, style: TextStyle) => number;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Colours by name; `draw.ts` knows what they look like. */
export type Color = Tone | 'accent' | 'panel' | 'card' | 'button' | 'primary' | 'dangerFill' | 'line' | 'scrim' | 'modal' | 'none';

/**
 * One thing to draw. `clip` commands belong to the agent's content and are drawn clipped to
 * `PanelLayout.content`. `hit` is the index of the region a shape is the face of, or -1.
 * Text is placed by the middle of its line.
 */
export type DrawCmd =
  | { op: 'rect'; x: number; y: number; w: number; h: number; r: number; fill: Color; stroke: Color; clip: boolean; hit: number }
  | {
      op: 'text';
      x: number;
      y: number;
      text: string;
      size: number;
      weight: number;
      color: Color;
      align: 'left' | 'center' | 'right';
      dim: boolean;
      clip: boolean;
    }
  | { op: 'progress'; x: number; y: number; w: number; h: number; frac: number; color: Color; clip: boolean }
  | { op: 'toggle'; x: number; y: number; w: number; h: number; on: boolean; clip: boolean }
  | { op: 'slider'; x: number; y: number; w: number; h: number; frac: number; clip: boolean }
  | { op: 'dot'; x: number; y: number; r: number; color: Color; clip: boolean };

export type PickerKind = 'provider' | 'model' | 'effort';

export type HostTarget =
  | 'stop'
  | 'restart'
  | 'keep'
  | 'undo'
  | 'close'
  | 'auto-approve'
  | `confirm:${'on' | 'on-waiting' | 'cancel'}`
  | 'permission:cancel'
  | `permission:${string}`
  | 'sessions'
  | 'sessions:close'
  | 'session:new'
  | `session:${string}`
  | `sessions:${SessionsMode}`
  | `archive:${string}`
  | `restore:${string}`
  | `pick:${PickerKind}`
  | 'picker:prev'
  | 'picker:next'
  | 'picker:close'
  | `select:${PickerKind}:${string}`;

export type NodeTarget =
  | { widget: string; node: string; control: 'button' }
  | { widget: string; node: string; control: 'toggle'; bind: string; on: boolean }
  | {
      widget: string;
      node: string;
      control: 'slider';
      bind: string;
      min: number;
      max: number;
      step: number;
      /** Where the track runs: `min` at `trackX`, `max` at `trackX + trackW`. */
      trackX: number;
      trackW: number;
    };

export type HitRegion =
  | { key: string; rect: Rect; kind: 'host'; target: HostTarget }
  | { key: string; rect: Rect; kind: 'node'; target: NodeTarget };

export interface LayoutInput {
  panel: PanelDoc | null;
  state: PanelState;
  agent: HostedAgent | null;
  change: Change | null;
  /** What is wrong with the agent's files, from the `ui` frame. */
  errors: readonly string[];
  /** One line under the agent's name: what it is doing or saying. `tail` keeps the end when it is too long. */
  status?: { text: string; dim: boolean; tail: boolean };
  /** The player pressed Restart and the bridge has not answered yet. */
  restarting?: boolean;
  /** Configured ACP providers for the host config strip and picker overlay. */
  providers?: ProvidersState;
  /** Currently open host-owned selector overlay (never overrides a permission/auto-approve modal). */
  picker?: { kind: PickerKind; page: number } | null;
  scrollY: number;
  /** Leaves the close button out, where the surroundings have one of their own. */
  noClose?: boolean;
  /**
   * The agent's conversations to choose from, newest first; absent when it has none to offer. The agent's name then is a
   * button that opens the list (`open`), and the title of the open one stands beside it. Titles are the agent's words.
   */
  sessions?: { items: ReadonlyArray<{ id: string; title: string; mark?: string }>; current: string | null; open: boolean; archived?: ReadonlyArray<{ id: string; title: string; mark?: string }>; mode?: SessionsMode; canArchive?: boolean };
}

export interface PanelLayout {
  width: number;
  height: number;
  /** The viewport of the agent's content. */
  content: Rect;
  /** How tall the content is, of which `content.h` shows. */
  contentHeight: number;
  /** `scrollY` as used: clamped to 0..`maxScrollY`. */
  scrollY: number;
  maxScrollY: number;
  /** A question is up, the agent's or the host's own: only its buttons can be pressed, and the auto-approve switch above the agent's. */
  modal: boolean;
  /** The line under the agent's name is there in full, not cut to fit. */
  statusWhole: boolean;
  commands: DrawCmd[];
  hits: HitRegion[];
}

/** No control is smaller than this, either way. */
export const MIN_HIT = 64;
/** The smallest running text. */
export const MIN_TEXT = 28;
export const HEADER_H = 140;
/** Optional host-owned selector bar below the header when providers/model/effort are exposed. */
export const CONFIG_BAR_H = 78;
export const PICKER_ROWS = 6;
/** At most this much of the content shows; the rest scrolls. */
export const MAX_VIEWPORT_H = 1100;
const MIN_VIEWPORT_H = 160;
const PLACEHOLDER_H = 240;
const CHANGE_H = 100;
const BOTTOM_H = 14;
const PAD = 32;
const CARD_PAD = 20;
const CARD_TITLE_H = 44;
const BUTTON_H = 76;
const HOST_BUTTON_H = 68;
const AUTO_W = 262;

interface Font extends TextStyle {
  line: number;
}
const BODY: Font = { size: 30, weight: 500, line: 40 };
const TITLE: Font = { size: 40, weight: 600, line: 50 };
const LABEL: Font = { size: 26, weight: 600, line: 34 };
const DISPLAY: Font = { size: 92, weight: 600, line: 100 };
const VALUE_TITLE: Font = { size: 52, weight: 600, line: 62 };
const SMALL: Font = { size: MIN_TEXT, weight: 500, line: 38 };
const SMALL_BOLD: Font = { size: MIN_TEXT, weight: 600, line: 38 };
const BUTTON: Font = { size: 30, weight: 600, line: 40 };
const NAME: Font = { size: 34, weight: 600, line: 44 };
const MODAL_TITLE: Font = { size: 36, weight: 600, line: 46 };
const FONTS = { body: BODY, title: TITLE, label: LABEL, display: DISPLAY } as const;

const ELLIPSIS = '…';

/** The longest start of `text` that is whole UTF-16 characters and `n` units at most. */
function head(text: string, n: number): string {
  const code = text.charCodeAt(n - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

/** `text` if it fits in `maxW`, else its start with `…`. */
export function fitText(text: string, style: TextStyle, maxW: number, measure: Measure): string {
  if (measure(text, style) <= maxW) return text;
  let lo = 0;
  let hi = text.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measure(head(text, mid).trimEnd() + ELLIPSIS, style) <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return head(text, lo).trimEnd() + ELLIPSIS;
}

/** `text` if it fits in `maxW`, else `…` with its end: for a line that grows while it is read. */
export function fitTail(text: string, style: TextStyle, maxW: number, measure: Measure): string {
  if (measure(text, style) <= maxW) return text;
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (measure(ELLIPSIS + text.slice(mid).trimStart(), style) <= maxW) hi = mid;
    else lo = mid + 1;
  }
  const code = text.charCodeAt(lo);
  return ELLIPSIS + text.slice(code >= 0xdc00 && code <= 0xdfff ? lo + 1 : lo).trimStart();
}

/**
 * `text` broken into lines of at most `maxW`, at spaces where it can and inside a word where it must;
 * `\n` starts a new line. What does not fit in `maxLines` is cut and the last line ends in `…`.
 */
export function wrapText(text: string, style: TextStyle, maxW: number, maxLines: number, measure: Measure): string[] {
  // One line more than asked for, to know whether something was left over.
  const limit = maxLines + 1;
  const all: string[] = [];
  for (const paragraph of text.split('\n')) {
    if (all.length >= limit) break;
    let line = '';
    for (const word of paragraph.split(' ')) {
      if (all.length >= limit) break;
      if (word === '') continue;
      const candidate = line === '' ? word : `${line} ${word}`;
      if (measure(candidate, style) <= maxW) {
        line = candidate;
        continue;
      }
      if (line !== '') all.push(line);
      // A word wider than the line is broken where it has to be.
      let rest = word;
      while (all.length < limit && rest.length > 1 && measure(rest, style) > maxW) {
        let lo = 1;
        let hi = rest.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (measure(head(rest, mid), style) <= maxW) lo = mid;
          else hi = mid - 1;
        }
        const piece = head(rest, lo) || rest.slice(0, 2);
        all.push(piece);
        rest = rest.slice(piece.length);
      }
      line = rest;
    }
    all.push(line);
  }
  while (all.length > 1 && all[all.length - 1] === '') all.pop();
  if (all.length <= maxLines) return all;
  const lines = all.slice(0, maxLines);
  let last = lines[maxLines - 1];
  while (last.length > 0 && measure(last.trimEnd() + ELLIPSIS, style) > maxW) last = head(last, last.length - 1);
  lines[maxLines - 1] = last.trimEnd() + ELLIPSIS;
  return lines;
}

/**
 * `text` broken into all its lines, or, where those are more than `maxLines`, its first and its last ones
 * with a line between them that says how much is missing. For what the player decides on: the end of a
 * command matters as much as its start.
 */
export function wrapEnds(text: string, style: TextStyle, maxW: number, maxLines: number, measure: Measure): string[] {
  const all = wrapText(text, style, maxW, Number.MAX_SAFE_INTEGER, measure);
  if (all.length <= maxLines) return all;
  const tail = Math.max(1, Math.ceil((maxLines - 1) / 2));
  const start = Math.max(0, maxLines - 1 - tail);
  const missing = all.slice(start, all.length - tail).reduce((n, line) => n + line.length, 0);
  return [...all.slice(0, start), `[… ${missing} characters not shown …]`, ...all.slice(all.length - tail)];
}

/** `text` if it fits in `maxW`, else its two ends with `…` between them. */
export function fitEnds(text: string, style: TextStyle, maxW: number, measure: Measure): string {
  if (measure(text, style) <= maxW) return text;
  const start = fitText(text, style, maxW / 2, measure);
  return start + fitTail(text, style, maxW - measure(start, style), measure).slice(ELLIPSIS.length);
}

interface Size {
  w: number;
  h: number;
}
type Dir = 'column' | 'row';

/** What a layout pass carries along. */
interface Pass {
  measure: Measure;
  state: PanelState;
  commands: DrawCmd[];
  hits: HitRegion[];
  /** The content viewport: what lies wholly above or below it is not emitted. */
  top: number;
  bottom: number;
  widget: string;
  wraps: Map<string, string[]>;
  /** What `measureNode` found, by node, width and direction: a row asks twice about each child. */
  sizes: Map<PanelNode, Map<number, Readonly<Size>>>;
}

function wrapped(p: Pass, text: string, font: Font, maxW: number, maxLines: number): string[] {
  const key = `${font.size}|${font.weight}|${maxW}|${maxLines}|${text}`;
  let lines = p.wraps.get(key);
  if (!lines) {
    lines = wrapText(text, font, maxW, maxLines, p.measure);
    p.wraps.set(key, lines);
  }
  return lines;
}

/** A key such as `constructor` that is not set must not be found on `Object.prototype`. */
function valueOf(p: Pass, key: string): Scalar | undefined {
  return Object.hasOwn(p.state, key) ? p.state[key] : undefined;
}

function truthy(v: unknown): boolean {
  return v !== undefined && v !== false && v !== 0 && v !== '';
}

function shownText(p: Pass, n: { text?: string; bind?: string; format: Format }): string {
  return n.text !== undefined ? n.text : formatValue(n.bind === undefined ? undefined : valueOf(p, n.bind), n.format);
}

function isControl(n: PanelNode): boolean {
  return n.type === 'button' || n.type === 'toggle' || n.type === 'slider';
}

/** The least height of a node, whatever room it is given: a control has to be hit. */
function leastHeight(n: PanelNode): number {
  return n.type === 'slider' ? 44 + MIN_HIT : isControl(n) ? MIN_HIT : 0;
}

function growOf(n: PanelNode): number {
  return n.grow ?? (n.type === 'spacer' && n.size === undefined ? 1 : 0);
}

function valueFont(n: { style: 'display' | 'title' }): Font {
  return n.style === 'display' ? DISPLAY : VALUE_TITLE;
}

/** Widths of a row's children inside `inner`, and the room left over once those that grow have taken theirs. */
function rowWidths(p: Pass, n: ContainerNode, inner: number): { ws: number[]; spare: number } {
  const kids = n.children;
  const ws: number[] = [];
  let sum = 0;
  let grow = 0;
  for (const kid of kids) {
    const w = measureNode(p, kid, inner, 'row').w;
    ws.push(w);
    sum += w;
    grow += growOf(kid);
  }
  const room = inner - n.gap * Math.max(0, kids.length - 1);
  let spare = room - sum;
  if (spare < 0 && sum > 0) {
    // Too much for the row: everything gives way in proportion, controls only down to their least size.
    const factor = Math.max(0, room) / sum;
    for (let i = 0; i < ws.length; i++) {
      const w = Math.floor(ws[i] * factor);
      ws[i] = isControl(kids[i]) ? Math.max(MIN_HIT, w) : w;
    }
    spare = 0;
  } else if (spare > 0 && grow > 0) {
    for (let i = 0; i < ws.length; i++) ws[i] += (spare * growOf(kids[i])) / grow;
    spare = 0;
  }
  return { ws, spare: Math.max(0, spare) };
}

/** The size a node wants when it may be `maxW` wide at most, as a child of a `dir`. */
function measureNode(p: Pass, n: PanelNode, maxW: number, dir: Dir): Readonly<Size> {
  let known = p.sizes.get(n);
  if (!known) p.sizes.set(n, (known = new Map()));
  const key = dir === 'row' ? maxW : -1 - maxW;
  let size = known.get(key);
  if (!size) known.set(key, (size = sizeOf(p, n, maxW, dir)));
  return size;
}

function sizeOf(p: Pass, n: PanelNode, maxW: number, dir: Dir): Size {
  const mw = Math.max(0, n.width !== undefined ? Math.min(n.width, maxW) : maxW);
  let w = 0;
  let h = 0;
  switch (n.type) {
    case 'column': {
      const inner = Math.max(0, mw - 2 * n.padding);
      for (const kid of n.children) {
        const s = measureNode(p, kid, inner, 'column');
        w = Math.max(w, s.w);
        h += s.h;
      }
      w += 2 * n.padding;
      h += 2 * n.padding + n.gap * Math.max(0, n.children.length - 1);
      break;
    }
    case 'row': {
      const inner = Math.max(0, mw - 2 * n.padding);
      const { ws } = rowWidths(p, n, inner);
      for (let i = 0; i < ws.length; i++) {
        w += ws[i];
        h = Math.max(h, measureNode(p, n.children[i], ws[i], 'row').h);
      }
      w += 2 * n.padding + n.gap * Math.max(0, n.children.length - 1);
      h += 2 * n.padding;
      break;
    }
    case 'spacer':
      if (dir === 'row') w = Math.min(n.size ?? 0, mw);
      else h = n.size ?? 0;
      break;
    case 'divider':
      // It always runs across its parent; this is only the room it takes along it.
      if (dir === 'row') w = 18;
      else h = 18;
      break;
    case 'label':
      w = Math.min(mw, p.measure(n.text.toUpperCase(), LABEL));
      h = LABEL.line;
      break;
    case 'text': {
      const font = FONTS[n.style];
      const lines = wrapped(p, n.style === 'label' ? shownText(p, n).toUpperCase() : shownText(p, n), font, mw, n.lines);
      for (const line of lines) w = Math.max(w, p.measure(line, font));
      w = Math.min(w, mw);
      h = Math.max(1, lines.length) * font.line;
      break;
    }
    case 'value': {
      const font = valueFont(n);
      w = Math.min(mw, p.measure(shownText(p, n), font));
      h = font.line;
      break;
    }
    case 'status':
      w = Math.min(mw, 32 + p.measure(truthy(valueOf(p, n.bind)) ? n.on_text : n.off_text, BODY));
      h = BODY.line;
      break;
    case 'badge':
      w = Math.min(mw, 36 + p.measure(shownText(p, n), LABEL));
      h = 44;
      break;
    case 'progress':
      w = Math.min(mw, 240);
      h = 28;
      break;
    case 'button':
      w = Math.min(mw, 56 + p.measure(n.label, BUTTON));
      h = BUTTON_H;
      break;
    case 'toggle':
      w = Math.min(mw, 128 + (n.label ? 20 + p.measure(n.label, BODY) : 0));
      h = BUTTON_H;
      break;
    case 'slider':
      w = Math.min(mw, 420);
      h = 44 + MIN_HIT;
      break;
  }
  if (n.width !== undefined) w = mw;
  if (n.height !== undefined) h = n.height;
  if (isControl(n)) {
    w = Math.max(MIN_HIT, w);
    h = Math.max(leastHeight(n), h);
  }
  return { w, h };
}

function visible(p: Pass, y: number, h: number): boolean {
  return y + h > p.top && y < p.bottom;
}

function textCmd(
  p: Pass,
  text: string,
  font: TextStyle,
  color: Color,
  x: number,
  y: number,
  align: 'left' | 'center' | 'right',
  clip = true,
  dim = false,
): void {
  if (text === '') return;
  if (clip && !visible(p, y - font.size, 2 * font.size)) return;
  p.commands.push({ op: 'text', x, y, text, size: font.size, weight: font.weight, color, align, dim, clip });
}

function alignX(align: 'start' | 'center' | 'end', x: number, w: number): { x: number; align: 'left' | 'center' | 'right' } {
  if (align === 'center') return { x: x + w / 2, align: 'center' };
  if (align === 'end') return { x: x + w, align: 'right' };
  return { x, align: 'left' };
}

/** Offsets for `justify`: where the first child starts and what is added to each gap. */
function justify(n: ContainerNode, spare: number): { lead: number; between: number } {
  if (spare <= 0) return { lead: 0, between: 0 };
  if (n.justify === 'center') return { lead: spare / 2, between: 0 };
  if (n.justify === 'end') return { lead: spare, between: 0 };
  if (n.justify === 'between' && n.children.length > 1) return { lead: 0, between: spare / (n.children.length - 1) };
  return { lead: 0, between: 0 };
}

function cross(align: ContainerNode['align'], room: number, size: number): number {
  return align === 'center' ? (room - size) / 2 : align === 'end' ? room - size : 0;
}

/** Puts a node into its rectangle and emits what it looks like. */
function placeNode(p: Pass, n: PanelNode, x: number, y: number, w: number, h: number): void {
  switch (n.type) {
    case 'column': {
      const innerW = Math.max(0, w - 2 * n.padding);
      const innerH = Math.max(0, h - 2 * n.padding);
      const sizes: Size[] = [];
      let sum = n.gap * Math.max(0, n.children.length - 1);
      let grow = 0;
      for (const kid of n.children) {
        const s = measureNode(p, kid, innerW, 'column');
        sizes.push({ ...s });
        sum += s.h;
        grow += growOf(kid);
      }
      let spare = innerH - sum;
      if (spare > 0 && grow > 0) {
        for (let i = 0; i < sizes.length; i++) sizes[i].h += (spare * growOf(n.children[i])) / grow;
        spare = 0;
      }
      const { lead, between } = justify(n, spare);
      let cy = y + n.padding + lead;
      for (let i = 0; i < sizes.length; i++) {
        const kid = n.children[i];
        const stretch = kid.type === 'divider' || (n.align === 'stretch' && kid.width === undefined);
        const kw = stretch ? Math.max(isControl(kid) ? MIN_HIT : 0, innerW) : sizes[i].w;
        placeNode(p, kid, x + n.padding + (stretch ? 0 : cross(n.align, innerW, kw)), cy, kw, sizes[i].h);
        cy += sizes[i].h + n.gap + between;
      }
      return;
    }
    case 'row': {
      const innerW = Math.max(0, w - 2 * n.padding);
      const innerH = Math.max(0, h - 2 * n.padding);
      const { ws, spare } = rowWidths(p, n, innerW);
      const { lead, between } = justify(n, spare);
      let cx = x + n.padding + lead;
      for (let i = 0; i < ws.length; i++) {
        const kid = n.children[i];
        const stretch = kid.type === 'divider' || (n.align === 'stretch' && kid.height === undefined);
        const kh = stretch ? Math.max(leastHeight(kid), innerH) : measureNode(p, kid, ws[i], 'row').h;
        placeNode(p, kid, cx, y + n.padding + (stretch ? 0 : cross(n.align, innerH, kh)), ws[i], kh);
        cx += ws[i] + n.gap + between;
      }
      return;
    }
    case 'spacer':
      return;
    case 'divider':
      if (!visible(p, y, h)) return;
      if (w >= h) p.commands.push({ op: 'rect', x, y: y + h / 2 - 1, w, h: 2, r: 0, fill: 'line', stroke: 'none', clip: true, hit: -1 });
      else p.commands.push({ op: 'rect', x: x + w / 2 - 1, y, w: 2, h, r: 0, fill: 'line', stroke: 'none', clip: true, hit: -1 });
      return;
    case 'label':
      textCmd(p, fitText(n.text.toUpperCase(), LABEL, w, p.measure), LABEL, 'muted', x, y + h / 2, 'left');
      return;
    case 'text': {
      const font = FONTS[n.style];
      const words = n.style === 'label' ? shownText(p, n).toUpperCase() : shownText(p, n);
      const lines = wrapped(p, words, font, w, n.lines);
      const at = alignX(n.align, x, w);
      const color = n.style === 'label' && n.tone === 'ink' ? 'muted' : n.tone;
      for (let i = 0; i < lines.length; i++) textCmd(p, lines[i], font, color, at.x, y + (i + 0.5) * font.line, at.align);
      return;
    }
    case 'value': {
      const font = valueFont(n);
      const at = alignX(n.align, x, w);
      textCmd(p, fitText(shownText(p, n), font, w, p.measure), font, n.tone, at.x, y + h / 2, at.align);
      return;
    }
    case 'status': {
      const on = truthy(valueOf(p, n.bind));
      const tone = on ? n.on : n.off;
      const word = on ? n.on_text : n.off_text;
      // Without a word for one of its two sides it says nothing on that side; without any it is a lamp.
      if (word === '' && (n.on_text !== '' || n.off_text !== '')) return;
      if (visible(p, y, h)) p.commands.push({ op: 'dot', x: x + 10, y: y + h / 2, r: 9, color: tone, clip: true });
      textCmd(p, fitText(word, BODY, w - 32, p.measure), BODY, tone, x + 32, y + h / 2, 'left');
      return;
    }
    case 'badge': {
      const words = fitText(shownText(p, n), LABEL, w - 36, p.measure);
      const bw = Math.min(w, 36 + p.measure(words, LABEL));
      const by = y + (h - 44) / 2;
      if (visible(p, by, 44)) p.commands.push({ op: 'rect', x, y: by, w: bw, h: 44, r: 22, fill: 'none', stroke: n.tone, clip: true, hit: -1 });
      textCmd(p, words, LABEL, n.tone, x + bw / 2, by + 22, 'center');
      return;
    }
    case 'progress': {
      const value = valueOf(p, n.bind);
      const max = typeof n.max === 'number' ? n.max : valueOf(p, n.max.bind);
      const frac = typeof value === 'number' && typeof max === 'number' && max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
      const bh = Math.min(20, h);
      if (visible(p, y, h)) p.commands.push({ op: 'progress', x, y: y + (h - bh) / 2, w, h: bh, frac, color: n.tone, clip: true });
      return;
    }
    case 'button': {
      if (!visible(p, y, h)) return;
      const hit = p.hits.length;
      p.hits.push({
        key: `node:${p.widget}/${n.id}`,
        rect: { x, y, w, h },
        kind: 'node',
        target: { widget: p.widget, node: n.id, control: 'button' },
      });
      const fill = n.tone === 'primary' ? 'primary' : n.tone === 'danger' ? 'dangerFill' : 'button';
      p.commands.push({ op: 'rect', x, y, w, h, r: 18, fill, stroke: 'none', clip: true, hit });
      textCmd(p, fitText(n.label, BUTTON, w - 32, p.measure), BUTTON, 'ink', x + w / 2, y + h / 2, 'center');
      return;
    }
    case 'toggle': {
      if (!visible(p, y, h)) return;
      const on = truthy(valueOf(p, n.bind));
      const hit = p.hits.length;
      p.hits.push({
        key: `node:${p.widget}/${n.id}`,
        rect: { x, y, w, h },
        kind: 'node',
        target: { widget: p.widget, node: n.id, control: 'toggle', bind: n.bind, on },
      });
      p.commands.push({ op: 'rect', x, y, w, h, r: 18, fill: 'none', stroke: 'none', clip: true, hit });
      const label = fitText(n.label, BODY, w - 144, p.measure);
      textCmd(p, label, BODY, 'ink', x + 16, y + h / 2, 'left');
      const pillX = label === '' ? x + (w - 96) / 2 : x + w - 16 - 96;
      p.commands.push({ op: 'toggle', x: pillX, y: y + h / 2 - 24, w: 96, h: 48, on, clip: true });
      return;
    }
    case 'slider': {
      if (!visible(p, y, h)) return;
      const raw = valueOf(p, n.bind);
      const value = typeof raw === 'number' ? Math.min(n.max, Math.max(n.min, raw)) : n.min;
      const shown = formatValue(value, n.format);
      const shownW = p.measure(shown, SMALL_BOLD);
      textCmd(p, fitText(n.label, SMALL, w - shownW - 24, p.measure), SMALL, 'muted', x, y + 22, 'left');
      textCmd(p, shown, SMALL_BOLD, 'ink', x + w, y + 22, 'right');
      const rect = { x, y: y + h - MIN_HIT, w, h: MIN_HIT };
      const inset = Math.min(24, w / 4);
      const hit = p.hits.length;
      p.hits.push({
        key: `node:${p.widget}/${n.id}`,
        rect,
        kind: 'node',
        target: {
          widget: p.widget,
          node: n.id,
          control: 'slider',
          bind: n.bind,
          min: n.min,
          max: n.max,
          step: n.step,
          trackX: x + inset,
          trackW: w - 2 * inset,
        },
      });
      p.commands.push({ op: 'rect', ...rect, r: 18, fill: 'none', stroke: 'none', clip: true, hit });
      p.commands.push({
        op: 'slider',
        x: x + inset,
        y: rect.y,
        w: w - 2 * inset,
        h: MIN_HIT,
        frac: (value - n.min) / (n.max - n.min),
        clip: true,
      });
      return;
    }
  }
}

const STATUS_WORDS: Record<AgentStatus, { text: string; color: Color }> = {
  starting: { text: 'starting…', color: 'muted' },
  idle: { text: 'ready', color: 'live' },
  working: { text: 'working…', color: 'accent' },
  'waiting-permission': { text: 'needs your OK', color: 'warn' },
  error: { text: 'error', color: 'danger' },
  stopped: { text: 'stopped', color: 'muted' },
};

/** The question that is up, measured before anything is placed: it decides how tall the panel must be. */
interface ModalPlan {
  heading: string;
  title: string[];
  detail: string[];
  /** Option ids in the order of their buttons; the last cell is the cancel button. */
  cells: Array<{ target: HostTarget; key: string; label: string; primary: boolean; enabled?: boolean }>;
  rows: number;
  height: number;
  /** One button a row, for a list to choose from. */
  wide?: boolean;
}

/** So many conversations fit on the panel in VR; the page's list has them all. */
export const MAX_SESSION_ROWS = 6;
/** What a press on a row of the list does: opens it, puts it away, or brings one that was put away back. */
export type SessionsMode = 'pick' | 'archive' | 'restore';

/** The list of conversations, which the player called up: as tall as it has rows. */
function planSessions(agent: HostedAgent | null, sessions: NonNullable<LayoutInput['sessions']>, measure: Measure): ModalPlan {
  const innerW = PANEL_WIDTH - 2 * 16 - 2 * MODAL_MARGIN - 2 * MODAL_PAD;
  const cells: ModalPlan['cells'] = [];
  const mode = sessions.mode ?? 'pick';
  const away = sessions.archived ?? [];
  if (mode !== 'pick') {
    // The same rows, but a press puts one away or brings it back; the list stays up for the next.
    const restore = mode === 'restore';
    const verb = restore ? 'restore' : 'archive';
    for (const s of (restore ? away : sessions.items).slice(0, MAX_SESSION_ROWS)) {
      cells.push({ target: `${verb}:${s.id}`, key: `host:${verb}:${s.id}`, label: fitText(s.title || 'Untitled conversation', BUTTON, innerW - 24, measure), primary: false });
    }
    cells.push({ target: 'sessions:pick', key: 'host:sessions:pick', label: '‹ Back', primary: true });
    const ask = restore ? 'Which conversation do you want back in your list?' : 'Which conversation do you want to put away? It is kept, and you can bring it back.';
    const title = wrapEnds(ask, MODAL_TITLE, innerW, MODAL_TITLE_LINES, measure);
    const rows = cells.length;
    const height = 2 * MODAL_MARGIN + 2 * MODAL_PAD + LABEL.line + 8 + title.length * MODAL_TITLE.line + 20 + rows * BUTTON_H + (rows - 1) * MODAL_GAP;
    return { heading: `${agent?.name ?? 'Your agent'} · ${restore ? 'archived' : 'archive'}`.toUpperCase(), title, detail: [], cells, rows, height, wide: true };
  }
  for (const s of sessions.items.slice(0, MAX_SESSION_ROWS)) {
    const here = s.id === sessions.current;
    cells.push({
      target: `session:${s.id}`,
      key: `host:session:${s.id}`,
      // What one that is open does stands behind its title, where it is not cut off with it.
      label: `${fitText(`${here ? '● ' : ''}${s.title || 'Untitled conversation'}`, BUTTON, innerW - 24 - (s.mark && !here ? measure(` · ${s.mark}`, BUTTON) : 0), measure)}${s.mark && !here ? ` · ${s.mark}` : ''}`,
      primary: here,
      enabled: !here,
    });
  }
  const fresh = sessions.current === null;
  cells.push({ target: 'session:new', key: 'host:session:new', label: fresh ? '● New conversation' : '+ New conversation', primary: fresh, enabled: !fresh });
  // A bridge from before archiving does not answer: said here, not found out by pressing.
  if (sessions.canArchive === false) cells.push({ target: 'sessions:archive', key: 'host:sessions:archive', label: 'To archive, restart the lobby bridge', primary: false, enabled: false });
  else if (sessions.items.length > 0) cells.push({ target: 'sessions:archive', key: 'host:sessions:archive', label: 'Archive a conversation…', primary: false });
  if (away.length > 0) cells.push({ target: 'sessions:restore', key: 'host:sessions:restore', label: `Archived (${away.length})…`, primary: false });
  cells.push({ target: 'sessions:close', key: 'host:sessions:close', label: 'Close', primary: false });
  const title = wrapEnds('Which conversation do you want to talk to?', MODAL_TITLE, innerW, MODAL_TITLE_LINES, measure);
  const rows = cells.length;
  const height = 2 * MODAL_MARGIN + 2 * MODAL_PAD + LABEL.line + 8 + title.length * MODAL_TITLE.line + 20 + rows * BUTTON_H + (rows - 1) * MODAL_GAP;
  return { heading: `${agent?.name ?? 'Your agent'} · conversations`.toUpperCase(), title, detail: [], cells, rows, height, wide: true };
}

/**
 * `HitRegion.key` of the question's own cancel button. An option whose id happens to be `cancel` has
 * the same target, `permission:cancel`, but not this key.
 */
export const CANCEL_KEY = 'host:cancel-permission';
const MODAL_PAD = 28;
const MODAL_MARGIN = 8;
const MODAL_GAP = 12;
/** Room for all of an ordinary question (8 lines of 200 characters); only wide letters can need more. */
const MODAL_DETAIL_LINES = 32;
const MODAL_TITLE_LINES = 5;

/** The host's own question before the agent's: it was the player who called it up, and it names the one below. */
function planModal(agent: HostedAgent | null, measure: Measure): ModalPlan | null {
  const permission = agent?.status === 'waiting-permission' ? agent.permission : undefined;
  const confirm = agent ? autoApproveAsk(agent) : null;
  const ask = confirm ?? permission;
  if (!ask) return null;
  const innerW = PANEL_WIDTH - 2 * 16 - 2 * MODAL_MARGIN - 2 * MODAL_PAD;
  const title = wrapEnds(ask.title || 'The agent asks for permission', MODAL_TITLE, innerW, MODAL_TITLE_LINES, measure);
  const detail: string[] = [];
  const each = Math.floor(MODAL_DETAIL_LINES / Math.max(1, ask.detail.length));
  for (const line of ask.detail) detail.push(...wrapEnds(line, SMALL, innerW, each, measure));
  const cells: ModalPlan['cells'] = [];
  if (confirm) {
    for (const { key, label } of confirm.buttons) cells.push({ target: `confirm:${key}`, key: `host:confirm:${key}`, label, primary: key === 'on' });
  } else if (permission) {
    for (const o of permission.options) {
      cells.push({
        target: `permission:${o.id}`,
        key: `host:permission:${o.id}`,
        label: fitEnds(o.name, BUTTON, (innerW - MODAL_GAP) / 2 - 24, measure),
        // Only the smaller of the two promises stands out.
        primary: o.kind === 'allow_once',
      });
    }
    cells.push({ target: 'permission:cancel', key: CANCEL_KEY, label: 'Cancel', primary: false });
  }
  const rows = Math.ceil(cells.length / 2);
  const height =
    2 * MODAL_MARGIN +
    2 * MODAL_PAD +
    LABEL.line +
    8 +
    title.length * MODAL_TITLE.line +
    (detail.length > 0 ? 8 + detail.length * SMALL.line : 0) +
    20 +
    rows * BUTTON_H +
    (rows - 1) * MODAL_GAP;
  const heading = confirm ? confirm.heading : permission?.kind ? `Permission needed · ${permission.kind}` : 'Permission needed';
  return { heading: heading.toUpperCase(), title, detail, cells, rows, height };
}

function hostButton(
  p: Pass,
  target: HostTarget,
  label: string,
  fill: Color,
  rect: Rect,
  enabled = true,
  key = `host:${target}`,
): void {
  const hit = enabled ? p.hits.length : -1;
  if (enabled) p.hits.push({ key, rect, kind: 'host', target });
  p.commands.push({ op: 'rect', ...rect, r: 18, fill, stroke: 'none', clip: false, hit });
  textCmd(p, fitText(label, BUTTON, rect.w - 24, p.measure), BUTTON, 'ink', rect.x + rect.w / 2, rect.y + rect.h / 2, 'center', false);
}

interface PickerItem {
  value: string;
  label: string;
  selected: boolean;
}

function selectorPills(providers: ProvidersState | undefined, agent: HostedAgent | null): Array<{ kind: PickerKind; label: string; enabled: boolean }> {
  const pills: Array<{ kind: PickerKind; label: string; enabled: boolean }> = [];
  const list = providers?.providers ?? [];
  if (list.length > 1) {
    const active = list.find((p) => p.id === providers?.active)?.name ?? agent?.name ?? 'select';
    pills.push({ kind: 'provider', label: `ACP: ${active}`, enabled: true });
  }
  const idle = agent?.status === 'idle';
  if (agent?.model && agent.model.options.length > 0) {
    const cur = agent.model.options.find((o) => o.value === agent.model!.current)?.name ?? agent.model.current;
    pills.push({ kind: 'model', label: `Model: ${cur}`, enabled: idle });
  }
  if (agent?.effort && agent.effort.options.length > 0) {
    const cur = agent.effort.options.find((o) => o.value === agent.effort!.current)?.name ?? agent.effort.current;
    pills.push({ kind: 'effort', label: `Effort: ${cur}`, enabled: idle });
  }
  return pills;
}

function pickerItems(kind: PickerKind, providers: ProvidersState | undefined, agent: HostedAgent | null): PickerItem[] {
  if (kind === 'provider') {
    return (providers?.providers ?? []).map((p) => ({
      value: p.id,
      label: p.name,
      selected: p.id === providers?.active,
    }));
  }
  const sel = kind === 'model' ? agent?.model : agent?.effort;
  if (!sel) return [];
  return sel.options.map((o) => ({
    value: o.value,
    label: o.name,
    selected: o.value === sel.current,
  }));
}

interface PickerPlan {
  kind: PickerKind;
  heading: string;
  items: PickerItem[];
  page: number;
  pages: number;
  height: number;
}

function planPicker(picker: { kind: PickerKind; page: number } | null | undefined, providers: ProvidersState | undefined, agent: HostedAgent | null): PickerPlan | null {
  if (!picker) return null;
  const items = pickerItems(picker.kind, providers, agent);
  if (items.length === 0) return null;
  const pages = Math.max(1, Math.ceil(items.length / PICKER_ROWS));
  const page = Math.min(pages - 1, Math.max(0, picker.page));
  const shown = Math.min(PICKER_ROWS, items.length - page * PICKER_ROWS);
  const rows = Math.max(1, shown);
  const height =
    2 * MODAL_MARGIN +
    2 * MODAL_PAD +
    LABEL.line +
    12 +
    rows * BUTTON_H +
    (rows - 1) * MODAL_GAP +
    16 +
    BUTTON_H;
  const heading = picker.kind === 'provider' ? 'SELECT ACP PROVIDER' : picker.kind === 'model' ? 'SELECT MODEL' : 'SELECT EFFORT';
  return { kind: picker.kind, heading, items, page, pages, height };
}

/** The whole panel: frame and content. Deterministic; the same input gives the same lists. */
export function layoutPanel(input: LayoutInput, measure: Measure): PanelLayout {
  const { panel, agent, change } = input;
  const W = PANEL_WIDTH;
  const pills = selectorPills(input.providers, agent);
  const headerH = pills.length > 0 ? HEADER_H + CONFIG_BAR_H : HEADER_H;
  const permissionModal = planModal(agent, measure);
  // A question goes before the list: it waits for an answer.
  const modal = permissionModal ?? (input.sessions?.open ? planSessions(agent, input.sessions, measure) : null);
  const pickerModal = modal ? null : planPicker(input.picker, input.providers, agent);
  const overlay = modal !== null || pickerModal !== null;
  const p: Pass = {
    measure,
    state: input.state,
    commands: [],
    hits: [],
    top: 0,
    bottom: 0,
    widget: '',
    wraps: new Map(),
    sizes: new Map(),
  };

  // The footer: what went wrong with the agent first, then with its files.
  const footer: Array<{ text: string; color: Color }> = [];
  const footerW = W - 2 * PAD;
  // Also of an agent that is ready again: a turn that failed leaves it idle, with the reason.
  if (agent?.error) {
    for (const line of wrapText(agent.error.message || agent.error.code || 'The agent failed', SMALL, footerW, 2, measure)) {
      footer.push({ text: line, color: 'danger' });
    }
  }
  if (input.errors.length > 0) {
    const more = input.errors.length > 1 ? ` (+${input.errors.length - 1} more)` : '';
    for (const line of wrapText(input.errors[0] + more, SMALL, footerW, 2, measure)) footer.push({ text: line, color: 'warn' });
  }
  const footerH = footer.length > 0 ? 24 + footer.length * SMALL.line : 0;
  const changeH = change ? CHANGE_H : 0;

  // The widgets: sizes first, since they decide how tall the panel is.
  interface Card {
    id: string;
    title?: string;
    root: PanelNode;
    x: number;
    w: number;
  }
  const rows: Array<{ cards: Card[]; h: number }> = [];
  const contentX = 8;
  const contentW = W - 16;
  let contentHeight = PLACEHOLDER_H;
  if (panel) {
    const { gap, padding } = panel.layout;
    const innerW = contentW - 2 * padding;
    contentHeight = 2 * padding;
    for (const ids of panel.layout.rows) {
      const cards: Card[] = [];
      const cardW = (innerW - gap * (ids.length - 1)) / ids.length;
      let h = 0;
      for (let i = 0; i < ids.length; i++) {
        const widget = panel.widgets.find((w) => w.id === ids[i]);
        if (!widget) continue;
        const size = measureNode(p, widget.root, cardW - 2 * CARD_PAD, 'column');
        h = Math.max(h, 2 * CARD_PAD + (widget.title ? CARD_TITLE_H : 0) + size.h);
        cards.push({ id: widget.id, ...(widget.title !== undefined ? { title: widget.title } : {}), root: widget.root, x: contentX + padding + i * (cardW + gap), w: cardW });
      }
      if (cards.length === 0) continue;
      contentHeight += h + (rows.length > 0 ? gap : 0);
      rows.push({ cards, h });
    }
    contentHeight = Math.ceil(contentHeight);
  }

  let viewportH = Math.max(MIN_VIEWPORT_H, Math.min(contentHeight, MAX_VIEWPORT_H));
  if (modal) viewportH = Math.max(viewportH, modal.height - changeH - footerH);
  else if (pickerModal) viewportH = Math.max(viewportH, pickerModal.height - changeH - footerH);
  const maxScrollY = Math.max(0, contentHeight - viewportH);
  const scrollY = Math.min(maxScrollY, Math.max(0, Number.isFinite(input.scrollY) ? input.scrollY : 0));
  const content: Rect = { x: contentX, y: headerH, w: contentW, h: viewportH };
  const height = headerH + viewportH + changeH + footerH + BOTTOM_H;
  p.top = content.y;
  p.bottom = content.y + content.h;

  p.commands.push({ op: 'rect', x: 2, y: 2, w: W - 4, h: height - 4, r: 36, fill: 'panel', stroke: 'accent', clip: false, hit: -1 });

  // The agent's content, inside its viewport.
  if (panel) {
    let y = content.y + panel.layout.padding - scrollY;
    for (const row of rows) {
      if (visible(p, y, row.h)) {
        for (const card of row.cards) {
          p.widget = card.id;
          p.commands.push({ op: 'rect', x: card.x, y, w: card.w, h: row.h, r: 24, fill: 'card', stroke: 'none', clip: true, hit: -1 });
          const innerW = card.w - 2 * CARD_PAD;
          let top = y + CARD_PAD;
          if (card.title) {
            textCmd(p, fitText(card.title, SMALL_BOLD, innerW, measure), SMALL_BOLD, 'muted', card.x + CARD_PAD, top + 16, 'left');
            top += CARD_TITLE_H;
          }
          placeNode(p, card.root, card.x + CARD_PAD, top, innerW, y + row.h - CARD_PAD - top);
        }
      }
      y += row.h + panel.layout.gap;
    }
    if (maxScrollY > 0) {
      const barH = Math.max(48, (viewportH * viewportH) / contentHeight);
      const barY = content.y + ((viewportH - barH) * scrollY) / maxScrollY;
      p.commands.push({ op: 'rect', x: W - 16, y: barY, w: 6, h: barH, r: 3, fill: 'line', stroke: 'none', clip: false, hit: -1 });
    }
  } else {
    const mid = content.y + viewportH / 2;
    textCmd(p, 'Ask your agent to build a panel', NAME, 'ink', W / 2, mid - 24, 'center', false);
    textCmd(p, 'Timers, counters, buttons: say what you want here.', SMALL, 'muted', W / 2, mid + 26, 'center', false);
  }

  // The header: who the agent is, what it is doing, and how to stop it.
  const word = agent ? STATUS_WORDS[agent.status] : { text: 'not connected', color: 'muted' as Color };
  const showStop = !modal && agent?.status === 'working';
  const showClose = !modal && !input.noClose;
  let right = W - PAD;
  if (showClose) {
    right -= MIN_HIT;
    const rect = { x: right, y: 18, w: MIN_HIT, h: MIN_HIT };
    const hit = p.hits.length;
    p.hits.push({ key: 'host:close', rect, kind: 'host', target: 'close' });
    p.commands.push({ op: 'rect', ...rect, r: 18, fill: 'button', stroke: 'none', clip: false, hit });
    textCmd(p, '✕', BUTTON, 'ink', rect.x + rect.w / 2, rect.y + rect.h / 2, 'center', false);
    right -= 12;
  }
  const showRestart = !modal && agent !== null && canRestart(agent);
  if (showStop || showRestart) {
    right -= 150;
    const rect = { x: right, y: 18, w: 150, h: MIN_HIT };
    if (showStop) hostButton(p, 'stop', 'Stop', 'dangerFill', rect);
    else hostButton(p, 'restart', 'Restart', input.restarting ? 'card' : 'primary', rect, !input.restarting);
    right -= 12;
  }
  // The player's switch, and while it is on the sign that it is. Not under the host's own question, which is about it.
  if (agent && canAutoApprove(agent) && !agent.confirm) {
    const on = agent.auto_approve === true;
    // Always in the same place, whether Stop and close are there or not: a press meant for one of them must not land on it.
    right = W - PAD - (input.noClose ? 0 : MIN_HIT + 12) - 150 - 12 - AUTO_W;
    const rect = { x: right, y: 18, w: AUTO_W, h: MIN_HIT };
    const hit = p.hits.length;
    p.hits.push({ key: 'host:auto-approve', rect, kind: 'host', target: 'auto-approve' });
    p.commands.push({ op: 'rect', ...rect, r: 18, fill: on ? 'modal' : 'card', stroke: on ? 'warn' : 'none', clip: false, hit });
    textCmd(p, on ? 'auto-approve ON' : 'auto-approve off', SMALL_BOLD, on ? 'warn' : 'muted', rect.x + rect.w / 2, rect.y + rect.h / 2, 'center', false);
    right -= 12;
  }
  p.commands.push({ op: 'dot', x: PAD + 10, y: 50, r: 10, color: word.color, clip: false });
  const nameX = PAD + 34;
  const wordW = measure(word.text, SMALL);
  // Beside the title: a new conversation without going through the list.
  const plus = '+';
  const plusW = input.sessions !== undefined && agent !== null ? MIN_HIT + 12 : 0;
  const nameW = Math.max(80, right - nameX - wordW - 32 - plusW);
  // With conversations to choose from, the name says which one is open and is the button that lists them.
  const chooser = agent !== null && input.sessions !== undefined && !agent.confirm && agent.status !== 'waiting-permission';
  const open = chooser ? (input.sessions?.items.find((s) => s.id === input.sessions?.current)?.title || (input.sessions?.current === null ? 'New conversation' : 'Untitled conversation')) : '';
  // In smaller letters than a name, so that enough of a title fits beside the switch; whose agent it is stands over the list.
  const nameFont = chooser ? SMALL_BOLD : NAME;
  const name = fitText(chooser ? `${open} ▾` : (agent?.name ?? 'Your agent'), nameFont, chooser ? nameW - 16 : nameW, measure);
  if (chooser) {
    const rect = { x: nameX - 12, y: 18, w: measure(name, nameFont) + 24, h: MIN_HIT };
    const hit = p.hits.length;
    p.hits.push({ key: 'host:sessions', rect, kind: 'host', target: input.sessions?.open ? 'sessions:close' : 'sessions' });
    p.commands.push({ op: 'rect', ...rect, r: 18, fill: 'card', stroke: 'none', clip: false, hit });
  }
  textCmd(p, name, nameFont, 'ink', nameX, 50, 'left', false);
  let wordX = nameX + measure(name, nameFont) + 24;
  if (chooser) {
    const fresh = input.sessions?.current === null;
    const rect = { x: wordX, y: 18, w: plusW - 12, h: MIN_HIT };
    if (!fresh) {
      const hit = p.hits.length;
      p.hits.push({ key: 'host:session:plus', rect, kind: 'host', target: 'session:new' });
      p.commands.push({ op: 'rect', ...rect, r: 18, fill: 'card', stroke: 'none', clip: false, hit });
    }
    textCmd(p, plus, NAME, fresh ? 'muted' : 'ink', rect.x + rect.w / 2, 50, 'center', false);
    wordX += plusW + 8;
  }
  textCmd(p, word.text, SMALL, word.color, wordX, 52, 'left', false);
  const marker = 'only you see this';
  const markerW = measure(marker, SMALL);
  textCmd(p, marker, SMALL, 'muted', W - PAD, 108, 'right', false);
  const lineW = W - 2 * PAD - markerW - 24;
  const status = input.status && input.status.text !== '' ? input.status : null;
  let statusWhole = false;
  if (status) {
    const line = (status.tail ? fitTail : fitText)(status.text, SMALL, lineW, measure);
    statusWhole = line === status.text;
    textCmd(p, line, SMALL, 'ink', PAD, 108, 'left', false, status.dim);
  } else if (panel) {
    textCmd(p, fitText(panel.title, SMALL, lineW, measure), SMALL, 'muted', PAD, 108, 'left', false);
  }
  p.commands.push({ op: 'rect', x: PAD, y: HEADER_H - 3, w: W - 2 * PAD, h: 2, r: 0, fill: 'line', stroke: 'none', clip: false, hit: -1 });
  if (pills.length > 0) {
    const gap = 12;
    const pillW = (W - 2 * PAD - gap * (pills.length - 1)) / pills.length;
    const py = HEADER_H + (CONFIG_BAR_H - MIN_HIT) / 2;
    for (let i = 0; i < pills.length; i++) {
      const pill = pills[i];
      const active = pickerModal?.kind === pill.kind;
      const rect = { x: PAD + i * (pillW + gap), y: py, w: pillW, h: MIN_HIT };
      hostButton(
        p,
        `pick:${pill.kind}`,
        pill.label,
        active ? 'primary' : pill.enabled ? 'button' : 'card',
        rect,
        !modal && pill.enabled,
      );
    }
    p.commands.push({ op: 'rect', x: PAD, y: headerH - 3, w: W - 2 * PAD, h: 2, r: 0, fill: 'line', stroke: 'none', clip: false, hit: -1 });
  }

  // Keep or undo what the agent changed in its last turn.
  let y = content.y + viewportH;
  if (change) {
    p.commands.push({ op: 'rect', x: PAD, y, w: W - 2 * PAD, h: 2, r: 0, fill: 'line', stroke: 'none', clip: false, hit: -1 });
    const by = y + (CHANGE_H - HOST_BUTTON_H) / 2 + 1;
    const keepX = W - PAD - 150;
    const undoX = keepX - 12 - 150;
    textCmd(p, fitText(change.label, BODY, undoX - PAD - 24, measure), BODY, 'ink', PAD, y + CHANGE_H / 2 + 1, 'left', false);
    // Under the permission/picker question they show, but are not to be pressed until it is answered.
    hostButton(p, 'undo', 'Undo', 'button', { x: undoX, y: by, w: 150, h: HOST_BUTTON_H }, !overlay);
    hostButton(p, 'keep', 'Keep', 'primary', { x: keepX, y: by, w: 150, h: HOST_BUTTON_H }, !overlay);
    y += CHANGE_H;
  }
  if (footer.length > 0) {
    p.commands.push({ op: 'rect', x: PAD, y, w: W - 2 * PAD, h: 2, r: 0, fill: 'line', stroke: 'none', clip: false, hit: -1 });
    for (let i = 0; i < footer.length; i++) {
      textCmd(p, footer[i].text, SMALL, footer[i].color, PAD, y + 14 + (i + 0.5) * SMALL.line, 'left', false);
    }
  }

  // The question lies over everything below the header.
  if (modal) {
    const area: Rect = { x: 16, y: headerH, w: W - 32, h: height - headerH - BOTTOM_H };
    p.commands.push({ op: 'rect', ...area, r: 0, fill: 'scrim', stroke: 'none', clip: false, hit: -1 });
    const box: Rect = { x: area.x + MODAL_MARGIN, y: area.y + MODAL_MARGIN, w: area.w - 2 * MODAL_MARGIN, h: modal.height - 2 * MODAL_MARGIN };
    p.commands.push({ op: 'rect', ...box, r: 24, fill: 'modal', stroke: 'warn', clip: false, hit: -1 });
    const x = box.x + MODAL_PAD;
    const innerW = box.w - 2 * MODAL_PAD;
    let my = box.y + MODAL_PAD;
    textCmd(p, fitText(modal.heading, LABEL, innerW, measure), LABEL, 'warn', x, my + LABEL.line / 2, 'left', false);
    my += LABEL.line + 8;
    for (const line of modal.title) {
      textCmd(p, line, MODAL_TITLE, 'ink', x, my + MODAL_TITLE.line / 2, 'left', false);
      my += MODAL_TITLE.line;
    }
    if (modal.detail.length > 0) my += 8;
    for (const line of modal.detail) {
      textCmd(p, line, SMALL, 'muted', x, my + SMALL.line / 2, 'left', false);
      my += SMALL.line;
    }
    my += 20;
    const cols = modal.wide ? 1 : 2;
    const cellW = (innerW - (cols - 1) * MODAL_GAP) / cols;
    for (let i = 0; i < modal.cells.length; i++) {
      const cell = modal.cells[i];
      // An odd one out, which is the cancel button, takes the whole row.
      const alone = i === modal.cells.length - 1 && i % cols === 0;
      // One that cannot be pressed now is the one that is open, or all of them while the agent works.
      hostButton(p, cell.target, cell.label, cell.primary ? 'primary' : cell.enabled === false ? 'card' : 'button', {
        x: x + (i % cols) * (cellW + MODAL_GAP),
        y: my + Math.floor(i / cols) * (BUTTON_H + MODAL_GAP),
        w: alone ? innerW : cellW,
        h: BUTTON_H,
      }, cell.enabled !== false, cell.key);
    }
  } else if (pickerModal) {
    const area: Rect = { x: 16, y: headerH, w: W - 32, h: height - headerH - BOTTOM_H };
    p.commands.push({ op: 'rect', ...area, r: 0, fill: 'scrim', stroke: 'none', clip: false, hit: -1 });
    const box: Rect = { x: area.x + MODAL_MARGIN, y: area.y + MODAL_MARGIN, w: area.w - 2 * MODAL_MARGIN, h: pickerModal.height - 2 * MODAL_MARGIN };
    p.commands.push({ op: 'rect', ...box, r: 24, fill: 'modal', stroke: 'accent', clip: false, hit: -1 });
    const x = box.x + MODAL_PAD;
    const innerW = box.w - 2 * MODAL_PAD;
    let my = box.y + MODAL_PAD;
    textCmd(p, pickerModal.heading, LABEL, 'accent', x, my + LABEL.line / 2, 'left', false);
    if (pickerModal.pages > 1) {
      textCmd(p, `${pickerModal.page + 1} / ${pickerModal.pages}`, LABEL, 'muted', x + innerW, my + LABEL.line / 2, 'right', false);
    }
    my += LABEL.line + 12;
    const slice = pickerModal.items.slice(pickerModal.page * PICKER_ROWS, (pickerModal.page + 1) * PICKER_ROWS);
    for (const item of slice) {
      hostButton(
        p,
        `select:${pickerModal.kind}:${item.value}`,
        item.selected ? `✓ ${item.label}` : item.label,
        item.selected ? 'primary' : 'button',
        { x, y: my, w: innerW, h: BUTTON_H },
        true,
        `host:select:${pickerModal.kind}:${item.value}`,
      );
      my += BUTTON_H + MODAL_GAP;
    }
    my += 4;
    const btnW = pickerModal.pages > 1 ? (innerW - 2 * MODAL_GAP) / 3 : innerW;
    if (pickerModal.pages > 1) {
      hostButton(p, 'picker:prev', '◀ Prev', 'button', { x, y: my, w: btnW, h: BUTTON_H }, pickerModal.page > 0);
      hostButton(p, 'picker:close', 'Close', 'card', { x: x + btnW + MODAL_GAP, y: my, w: btnW, h: BUTTON_H }, true);
      hostButton(p, 'picker:next', 'Next ▶', 'button', { x: x + 2 * (btnW + MODAL_GAP), y: my, w: btnW, h: BUTTON_H }, pickerModal.page < pickerModal.pages - 1);
    } else {
      hostButton(p, 'picker:close', 'Close', 'card', { x, y: my, w: btnW, h: BUTTON_H }, true);
    }
  }

  return { width: W, height, content, contentHeight, scrollY, maxScrollY, modal: overlay, statusWhole, commands: p.commands, hits: p.hits };
}

function inside(r: Rect, x: number, y: number): boolean {
  return x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
}

/**
 * Index into `layout.hits` of what is at `x`,`y`, or -1. A question comes first and shuts everything
 * else out but the auto-approve switch; then the host's own buttons; then the agent's controls, and those only
 * inside the content viewport.
 */
export function hitTest(layout: PanelLayout, x: number, y: number): number {
  const { hits } = layout;
  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i];
    if (hit.kind !== 'host' || !inside(hit.rect, x, y)) continue;
    if (!layout.modal || /^(permission:|confirm:|session:|sessions$|sessions:|archive:|restore:|auto-approve$|picker:|select:|pick:)/.test(hit.target)) return i;
  }
  if (layout.modal || !inside(layout.content, x, y)) return -1;
  for (let i = 0; i < hits.length; i++) {
    if (hits[i].kind === 'node' && inside(hits[i].rect, x, y)) return i;
  }
  return -1;
}

/** The value a slider takes when the pointer is at `x`: on the track, clamped, on a step. */
export function sliderValue(target: { min: number; max: number; step: number; trackX: number; trackW: number }, x: number): number {
  const { min, max, step } = target;
  const frac = target.trackW > 0 ? Math.min(1, Math.max(0, (x - target.trackX) / target.trackW)) : 0;
  const stepped = min + Math.round((frac * (max - min)) / step) * step;
  // Twelve digits: enough for any step, and 0.1 + 0.2 comes out as 0.3.
  return Math.min(max, Math.max(min, Number(stepped.toPrecision(12))));
}
