/** The signs on tabs, stroked in a 48 px square about a middle point. */
import type { Ctx2D } from './paint.ts';

export type IconName = 'play' | 'screens' | 'room' | 'agent' | 'clipboard' | 'bridge' | 'settings';

export function paintIcon(ctx: Ctx2D, name: IconName, x: number, y: number, color: string): void {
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
  } else if (name === 'clipboard') {
    ctx.roundRect(x - 17, y - 14, 34, 36, 6);
    ctx.roundRect(x - 9, y - 21, 18, 10, 4);
    line([[-9, -1], [9, -1]]);
    line([[-9, 9], [5, 9]]);
  } else if (name === 'bridge') {
    // A deck on an arch, over two piers.
    line([[-26, -6], [26, -6]]);
    line([[-18, -6], [-18, 16]]);
    line([[18, -6], [18, 16]]);
    line([[-18, 16], [-10, 4], [0, 0], [10, 4], [18, 16]]);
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
