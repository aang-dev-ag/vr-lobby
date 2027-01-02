import { fontString } from './fonts.ts';
import { fitText, type Measure } from './text.ts';
import { PALETTE, SPACE, TYPE, type Font } from './theme.ts';

/**
 * The one set of control painters: what a button, a chip, a tab, a switch, a slider, a scrollbar, a
 * close button, a grip and a panel's background look like on a canvas. Colours and fonts come from
 * theme.ts only. Everything flat in the room paints with these, so that it looks and answers the same.
 */

export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What a control is for, or that what it stands for goes on. */
export type ControlStyle = 'plain' | 'primary' | 'danger' | 'on';

export interface ControlState {
  style?: ControlStyle | undefined;
  hover?: boolean | undefined;
  pressed?: boolean | undefined;
  /** It cannot be pressed now. */
  disabled?: boolean | undefined;
}

export const CONTROL_FILL: Record<ControlStyle, string> = { plain: PALETTE.button, primary: PALETTE.primary, danger: PALETTE.dangerFill, on: PALETTE.on };

export function roundRect(ctx: Ctx2D, x: number, y: number, w: number, h: number, r: number): void {
  const cw = Math.max(0, w);
  const ch = Math.max(0, h);
  const cr = Math.max(0, Math.min(r, cw / 2, ch / 2));
  ctx.beginPath();
  if (cr > 0) ctx.roundRect(x, y, cw, ch, cr);
  else ctx.rect(x, y, cw, ch);
}

/**
 * The face of anything that may answer to the pointer: filled, lit and outlined while pointed at or held.
 * `fill` of `'transparent'`: a control without a face of its own, which is only tinted.
 */
export function paintFace(ctx: Ctx2D, r: Rect, radius: number, fill: string, state: Pick<ControlState, 'hover' | 'pressed'> = {}, stroke = ''): void {
  const lit = state.hover === true || state.pressed === true;
  const bare = fill === 'transparent';
  roundRect(ctx, r.x, r.y, r.w, r.h, radius);
  if (lit) ctx.fillStyle = bare ? (state.pressed ? PALETTE.tintStrong : PALETTE.tint) : state.pressed ? PALETTE.pressed : PALETTE.hover;
  else ctx.fillStyle = bare ? 'rgba(0, 0, 0, 0)' : fill;
  ctx.fill();
  if (lit) {
    ctx.strokeStyle = PALETTE.outline;
    ctx.lineWidth = 4;
    roundRect(ctx, r.x + 2, r.y + 2, r.w - 4, r.h - 4, Math.max(0, radius - 2));
    ctx.stroke();
  } else if (stroke !== '') {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 3;
    ctx.stroke();
  }
}

/** A line of text in the middle of the height of `r`, cut to its width where `measure` is given, else squeezed. */
export function paintLabel(ctx: Ctx2D, text: string, font: Font | { size: number; weight: number }, color: string, r: Rect, align: 'left' | 'center' | 'right' = 'center', measure?: Measure): void {
  ctx.font = fontString(font);
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  const x = align === 'left' ? r.x : align === 'right' ? r.x + r.w : r.x + r.w / 2;
  if (measure) ctx.fillText(fitText(text, font, r.w, measure), x, r.y + r.h / 2);
  else ctx.fillText(text, x, r.y + r.h / 2, Math.max(1, r.w));
}

export interface ButtonLook extends ControlState {
  /** A second, smaller line under the label: what is going on. */
  status?: string | undefined;
  /** What it is set to, small at its right. */
  value?: string | undefined;
  font?: Font | undefined;
  statusFont?: Font | undefined;
  align?: 'left' | 'center' | undefined;
  radius?: number | undefined;
  measure?: Measure | undefined;
  /** Its words are faint, though it still answers: what it is for cannot be done just now. */
  dim?: boolean | undefined;
  /** A sign at the right that pressing it opens something further. */
  arrow?: boolean | undefined;
  /** From its sides to its words. */
  pad?: number | undefined;
}

export function paintButton(ctx: Ctx2D, r: Rect, label: string, look: ButtonLook = {}): void {
  const off = look.disabled === true;
  paintFace(ctx, r, look.radius ?? SPACE.radius, CONTROL_FILL[look.style ?? 'plain'], off ? {} : look);
  const font = look.font ?? TYPE.button;
  const pad = look.pad ?? 16;
  const inner = { x: r.x + pad, y: r.y, w: r.w - 2 * pad - (look.arrow ? ARROW_PX : 0), h: r.h };
  const color = off || look.dim ? PALETTE.muted : PALETTE.ink;
  if (look.arrow) paintArrow(ctx, r.x + r.w - 34, r.y + r.h / 2);
  if (look.value) {
    const half = inner.w / 2;
    paintLabel(ctx, look.value, look.statusFont ?? TYPE.small, PALETTE.muted, { ...inner, x: inner.x + half, w: half }, 'right', look.measure);
    paintLabel(ctx, label, font, color, { ...inner, w: half - 12 }, 'left', look.measure);
    return;
  }
  if (!look.status) {
    paintLabel(ctx, label, font, color, inner, look.align ?? 'center', look.measure);
    return;
  }
  const small = look.statusFont ?? TYPE.small;
  const top = r.y + (r.h - font.line - small.line) / 2;
  paintLabel(ctx, label, font, color, { ...inner, y: top, h: font.line }, look.align ?? 'center', look.measure);
  paintLabel(ctx, look.status, small, PALETTE.muted, { ...inner, y: top + font.line, h: small.line }, look.align ?? 'center', look.measure);
}

/** What a button's words keep clear of for its arrow. */
const ARROW_PX = 36;

/** A sign that something further opens, about `x`,`y`. */
function paintArrow(ctx: Ctx2D, x: number, y: number): void {
  ctx.beginPath();
  ctx.moveTo(x - 7, y - 14);
  ctx.lineTo(x + 7, y);
  ctx.lineTo(x - 7, y + 14);
  ctx.strokeStyle = PALETTE.accent;
  ctx.lineWidth = 5;
  ctx.stroke();
}

export interface ChipLook extends Omit<ControlState, 'style'> {
  /** Switched on: what it stands for shows. */
  on?: boolean | undefined;
  /** The colour of its word while it is off, to draw the eye. */
  color?: string | undefined;
  /** Its face where it is not switched on, and a line of its own round it. */
  fill?: string | undefined;
  stroke?: string | undefined;
  font?: Font | undefined;
  measure?: Measure | undefined;
}

/** A small button that may stay switched on: the buttons of a window's bar. */
export function paintChip(ctx: Ctx2D, r: Rect, label: string, look: ChipLook = {}): void {
  const off = look.disabled === true;
  roundRect(ctx, r.x, r.y, r.w, r.h, SPACE.radius);
  ctx.fillStyle = look.on ? PALETTE.accent : look.pressed && !off ? PALETTE.pressed : (look.fill ?? PALETTE.button);
  ctx.fill();
  ctx.strokeStyle = look.hover && !off ? PALETTE.ink : (look.stroke ?? PALETTE.line);
  ctx.lineWidth = 3;
  ctx.stroke();
  const color = look.on ? PALETTE.panel : off ? PALETTE.muted : (look.color ?? PALETTE.ink);
  paintLabel(ctx, label, look.font ?? TYPE.label, color, { x: r.x + 8, y: r.y, w: r.w - 16, h: r.h }, 'center', look.measure);
}

export interface TabLook extends Pick<ControlState, 'hover' | 'pressed'> {
  active: boolean;
  /** Draws a sign in the upper part, about `cx`,`cy`. */
  icon?: ((ctx: Ctx2D, cx: number, cy: number, color: string) => void) | undefined;
  font?: Font | undefined;
  /** A line round the one that shows. */
  edge?: string | undefined;
}

/** One of several pages or choices; the one that shows is filled. */
export function paintTab(ctx: Ctx2D, r: Rect, label: string, look: TabLook): void {
  paintFace(ctx, r, SPACE.radius, look.active ? PALETTE.primary : PALETTE.card, look, look.active ? (look.edge ?? '') : '');
  const color = look.active ? PALETTE.ink : PALETTE.muted;
  const font = look.font ?? TYPE.small;
  if (!look.icon) {
    paintLabel(ctx, label, font, color, r);
    return;
  }
  look.icon(ctx, r.x + r.w / 2, r.y + r.h * 0.35, look.active ? PALETTE.accent : PALETTE.muted);
  paintLabel(ctx, label, font, color, { x: r.x + 6, y: r.y + r.h - font.line - 4, w: r.w - 12, h: font.line });
}

/** A switch, on or off. */
export function paintToggle(ctx: Ctx2D, r: Rect, on: boolean): void {
  const radius = r.h / 2;
  roundRect(ctx, r.x, r.y, r.w, r.h, radius);
  ctx.fillStyle = on ? PALETTE.good : PALETTE.track;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(on ? r.x + r.w - radius : r.x + radius, r.y + radius, radius - 5, 0, Math.PI * 2);
  ctx.fillStyle = PALETTE.outline;
  ctx.fill();
}

/** The track of a slider about the height `y`, and its knob at `frac` of the way. */
/** `radius`: of its knob. */
export function paintSlider(ctx: Ctx2D, x: number, y: number, w: number, frac: number, radius = 24): void {
  const knob = x + w * frac;
  roundRect(ctx, x - 6, y - 7, w + 12, 14, 7);
  ctx.fillStyle = PALETTE.track;
  ctx.fill();
  roundRect(ctx, x - 6, y - 7, knob - x + 6, 14, 7);
  ctx.fillStyle = PALETTE.accent;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(knob, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = PALETTE.outline;
  ctx.fill();
}

export function paintProgress(ctx: Ctx2D, r: Rect, frac: number, color: string): void {
  roundRect(ctx, r.x, r.y, r.w, r.h, r.h / 2);
  ctx.fillStyle = PALETTE.track;
  ctx.fill();
  if (frac <= 0) return;
  roundRect(ctx, r.x, r.y, Math.max(r.h, r.w * frac), r.h, r.h / 2);
  ctx.fillStyle = color;
  ctx.fill();
}

/** The least length of a scrollbar's thumb. */
const THUMB_MIN_PX = 60;

export const thumbLength = (track: Rect, view: number, content: number): number => Math.min(track.h, Math.max(THUMB_MIN_PX, (track.h * view) / content));

/** `track`: where the thumb runs. `view` of `content` shows, from `offset` down. */
export function paintScrollbar(ctx: Ctx2D, track: Rect, view: number, content: number, offset: number, lit = false): void {
  const max = content - view;
  if (max <= 0 || track.h <= 0) return;
  const thumb = thumbLength(track, view, content);
  roundRect(ctx, track.x, track.y + ((track.h - thumb) * Math.min(max, Math.max(0, offset))) / max, track.w, thumb, track.w / 2);
  ctx.fillStyle = lit ? PALETTE.accent : PALETTE.muted;
  ctx.fill();
}

/** The button that puts a thing away, a square at `r`. */
export function paintClose(ctx: Ctx2D, r: Rect, state: Pick<ControlState, 'hover'> = {}): void {
  roundRect(ctx, r.x, r.y, r.w, r.h, SPACE.radius);
  ctx.fillStyle = state.hover ? PALETTE.dangerFill : PALETTE.button;
  ctx.fill();
  ctx.strokeStyle = PALETTE.ink;
  ctx.lineWidth = 6;
  ctx.lineCap = 'round';
  ctx.beginPath();
  const near = r.w / 3;
  const far = (r.w * 2) / 3;
  for (const [x1, y1, x2, y2] of [[near, near, far, far], [far, near, near, far]] as const) {
    ctx.moveTo(r.x + x1, r.y + y1);
    ctx.lineTo(r.x + x2, r.y + y2);
  }
  ctx.stroke();
}

/** The grip in the lower right corner of what can be pulled larger; `right`,`bottom`: that corner. */
export function paintGrip(ctx: Ctx2D, right: number, bottom: number, lit: boolean, color?: string): void {
  ctx.strokeStyle = color ?? (lit ? PALETTE.accent : PALETTE.muted);
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  ctx.beginPath();
  for (const inset of [22, 40]) {
    ctx.moveTo(right - inset, bottom - 14);
    ctx.lineTo(right - 14, bottom - inset);
  }
  ctx.stroke();
}

export interface PanelLook {
  /** Where its corner is, where the panel is a part of its canvas. */
  x?: number | undefined;
  y?: number | undefined;
  fill?: string | undefined;
  edge?: string | undefined;
  edgeWidth?: number | undefined;
  radius?: number | undefined;
}

/** The background of a panel, `w` by `h` (the whole canvas, unless `look` puts it elsewhere), with round corners and an edge. */
export function paintPanel(ctx: Ctx2D, w: number, h: number, look: PanelLook = {}): void {
  const width = look.edgeWidth ?? 3;
  roundRect(ctx, (look.x ?? 0) + width / 2, (look.y ?? 0) + width / 2, w - width, h - width, look.radius ?? SPACE.panelRadius);
  ctx.fillStyle = look.fill ?? PALETTE.panel;
  ctx.fill();
  ctx.strokeStyle = look.edge ?? PALETTE.line;
  ctx.lineWidth = width;
  ctx.stroke();
}
