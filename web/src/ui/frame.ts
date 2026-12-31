import type { BarButton } from './elements.ts';
import { CONTROL_FILL, paintChip, paintClose, paintLabel, paintPanel, roundRect, type Ctx2D, type Rect } from './paint.ts';
import { fitText, type Measure } from './text.ts';
import { PALETTE, SPACE, toneColor, TYPE, type Tone } from './theme.ts';

/**
 * The frame of a window: where its bar, title, buttons, row of chips, content, footer and grip are on
 * its canvas, what is at a place on it, and what the bar looks like. Pure: window.ts puts it together
 * with the pointer and the content.
 */

export const HEADER_PX = 116;
export const CHIPS_PX = 80;
export const GRIP_PX = 76;
const CLOSE_PX = 84;
const BUTTON_GAP = 12;
/** The mark of a window the friend sees. */
const SHARED_PX = { w: 170, h: 56 } as const;
/** A word this much wider than its button is squeezed into it whole, as in a narrow row; a longer one is cut. */
const SQUEEZE = 1.6;

export interface FrameSpec {
  width: number;
  /** How tall the content is that shows, and the footer under it. */
  viewH: number;
  footerH: number;
  /** How tall what stays over the content is. */
  headerH?: number;
  closable: boolean;
  /** The close button is not there, but its room stays. */
  closeGone?: boolean;
  /** The friend sees it: the bar says so. */
  shared?: boolean;
  resizable: boolean;
  /** Chips that do not fit side by side go on in a further row, where without it they are made narrower. */
  wrapChips?: boolean;
  bar: readonly BarButton[];
  chips: readonly BarButton[];
  measure: Measure;
}

export interface FrameButton {
  button: BarButton;
  /** Where it answers, and where its face is. */
  hit: Rect;
  face: Rect;
}

export interface Frame {
  width: number;
  height: number;
  close: { hit: Rect; face: Rect } | null;
  /** Where the bar says that the friend sees it; nothing to press. */
  shared: Rect | null;
  bar: FrameButton[];
  chips: FrameButton[];
  /** The title and what goes with it end here. */
  titleRight: number;
  header: Rect;
  body: Rect;
  footer: Rect;
  grip: Rect | null;
}

export type FramePart = 'close' | 'bar' | 'resize' | 'body' | `bar:${string}` | `chip:${string}`;

export function frameOf(spec: FrameSpec): Frame {
  const { width, measure } = spec;
  const close = spec.closable
    ? {
        hit: { x: width - CLOSE_PX - 24, y: 0, w: CLOSE_PX + 24, h: HEADER_PX },
        face: { x: width - CLOSE_PX - 16, y: (HEADER_PX - CLOSE_PX) / 2, w: CLOSE_PX, h: CLOSE_PX },
      }
    : null;
  let shared: Frame['shared'] = null;
  if (spec.shared) {
    const x = (close ? close.face.x - SPACE.gap : width - 16) - SHARED_PX.w;
    shared = { x, y: (HEADER_PX - SHARED_PX.h) / 2, ...SHARED_PX };
  }
  const widthOf = (b: BarButton): number => measure(b.label, TYPE.label) + 48;

  let right = shared ? shared.x - BUTTON_GAP : close ? close.face.x - BUTTON_GAP : width - 16;
  const bar: FrameButton[] = [];
  for (const button of [...spec.bar].reverse()) {
    const w = widthOf(button);
    const face = { x: right - w, y: (HEADER_PX - CLOSE_PX) / 2, w, h: CLOSE_PX };
    bar.unshift({ button, face, hit: { x: face.x - BUTTON_GAP / 2, y: 0, w: w + BUTTON_GAP, h: HEADER_PX } });
    right = face.x - BUTTON_GAP;
  }
  const titleRight = bar.length > 0 ? bar[0]!.face.x - SPACE.gap : shared ? shared.x - SPACE.gap : close ? width - CLOSE_PX - SPACE.pad - 24 : width - SPACE.pad;

  const chips: FrameButton[] = [];
  const rows: BarButton[][] = [];
  let taken = 0;
  for (const button of spec.chips) {
    const w = widthOf(button);
    const full = spec.wrapChips === true && taken + BUTTON_GAP + w > width - 2 * SPACE.pad;
    if (rows.length === 0 || button.newRow || full) {
      rows.push([]);
      taken = w;
    } else taken += BUTTON_GAP + w;
    rows.at(-1)!.push(button);
  }
  rows.forEach((row, n) => {
    const widths = row.map(widthOf);
    const room = width - 2 * SPACE.pad - BUTTON_GAP * Math.max(0, widths.length - 1);
    // A narrow window has them narrower.
    const scale = Math.min(1, room / widths.reduce((sum, w) => sum + w, 0));
    const y = HEADER_PX + n * CHIPS_PX;
    let left: number = SPACE.pad;
    let end = width - SPACE.pad;
    row.forEach((button, i) => {
      const w = widths[i]! * scale;
      const x = button.right ? end - w : left;
      if (button.right) end -= w + BUTTON_GAP;
      else left += w + BUTTON_GAP;
      chips.push({ button, face: { x, y: y + 4, w, h: CHIPS_PX - 16 }, hit: { x: x - BUTTON_GAP / 2, y, w: w + BUTTON_GAP, h: CHIPS_PX } });
    });
  });

  const headerH = spec.headerH ?? 0;
  const header = { x: SPACE.pad, y: HEADER_PX + rows.length * CHIPS_PX, w: width - 2 * SPACE.pad, h: headerH };
  const body = { x: SPACE.pad, y: header.y + (headerH > 0 ? headerH + SPACE.gap : 0), w: header.w, h: spec.viewH };
  const footer = { x: SPACE.pad, y: body.y + body.h + (spec.footerH > 0 ? SPACE.gap : 0), w: body.w, h: spec.footerH };
  const height = footer.y + footer.h + SPACE.pad;
  const grip = spec.resizable ? { x: width - GRIP_PX, y: height - GRIP_PX, w: GRIP_PX, h: GRIP_PX } : null;
  return { width, height, close: spec.closeGone ? null : close, shared, bar, chips, titleRight, header, body, footer, grip };
}

export const inside = (r: Rect, x: number, y: number): boolean => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

export function framePartAt(frame: Frame, x: number, y: number): FramePart {
  if (y < HEADER_PX) {
    if (frame.close && x >= frame.close.hit.x) return 'close';
    const button = frame.bar.find((b) => !b.button.gone && inside(b.hit, x, y));
    return button ? `bar:${button.button.id}` : 'bar';
  }
  if (frame.grip && x >= frame.grip.x && y >= frame.grip.y) return 'resize';
  const chip = frame.chips.find((c) => !c.button.gone && inside(c.hit, x, y));
  return chip ? `chip:${chip.button.id}` : 'body';
}

export interface FrameLook {
  title: string;
  subtitle: string;
  tag: { text: string; tone?: Tone | 'other' | undefined } | null;
  /** What is pointed at and held. */
  over: unknown;
  pressed: unknown;
  edge: 'selected' | 'other' | 'approval' | null;
  carried: boolean;
  /** Solid, for what stands on the floor. */
  solid: boolean;
  measure: Measure;
}

/** The background, the bar and the row of chips. The content goes on top. */
export function paintFrame(ctx: Ctx2D, frame: Frame, look: FrameLook): void {
  const { width, height } = frame;
  const { measure } = look;
  paintPanel(ctx, width, height, {
    fill: look.solid ? PALETTE.board : PALETTE.panel,
    edge: look.edge === 'approval' ? PALETTE.warn : look.carried || look.edge === 'selected' ? PALETTE.accent : look.edge === 'other' ? PALETTE.other : PALETTE.line,
    edgeWidth: look.edge === 'approval' ? 14 : look.edge === 'selected' ? 6 : 3,
  });

  let right = frame.titleRight;
  if (look.tag && look.tag.text !== '') {
    const room = Math.max(0, (right - SPACE.pad) / 2);
    const text = fitText(look.tag.text, TYPE.small, room, measure);
    const color = look.tag.tone === 'other' ? PALETTE.other : toneColor(look.tag.tone ?? 'muted');
    paintLabel(ctx, text, TYPE.small, color, { x: right - room, y: 0, w: room, h: HEADER_PX }, 'right');
    right -= measure(text, TYPE.small) + SPACE.gap;
  }
  const titleW = right - SPACE.pad;
  const title = { x: SPACE.pad, y: 0, w: titleW, h: HEADER_PX };
  if (look.subtitle === '') paintLabel(ctx, look.title, TYPE.title, PALETTE.ink, title, 'left', measure);
  else {
    paintLabel(ctx, look.title, TYPE.title, PALETTE.ink, { ...title, y: 10, h: TYPE.title.line }, 'left', measure);
    paintLabel(ctx, look.subtitle, TYPE.small, PALETTE.muted, { ...title, y: 10 + TYPE.title.line, h: TYPE.small.line }, 'left', measure);
  }

  if (frame.shared) {
    const { x, y, w, h } = frame.shared;
    roundRect(ctx, x, y, w, h, h / 2);
    ctx.fillStyle = PALETTE.on;
    ctx.fill();
    ctx.strokeStyle = PALETTE.good;
    ctx.lineWidth = 3;
    ctx.stroke();
    paintLabel(ctx, '● Shared', TYPE.small, PALETTE.ink, frame.shared, 'center');
  }
  for (const [part, buttons] of [['bar', frame.bar], ['chip', frame.chips]] as const) {
    for (const { button, face } of buttons) {
      if (button.gone) continue;
      const id = `${part}:${button.id}`;
      paintChip(ctx, face, button.label, {
        fill: button.style && button.style !== 'normal' ? CONTROL_FILL[button.style] : undefined,
        stroke: button.edged && button.tone ? toneColor(button.tone) : undefined,
        on: button.on,
        hover: look.over === id,
        pressed: look.pressed === id,
        disabled: !button.press,
        color: button.tone ? toneColor(button.tone) : undefined,
        measure: measure(button.label, TYPE.label) > (face.w - 16) * SQUEEZE ? measure : undefined,
      });
    }
  }
  if (frame.close) paintClose(ctx, frame.close.face, { hover: look.over === 'close' });
}
