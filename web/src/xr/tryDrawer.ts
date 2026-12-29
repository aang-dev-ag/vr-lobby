/** The wrist menu's Try drawer: things to put into the room without an agent (world/roomUi.ts). */

const TRIES = [
  { id: 'table', label: 'Table, ball and tower' },
  { id: 'bowling', label: 'Bowling' },
  { id: 'window', label: 'Example window' },
  { id: 'clear', label: 'Remove the examples' },
] as const;

export type TryTarget = `try:${(typeof TRIES)[number]['id']}`;

const ROW_PX = 140;
const GAP_PX = 16;

interface Row {
  target: TryTarget;
  rect: { x: number; y: number; w: number; h: number };
}

/** The buttons, one under another from `x`,`y` on the menu's canvas, `w` across. */
export const tryTargets = (x: number, y: number, w: number): Row[] =>
  TRIES.map((t, i) => ({ target: `try:${t.id}`, rect: { x, y: y + i * (ROW_PX + GAP_PX), w, h: ROW_PX } }));

export function drawTryDrawer(ctx: CanvasRenderingContext2D, rows: ReadonlyArray<{ target: string; rect: Row['rect'] }>, hovered: string | null): void {
  ctx.textAlign = 'left';
  rows.forEach(({ target, rect: r }) => {
    const lit = hovered === target;
    ctx.beginPath();
    ctx.roundRect(r.x, r.y, r.w, r.h, 18);
    ctx.fillStyle = lit ? '#24405c' : '#152438';
    ctx.fill();
    if (lit) {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 7;
      ctx.stroke();
    }
    ctx.font = '600 34px "Segoe UI", system-ui, sans-serif';
    ctx.fillStyle = '#eaf3fc';
    ctx.fillText(TRIES.find((t) => target === `try:${t.id}`)!.label, r.x + 24, r.y + r.h / 2, r.w - 48);
  });
}
