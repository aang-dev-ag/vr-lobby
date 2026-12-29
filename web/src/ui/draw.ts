import type { Op } from './layout.ts';
import type { StatusIcon } from './status.ts';
import { fontString } from './fonts.ts';
import { PALETTE } from './theme.ts';

/** Paints a layout onto a 2D canvas. Every string goes through `fillText`: nothing is ever markup. */

export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export function roundRect(ctx: Ctx2D, x: number, y: number, w: number, h: number, r: number): void {
  const cw = Math.max(0, w);
  const ch = Math.max(0, h);
  const cr = Math.max(0, Math.min(r, cw / 2, ch / 2));
  ctx.beginPath();
  if (cr > 0) ctx.roundRect(x, y, cw, ch, cr);
  else ctx.rect(x, y, cw, ch);
}

function line(ctx: Ctx2D, points: ReadonlyArray<readonly [number, number]>): void {
  ctx.beginPath();
  points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
  ctx.stroke();
}

function circle(ctx: Ctx2D, x: number, y: number, r: number, from = 0, to = Math.PI * 2): void {
  ctx.beginPath();
  ctx.arc(x, y, r, from, to);
}

/** Each drawn in a 0..1 box, with a stroke of its own width. */
const ICONS: Record<StatusIcon, (ctx: Ctx2D) => void> = {
  dot: (ctx) => {
    circle(ctx, 0.5, 0.5, 0.22);
    ctx.fill();
  },
  dots: (ctx) => {
    for (const x of [0.15, 0.5, 0.85]) {
      circle(ctx, x, 0.5, 0.11);
      ctx.fill();
    }
  },
  mic: (ctx) => {
    roundRect(ctx, 0.35, 0.06, 0.3, 0.52, 0.15);
    ctx.fill();
    circle(ctx, 0.5, 0.45, 0.3, 0, Math.PI);
    ctx.stroke();
    line(ctx, [[0.5, 0.75], [0.5, 0.95]]);
  },
  muted: (ctx) => {
    ICONS.mic(ctx);
    line(ctx, [[0.1, 0.08], [0.9, 0.92]]);
  },
  eye: (ctx) => {
    ctx.beginPath();
    ctx.moveTo(0.05, 0.5);
    ctx.quadraticCurveTo(0.5, 0.02, 0.95, 0.5);
    ctx.quadraticCurveTo(0.5, 0.98, 0.05, 0.5);
    ctx.stroke();
    circle(ctx, 0.5, 0.5, 0.14);
    ctx.fill();
  },
  search: (ctx) => {
    circle(ctx, 0.42, 0.42, 0.28);
    ctx.stroke();
    line(ctx, [[0.62, 0.62], [0.92, 0.92]]);
  },
  pencil: (ctx) => {
    line(ctx, [[0.14, 0.86], [0.2, 0.62], [0.72, 0.1], [0.9, 0.28], [0.38, 0.8], [0.14, 0.86]]);
    line(ctx, [[0.6, 0.22], [0.78, 0.4]]);
  },
  play: (ctx) => {
    ctx.beginPath();
    ctx.moveTo(0.22, 0.1);
    ctx.lineTo(0.9, 0.5);
    ctx.lineTo(0.22, 0.9);
    ctx.closePath();
    ctx.fill();
  },
  down: (ctx) => {
    line(ctx, [[0.5, 0.06], [0.5, 0.66]]);
    line(ctx, [[0.24, 0.42], [0.5, 0.68], [0.76, 0.42]]);
    line(ctx, [[0.14, 0.92], [0.86, 0.92]]);
  },
  sound: (ctx) => {
    for (const r of [0.2, 0.42, 0.64]) {
      circle(ctx, 0.16, 0.5, r, -Math.PI / 3.4, Math.PI / 3.4);
      ctx.stroke();
    }
    circle(ctx, 0.16, 0.5, 0.08);
    ctx.fill();
  },
  alert: (ctx) => {
    line(ctx, [[0.5, 0.08], [0.95, 0.9], [0.05, 0.9], [0.5, 0.08]]);
    line(ctx, [[0.5, 0.36], [0.5, 0.62]]);
    circle(ctx, 0.5, 0.76, 0.055);
    ctx.fill();
  },
  check: (ctx) => line(ctx, [[0.1, 0.54], [0.38, 0.8], [0.9, 0.22]]),
  cross: (ctx) => {
    line(ctx, [[0.18, 0.18], [0.82, 0.82]]);
    line(ctx, [[0.82, 0.18], [0.18, 0.82]]);
  },
  link: (ctx) => {
    circle(ctx, 0.5, 0.5, 0.38, -Math.PI * 0.35, Math.PI * 0.35);
    ctx.stroke();
    circle(ctx, 0.5, 0.5, 0.38, Math.PI * 0.65, Math.PI * 1.35);
    ctx.stroke();
    circle(ctx, 0.5, 0.5, 0.1);
    ctx.fill();
  },
  keys: (ctx) => {
    roundRect(ctx, 0.04, 0.22, 0.92, 0.56, 0.1);
    ctx.stroke();
    for (const x of [0.24, 0.42, 0.6, 0.78]) {
      circle(ctx, x, 0.4, 0.05);
      ctx.fill();
    }
    line(ctx, [[0.3, 0.62], [0.7, 0.62]]);
  },
};

export function drawIcon(ctx: Ctx2D, icon: StatusIcon, x: number, y: number, size: number, color: string): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size, size);
  ctx.lineWidth = 0.1;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ICONS[icon](ctx);
  ctx.restore();
}

function drawBox(ctx: Ctx2D, op: Extract<Op, { op: 'box' }>, hover: number, pressed: number): void {
  const isPressed = op.hit >= 0 && op.hit === pressed;
  const isHover = op.hit >= 0 && op.hit === hover;
  const bare = op.fill === 'transparent';
  roundRect(ctx, op.x, op.y, op.w, op.h, op.r);
  if (isPressed || isHover) ctx.fillStyle = bare ? `rgba(125, 211, 252, ${isPressed ? 0.24 : 0.12})` : isPressed ? PALETTE.pressed : PALETTE.hover;
  else ctx.fillStyle = bare ? 'rgba(0, 0, 0, 0)' : op.fill;
  ctx.fill();
  if (isHover || isPressed) {
    ctx.strokeStyle = PALETTE.outline;
    ctx.lineWidth = 4;
    roundRect(ctx, op.x + 2, op.y + 2, op.w - 4, op.h - 4, Math.max(0, op.r - 2));
    ctx.stroke();
  } else if (op.stroke !== '') {
    ctx.strokeStyle = op.stroke;
    ctx.lineWidth = 3;
    ctx.stroke();
  }
}

function drawOp(ctx: Ctx2D, op: Op, hover: number, pressed: number): void {
  switch (op.op) {
    case 'box':
      return drawBox(ctx, op, hover, pressed);
    case 'text':
      ctx.font = fontString(op);
      ctx.textAlign = op.align;
      ctx.textBaseline = 'middle';
      ctx.fillStyle = op.color;
      ctx.fillText(op.text, op.x, op.y);
      return;
    case 'bar':
      roundRect(ctx, op.x, op.y, op.w, op.h, op.h / 2);
      ctx.fillStyle = PALETTE.track;
      ctx.fill();
      if (op.frac <= 0) return;
      roundRect(ctx, op.x, op.y, Math.max(op.h, op.w * op.frac), op.h, op.h / 2);
      ctx.fillStyle = op.color;
      ctx.fill();
      return;
    case 'switch': {
      const r = op.h / 2;
      roundRect(ctx, op.x, op.y, op.w, op.h, r);
      ctx.fillStyle = op.on ? PALETTE.good : PALETTE.track;
      ctx.fill();
      circle(ctx, op.on ? op.x + op.w - r : op.x + r, op.y + r, r - 5);
      ctx.fillStyle = PALETTE.outline;
      ctx.fill();
      return;
    }
    case 'slider': {
      const knob = op.x + op.w * op.frac;
      roundRect(ctx, op.x - 6, op.y - 7, op.w + 12, 14, 7);
      ctx.fillStyle = PALETTE.track;
      ctx.fill();
      roundRect(ctx, op.x - 6, op.y - 7, knob - op.x + 6, 14, 7);
      ctx.fillStyle = PALETTE.accent;
      ctx.fill();
      circle(ctx, knob, op.y, 24);
      ctx.fillStyle = PALETTE.outline;
      ctx.fill();
      return;
    }
    case 'icon':
      return drawIcon(ctx, op.icon, op.x, op.y, op.size, op.color);
    case 'image':
      ctx.drawImage(op.image, op.x, op.y, op.w, op.h);
      return;
    case 'live':
      return;
  }
}

/** Draws `ops` at the current origin. */
export function drawOps(ctx: Ctx2D, ops: readonly Op[], hover = -1, pressed = -1): void {
  for (const op of ops) drawOp(ctx, op, hover, pressed);
}
