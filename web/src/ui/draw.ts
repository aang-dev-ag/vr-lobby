import type { Op } from './layout.ts';
import type { StatusIcon } from './status.ts';
import { paintTile } from './controls.ts';
import { fontString } from './fonts.ts';
import { paintFace, paintProgress, paintSlider, paintToggle, roundRect, type Ctx2D } from './paint.ts';

/** Paints a layout onto a 2D canvas. Every string goes through `fillText`: nothing is ever markup. */

export { roundRect, type Ctx2D };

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

function drawOp(ctx: Ctx2D, op: Op, hover: number, pressed: number): void {
  switch (op.op) {
    case 'box':
      return paintFace(ctx, op, op.r, op.fill, { hover: op.hit >= 0 && op.hit === hover, pressed: op.hit >= 0 && op.hit === pressed }, op.stroke);
    case 'text':
      ctx.font = fontString(op);
      ctx.textAlign = op.align;
      ctx.textBaseline = 'middle';
      ctx.fillStyle = op.color;
      ctx.fillText(op.text, op.x, op.y);
      return;
    case 'bar':
      return paintProgress(ctx, op, op.frac, op.color);
    case 'switch':
      return paintToggle(ctx, op, op.on);
    case 'slider':
      return paintSlider(ctx, op.x, op.y, op.w, op.frac);
    case 'icon':
      return drawIcon(ctx, op.icon, op.x, op.y, op.size, op.color);
    case 'tile':
      paintTile(ctx, op, op.label, { selected: op.selected, picture: op.picture, swatch: op.swatch, hover: op.hit >= 0 && op.hit === hover, pressed: false });
      return;
    case 'image':
      if (op.cut) ctx.drawImage(op.image, 0, 0, op.w, op.h, op.x, op.y, op.w, op.h);
      else ctx.drawImage(op.image, op.x, op.y, op.w, op.h);
      return;
    case 'live':
      return;
  }
}

/** Whether any of `op` is between the heights `from` and `to`; text is placed by its middle. */
function shows(op: Op, from: number, to: number): boolean {
  const reach = op.op === 'text' ? op.size : op.op === 'slider' ? 24 : op.op === 'icon' ? op.size : 0;
  return op.y - reach <= to && op.y + reach + ('h' in op ? op.h : 0) >= from;
}

/** Draws `ops` at the current origin. `between`: the heights that show, so that the rest is not drawn. */
export function drawOps(ctx: Ctx2D, ops: readonly Op[], hover = -1, pressed = -1, between?: readonly [number, number]): void {
  for (const op of ops) {
    if (between && !shows(op, between[0], between[1])) continue;
    drawOp(ctx, op, hover, pressed);
  }
}
