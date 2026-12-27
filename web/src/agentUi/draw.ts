import type { Color, DrawCmd, Measure, PanelLayout, TextStyle } from './layout.ts';

/**
 * Paints a laid-out agent panel onto a 2D canvas, in the look of the wrist menu and the
 * conversation panel. Every string goes through `fillText`: nothing an agent wrote is ever markup.
 */

export const FONT_FAMILY = '-apple-system, "Segoe UI", Roboto, sans-serif';

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const COLORS: Record<Color, string> = {
  ink: '#eaf3fc',
  muted: 'rgba(186, 212, 238, 0.85)',
  live: '#34d399',
  warn: '#fbbf24',
  danger: '#f87171',
  accent: '#7dd3fc',
  panel: 'rgba(10, 18, 30, 0.96)',
  card: '#152438',
  button: '#22384f',
  primary: '#0c5d8a',
  dangerFill: '#8f2424',
  line: 'rgba(186, 212, 238, 0.25)',
  scrim: 'rgba(5, 10, 18, 0.86)',
  modal: '#101d30',
  none: '',
};
const HOVER_FILL = '#2f5273';
const PRESSED_FILL = '#3d6f9a';
const HOVER_TINT = 'rgba(125, 211, 252, 0.12)';
const PRESSED_TINT = 'rgba(125, 211, 252, 0.24)';
const OUTLINE = '#ffffff';
const TRACK = '#475569';

const fonts = new Map<number, string>();

/** The CSS font of a style. */
export function fontString(style: TextStyle): string {
  const key = style.size * 1000 + style.weight;
  let font = fonts.get(key);
  if (!font) {
    font = `${style.weight} ${style.size}px ${FONT_FAMILY}`;
    fonts.set(key, font);
  }
  return font;
}

/** A measurer for `layoutPanel` that asks a canvas, and remembers what it was told. */
export function canvasMeasure(ctx: Ctx2D): Measure {
  const widths = new Map<string, number>();
  return (text, style) => {
    const key = `${style.size}|${style.weight}|${text}`;
    let width = widths.get(key);
    if (width === undefined) {
      if (widths.size > 4000) widths.clear();
      ctx.font = fontString(style);
      width = ctx.measureText(text).width;
      widths.set(key, width);
    }
    return width;
  };
}

const listKeys = new WeakMap<PanelLayout, string>();

/**
 * Everything that decides the pixels, as a string: two calls give the same key exactly when
 * `drawPanel` would paint the same picture. `hover` and `pressed` are indices into `layout.hits`, or -1.
 */
export function dirtyKey(layout: PanelLayout, hover: number, pressed: number): string {
  let list = listKeys.get(layout);
  if (list === undefined) {
    list = JSON.stringify(layout.commands);
    listKeys.set(layout, list);
  }
  // Only a region with a face shows that it is hovered or pressed.
  return `${layout.height}|${faced(layout, hover)}|${faced(layout, pressed)}|${list}`;
}

function faced(layout: PanelLayout, hit: number): number {
  if (hit < 0) return -1;
  for (const cmd of layout.commands) if (cmd.op === 'rect' && cmd.hit === hit) return hit;
  return -1;
}

function roundRect(ctx: Ctx2D, x: number, y: number, w: number, h: number, r: number): void {
  // A negative radius throws, and an outline inside a very thin face would have one.
  const cw = Math.max(0, w);
  const ch = Math.max(0, h);
  const cr = Math.min(r, cw / 2, ch / 2);
  ctx.beginPath();
  if (cr > 0) ctx.roundRect(x, y, cw, ch, cr);
  else ctx.rect(x, y, cw, ch);
}

function drawCmd(ctx: Ctx2D, cmd: DrawCmd, hover: number, pressed: number): void {
  switch (cmd.op) {
    case 'rect': {
      const isPressed = cmd.hit >= 0 && cmd.hit === pressed;
      const isHover = cmd.hit >= 0 && cmd.hit === hover;
      // A control without a face of its own (a toggle, a slider) is only tinted, so that it stays readable.
      const bare = cmd.fill === 'none';
      const fill = isPressed ? (bare ? PRESSED_TINT : PRESSED_FILL) : isHover ? (bare ? HOVER_TINT : HOVER_FILL) : COLORS[cmd.fill];
      roundRect(ctx, cmd.x, cmd.y, cmd.w, cmd.h, cmd.r);
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (isHover || isPressed) {
        ctx.strokeStyle = OUTLINE;
        ctx.lineWidth = 5;
        roundRect(ctx, cmd.x + 2.5, cmd.y + 2.5, cmd.w - 5, cmd.h - 5, Math.max(0, cmd.r - 2.5));
        ctx.stroke();
      } else if (cmd.stroke !== 'none') {
        ctx.strokeStyle = COLORS[cmd.stroke];
        ctx.lineWidth = 3;
        ctx.stroke();
      }
      return;
    }
    case 'text':
      ctx.font = fontString(cmd);
      ctx.textAlign = cmd.align;
      ctx.fillStyle = COLORS[cmd.color];
      if (cmd.dim) ctx.globalAlpha = 0.6;
      ctx.fillText(cmd.text, cmd.x, cmd.y);
      if (cmd.dim) ctx.globalAlpha = 1;
      return;
    case 'progress':
      roundRect(ctx, cmd.x, cmd.y, cmd.w, cmd.h, cmd.h / 2);
      ctx.fillStyle = TRACK;
      ctx.fill();
      if (cmd.frac > 0) {
        roundRect(ctx, cmd.x, cmd.y, Math.max(cmd.h, cmd.w * cmd.frac), cmd.h, cmd.h / 2);
        ctx.fillStyle = COLORS[cmd.color === 'ink' ? 'accent' : cmd.color];
        ctx.fill();
      }
      return;
    case 'toggle': {
      const r = cmd.h / 2;
      roundRect(ctx, cmd.x, cmd.y, cmd.w, cmd.h, r);
      ctx.fillStyle = cmd.on ? COLORS.live : TRACK;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cmd.on ? cmd.x + cmd.w - r : cmd.x + r, cmd.y + r, r - 5, 0, Math.PI * 2);
      ctx.fillStyle = OUTLINE;
      ctx.fill();
      return;
    }
    case 'slider': {
      const cy = cmd.y + cmd.h / 2;
      const kx = cmd.x + cmd.w * cmd.frac;
      roundRect(ctx, cmd.x - 6, cy - 6, cmd.w + 12, 12, 6);
      ctx.fillStyle = TRACK;
      ctx.fill();
      roundRect(ctx, cmd.x - 6, cy - 6, kx - cmd.x + 6, 12, 6);
      ctx.fillStyle = COLORS.accent;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(kx, cy, 20, 0, Math.PI * 2);
      ctx.fillStyle = OUTLINE;
      ctx.fill();
      return;
    }
    case 'dot':
      ctx.beginPath();
      ctx.arc(cmd.x, cmd.y, cmd.r, 0, Math.PI * 2);
      ctx.fillStyle = COLORS[cmd.color];
      ctx.fill();
      return;
  }
}

let warned = false;

/**
 * Paints `layout`. The canvas has to be `layout.width * scale` by `layout.height * scale` pixels.
 * `hover` and `pressed` are indices into `layout.hits`, or -1.
 */
export function drawPanel(ctx: Ctx2D, layout: PanelLayout, hover = -1, pressed = -1, scale = 1): void {
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, layout.width, layout.height);
  ctx.textBaseline = 'middle';
  ctx.globalAlpha = 1;
  let clipped = false;
  for (const cmd of layout.commands) {
    if (cmd.clip !== clipped) {
      if (cmd.clip) {
        // The agent's content never leaves its viewport.
        const c = layout.content;
        ctx.save();
        ctx.beginPath();
        ctx.rect(c.x, c.y, c.w, c.h);
        ctx.clip();
      } else {
        ctx.restore();
      }
      clipped = cmd.clip;
    }
    try {
      drawCmd(ctx, cmd, hover, pressed);
    } catch (err) {
      // One thing that cannot be drawn must not take the rest of the panel, or the frame, with it.
      ctx.globalAlpha = 1;
      if (!warned) console.warn('Agent panel: something on it could not be drawn', cmd.op, err);
      warned = true;
    }
  }
  if (clipped) ctx.restore();
}
