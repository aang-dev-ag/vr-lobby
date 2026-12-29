import { canvasMeasure, fontString } from '../ui/fonts.ts';
import { FONT_FAMILY, PALETTE } from '../ui/theme.ts';
import type { Color, DrawCmd, PanelLayout } from './layout.ts';

/**
 * Paints a laid-out agent panel onto a 2D canvas, in the look of the wrist menu and the
 * conversation panel. Every string goes through `fillText`: nothing an agent wrote is ever markup.
 */

export { FONT_FAMILY, canvasMeasure, fontString };

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const COLORS: Record<Color, string> = {
  ink: PALETTE.ink,
  muted: PALETTE.muted,
  live: PALETTE.good,
  warn: PALETTE.warn,
  danger: PALETTE.bad,
  accent: PALETTE.accent,
  panel: PALETTE.panel,
  card: PALETTE.card,
  button: PALETTE.button,
  primary: PALETTE.primary,
  dangerFill: PALETTE.dangerFill,
  line: PALETTE.line,
  scrim: PALETTE.scrim,
  modal: PALETTE.modal,
  none: '',
};
const HOVER_FILL = PALETTE.hover;
const PRESSED_FILL = PALETTE.pressed;
const HOVER_TINT = 'rgba(125, 211, 252, 0.12)';
const PRESSED_TINT = 'rgba(125, 211, 252, 0.24)';
const OUTLINE = PALETTE.outline;
const TRACK = PALETTE.track;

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
