/**
 * The parts the wrist menu is built from. A page of the menu is a list of them: plain data with a
 * rectangle on the menu's canvas. What is drawn, what can be pressed and when to redraw all come from
 * that one list, so the three cannot disagree.
 */
import type { DiagTab, DiagView, Level } from '../../diag/diagnostics.ts';
import { PALETTE } from '../../ui/theme.ts';
import type { MenuTarget } from './types.ts';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type IconName = 'play' | 'screens' | 'room' | 'agent' | 'settings';

/** `plain`: a thing to do; `main`: the thing this page is for; `on`: it is happening; `off`: it is cut off. */
export type Tone = 'plain' | 'main' | 'on' | 'off';

export type Widget = { rect: Rect; target?: MenuTarget } & (
  | { kind: 'button'; label: string; status?: string; tone?: Tone; dim?: boolean; dot?: boolean; arrow?: boolean; center?: boolean }
  | { kind: 'toggle'; label: string; status?: string; on: boolean }
  | { kind: 'choice'; label: string; selected: boolean }
  | { kind: 'tile'; label: string; selected: boolean; picture: string; swatch: readonly string[] }
  | { kind: 'tab'; label: string; icon: IconName; active: boolean; badge: boolean }
  | { kind: 'chip'; label: string; level: Level }
  /** The strip that a page, or the whole menu, is pulled off the wrist by. */
  | { kind: 'grip'; label: string; hint?: string }
  | { kind: 'text'; text: string; style: 'heading' | 'note' | 'label' }
  /** What the status page shows under its tabs; drawn by diagDraw.ts. */
  | { kind: 'diag'; tab: DiagTab; view: DiagView; ready: boolean }
);

export type ButtonWidget = Extract<Widget, { kind: 'button' }>;

export interface Painters {
  thumbnail: (id: string) => HTMLCanvasElement | undefined;
  diag: ((ctx: CanvasRenderingContext2D, area: Rect, view: DiagView, tab: DiagTab) => void) | null;
}

const FONT = '"Segoe UI", system-ui, sans-serif';
export const LEVEL_DOT: Record<Level, string> = { ok: PALETTE.good, warn: PALETTE.warn, bad: PALETTE.bad };
const TONE_FILL: Record<Tone, string> = { plain: PALETTE.card, main: PALETTE.primary, on: '#14532d', off: PALETTE.dangerFill };
const LABEL_PX = 56;

/** How round a widget's corners are; the hover outline follows them. */
export const radiusOf = (w: Widget): number => (w.kind === 'tab' || w.kind === 'choice' ? 16 : w.kind === 'chip' ? 34 : 20);

/** Everything a widget shows, for telling whether the picture has to be painted again. */
export function widgetKey(w: Widget): string {
  const at = `${w.kind},${w.rect.x},${w.rect.y},${w.rect.w},${w.rect.h}`;
  switch (w.kind) {
    case 'button':
      return `${at},${w.label},${w.status ?? ''},${w.tone ?? ''},${w.dim ? 1 : 0}${w.dot ? 1 : 0}${w.arrow ? 1 : 0}`;
    case 'toggle':
      return `${at},${w.label},${w.status ?? ''},${w.on ? 1 : 0}`;
    case 'choice':
      return `${at},${w.label},${w.selected ? 1 : 0}`;
    case 'tile':
      return `${at},${w.label},${w.selected ? 1 : 0},${w.picture}`;
    case 'tab':
      return `${at},${w.active ? 1 : 0}${w.badge ? 1 : 0}`;
    case 'chip':
      return `${at},${w.label},${w.level}`;
    case 'grip':
      return `${at},${w.label},${w.hint ?? ''},${w.target ?? ''}`;
    case 'text':
      return `${at},${w.text}`;
    case 'diag':
      return `${at},${w.tab},${w.view.revision},${w.view.note},${w.ready ? 1 : 0}`;
  }
}

function box(ctx: CanvasRenderingContext2D, r: Rect, radius: number, fill: string): void {
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.w, r.h, radius);
  ctx.fillStyle = fill;
  ctx.fill();
}

function outline(ctx: CanvasRenderingContext2D, r: Rect, radius: number, color: string, width: number): void {
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.w, r.h, radius);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke();
}

function write(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  font: string,
  color: string,
  width: number,
  align: CanvasTextAlign = 'left',
): void {
  ctx.font = `${font} ${FONT}`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.fillText(text, x, y, Math.max(1, width));
}

function switchPill(ctx: CanvasRenderingContext2D, x: number, y: number, on: boolean): void {
  box(ctx, { x, y: y - 24, w: 96, h: 48 }, 24, on ? PALETTE.good : PALETTE.track);
  ctx.beginPath();
  ctx.arc(x + (on ? 72 : 24), y, 19, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
}

/** A label with, under it, what is going on; either alone is centred in the height. */
function twoLines(ctx: CanvasRenderingContext2D, r: Rect, x: number, width: number, label: string, status: string | undefined, color: string, align: CanvasTextAlign = 'left'): void {
  const mid = r.y + r.h / 2;
  write(ctx, label, x, status ? mid - 15 : mid, '600 32px', color, width, align);
  if (status) write(ctx, status, x, mid + 20, '26px', PALETTE.muted, width, align);
}

function button(ctx: CanvasRenderingContext2D, w: ButtonWidget): void {
  const r = w.rect;
  box(ctx, r, radiusOf(w), TONE_FILL[w.tone ?? 'plain']);
  const color = w.dim ? PALETTE.muted : PALETTE.ink;
  const room = r.w - 40 - (w.arrow ? 36 : 0);
  if (w.center) twoLines(ctx, r, r.x + r.w / 2, room, w.label, w.status, color, 'center');
  else twoLines(ctx, r, r.x + 24, room, w.label, w.status, color);
  if (w.arrow) {
    const x = r.x + r.w - 34;
    const y = r.y + r.h / 2;
    ctx.beginPath();
    ctx.moveTo(x - 7, y - 14);
    ctx.lineTo(x + 7, y);
    ctx.lineTo(x - 7, y + 14);
    ctx.strokeStyle = PALETTE.accent;
    ctx.lineWidth = 5;
    ctx.stroke();
  }
  if (w.dot) {
    ctx.beginPath();
    ctx.arc(r.x + r.w - 24, r.y + 24, 11, 0, Math.PI * 2);
    ctx.fillStyle = PALETTE.warn;
    ctx.fill();
  }
}

/** One stroked sign per tab, in a 48 px square around `x`,`y`. */
function icon(ctx: CanvasRenderingContext2D, name: IconName, x: number, y: number, color: string): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = 4;
  ctx.beginPath();
  const line = (points: ReadonlyArray<readonly [number, number]>): void => {
    points.forEach(([px, py], i) => (i === 0 ? ctx.moveTo(x + px, y + py) : ctx.lineTo(x + px, y + py)));
  };
  if (name === 'play') {
    // A controller: its body, a cross and a button.
    ctx.roundRect(x - 26, y - 15, 52, 30, 15);
    line([[-17, 0], [-7, 0]]);
    line([[-12, -5], [-12, 5]]);
    line([[11, 0], [15, 0]]);
  } else if (name === 'screens') {
    ctx.roundRect(x - 24, y - 18, 48, 30, 5);
    line([[-10, 20], [10, 20]]);
    line([[0, 12], [0, 20]]);
  } else if (name === 'room') {
    line([[-24, -1], [0, -21], [24, -1]]);
    line([[-17, -6], [-17, 19], [17, 19], [17, -6]]);
  } else if (name === 'agent') {
    ctx.roundRect(x - 20, y - 10, 40, 30, 9);
    line([[0, -10], [0, -19]]);
    line([[-9, 3], [-9, 7]]);
    line([[9, 3], [9, 7]]);
  } else {
    // Three sliders.
    [-13, 0, 13].forEach((dy, i) => {
      line([[-22, dy], [22, dy]]);
      const knob = [8, -10, 2][i]!;
      line([[knob, dy - 6], [knob, dy + 6]]);
    });
  }
  ctx.stroke();
}

function tile(ctx: CanvasRenderingContext2D, w: Extract<Widget, { kind: 'tile' }>, painters: Painters): void {
  const r = w.rect;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.w, r.h, radiusOf(w));
  ctx.clip();
  box(ctx, r, 0, PALETTE.card);
  const picH = r.h - LABEL_PX;
  const thumb = painters.thumbnail(w.picture);
  if (thumb) {
    // Fill the tile without stretching the picture.
    const sw = Math.min(thumb.width, (thumb.height * r.w) / picH);
    ctx.drawImage(thumb, (thumb.width - sw) / 2, 0, sw, thumb.height, r.x, r.y, r.w, picH);
  } else {
    const g = ctx.createLinearGradient(0, r.y, 0, r.y + picH);
    w.swatch.forEach((c, i) => g.addColorStop(i / Math.max(1, w.swatch.length - 1), c));
    ctx.fillStyle = g;
    ctx.fillRect(r.x, r.y, r.w, picH);
  }
  ctx.restore();
  write(ctx, w.label, r.x + r.w / 2, r.y + r.h - LABEL_PX / 2, '600 24px', PALETTE.ink, r.w - 12, 'center');
  if (w.selected) outline(ctx, r, radiusOf(w), PALETTE.good, 7);
}

function paintOne(ctx: CanvasRenderingContext2D, w: Widget, painters: Painters): void {
  const r = w.rect;
  const mid = r.y + r.h / 2;
  switch (w.kind) {
    case 'button':
      return button(ctx, w);
    case 'toggle':
      box(ctx, r, radiusOf(w), PALETTE.card);
      twoLines(ctx, r, r.x + 24, r.w - 168, w.label, w.status, PALETTE.ink);
      return switchPill(ctx, r.x + r.w - 120, mid, w.on);
    case 'choice':
      box(ctx, r, radiusOf(w), w.selected ? PALETTE.primary : PALETTE.card);
      if (w.selected) outline(ctx, r, radiusOf(w), PALETTE.accent, 3);
      return write(ctx, w.label, r.x + r.w / 2, mid, '600 28px', w.selected ? PALETTE.ink : PALETTE.muted, r.w - 16, 'center');
    case 'tile':
      return tile(ctx, w, painters);
    case 'tab': {
      const color = w.active ? PALETTE.ink : PALETTE.muted;
      box(ctx, r, radiusOf(w), w.active ? PALETTE.primary : PALETTE.card);
      icon(ctx, w.icon, r.x + r.w / 2, r.y + 36, w.active ? PALETTE.accent : PALETTE.muted);
      write(ctx, w.label, r.x + r.w / 2, r.y + r.h - 24, '600 26px', color, r.w - 12, 'center');
      if (w.badge) {
        ctx.beginPath();
        ctx.arc(r.x + r.w - 20, r.y + 20, 10, 0, Math.PI * 2);
        ctx.fillStyle = PALETTE.warn;
        ctx.fill();
      }
      return;
    }
    case 'chip':
      box(ctx, r, radiusOf(w), PALETTE.card);
      ctx.beginPath();
      ctx.arc(r.x + 34, mid, 11, 0, Math.PI * 2);
      ctx.fillStyle = LEVEL_DOT[w.level];
      ctx.fill();
      return write(ctx, w.label, r.x + 60, mid, '600 27px', PALETTE.ink, r.w - 80);
    case 'grip':
      // The dots mark what can be taken hold of; a page already standing in the room cannot.
      write(ctx, w.target ? `⠿  ${w.label}` : w.label, r.x + 8, mid, '600 34px', PALETTE.ink, r.w * 0.6);
      if (w.hint) write(ctx, w.hint, r.x + r.w - 8, mid, '26px', PALETTE.muted, r.w * 0.45, 'right');
      return;
    case 'text':
      if (w.style === 'heading') return write(ctx, w.text.toUpperCase(), r.x + 4, mid, '700 22px', PALETTE.accent, r.w);
      if (w.style === 'label') return write(ctx, w.text, r.x + 4, mid, '26px', PALETTE.muted, r.w);
      return write(ctx, w.text, r.x + r.w / 2, mid, '27px', PALETTE.muted, r.w, 'center');
    case 'diag':
      return painters.diag?.(ctx, r, w.view, w.tab);
  }
}

/** Paints the widgets. `hovered` is lit by this only where the GPU does not do it: in a panel standing in the room. */
export function paintWidgets(ctx: CanvasRenderingContext2D, widgets: readonly Widget[], painters: Painters, hovered: MenuTarget | null): void {
  ctx.textBaseline = 'middle';
  for (const w of widgets) {
    paintOne(ctx, w, painters);
    if (hovered !== null && w.target === hovered) {
      box(ctx, w.rect, radiusOf(w), 'rgba(82, 143, 204, 0.28)');
      outline(ctx, w.rect, radiusOf(w), PALETTE.outline, 6);
    }
  }
}
