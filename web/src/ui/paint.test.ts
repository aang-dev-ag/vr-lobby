import { describe, expect, it } from 'vitest';
import { paintButton, paintChip, type Ctx2D } from './paint.ts';
import { PALETTE } from './theme.ts';

/** A context that notes what was filled and stroked with. */
function canvas() {
  const fills: string[] = [];
  const strokes: string[] = [];
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    beginPath: () => {},
    roundRect: () => {},
    rect: () => {},
    fill: () => void fills.push(ctx.fillStyle),
    stroke: () => void strokes.push(ctx.strokeStyle),
    fillText: () => void fills.push(ctx.fillStyle),
  };
  return { ctx: ctx as unknown as Ctx2D, fills, strokes };
}

const at = { x: 0, y: 0, w: 200, h: 80 };
const drawn = (paint: (ctx: Ctx2D) => void) => {
  const c = canvas();
  paint(c.ctx);
  return { fills: c.fills, strokes: c.strokes };
};

describe('the control painters', () => {
  it('paints a button by what it is for and how the pointer is on it', () => {
    const face = (look: Parameters<typeof paintButton>[3]): string | undefined => drawn((ctx) => paintButton(ctx, at, 'Go', look)).fills[0];
    expect(face({})).toBe(PALETTE.button);
    expect(face({ style: 'primary' })).toBe(PALETTE.primary);
    expect(face({ style: 'danger' })).toBe(PALETTE.dangerFill);
    expect(face({ style: 'on' })).toBe(PALETTE.on);
    expect(face({ hover: true })).toBe(PALETTE.hover);
    expect(face({ hover: true, pressed: true })).toBe(PALETTE.pressed);
    // One that cannot be pressed does not answer.
    expect(drawn((ctx) => paintButton(ctx, at, 'Go', { hover: true, disabled: true }))).toEqual({ fills: [PALETTE.button, PALETTE.muted], strokes: [] });
  });

  it('fills a chip that is on, and outlines the one pointed at', () => {
    expect(drawn((ctx) => paintChip(ctx, at, 'log', { on: true }))).toEqual({ fills: [PALETTE.accent, PALETTE.panel], strokes: [PALETTE.line] });
    expect(drawn((ctx) => paintChip(ctx, at, 'log', { hover: true }))).toEqual({ fills: [PALETTE.button, PALETTE.ink], strokes: [PALETTE.ink] });
  });
});
