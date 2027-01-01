/** Where a slider of the menu stands, and what its setting becomes as it is pulled along. */
import { SLIDER_INSET } from '../../ui/controls.ts';
import type { Rect } from '../../ui/paint.ts';
import type { NumberRange } from './types.ts';

export const fractionOf = ({ value, min, max }: NumberRange): number => (max > min ? (value - min) / (max - min) : 0);

/** The value under `x` of the canvas on a slider drawn in `rect`: a whole step from its least, within its ends. */
export function valueAt(x: number, rect: Rect, { min, max, step }: NumberRange): number {
  const along = (x - rect.x - SLIDER_INSET) / (rect.w - 2 * SLIDER_INSET);
  const steps = Math.round((Math.min(1, Math.max(0, along)) * (max - min)) / step);
  return Number(Math.min(max, min + steps * step).toFixed(6));
}
