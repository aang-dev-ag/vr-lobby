import type { Measure, TextStyle } from './text.ts';
import { FONT_FAMILY, MONO_FONT_FAMILY } from './theme.ts';

const fonts = new Map<number, string>();

/** The CSS font of a style. */
export function fontString(style: TextStyle): string {
  const key = style.size * 4000 + style.weight * 4 + (style.italic ? 2 : 0) + (style.mono ? 1 : 0);
  let font = fonts.get(key);
  if (!font) {
    font = `${style.italic ? 'italic ' : ''}${style.weight} ${style.size}px ${style.mono ? MONO_FONT_FAMILY : FONT_FAMILY}`;
    fonts.set(key, font);
  }
  return font;
}

/** A measurer that asks a canvas, and remembers what it was told. */
export function canvasMeasure(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D): Measure {
  const widths = new Map<string, number>();
  return (text, style) => {
    const key = `${fontString(style)}|${text}`;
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

/** Without a canvas (a test in Node) text is taken to be this wide. */
export const roughMeasure: Measure = (text, style) => text.length * style.size * 0.5;

let sharedMeasure: Measure | null = null;
/** Shared canvas text measurer when a DOM canvas is available, otherwise `roughMeasure`. */
export function defaultMeasure(): Measure {
  if (sharedMeasure) return sharedMeasure;
  const ctx = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  if (!ctx) return roughMeasure;
  sharedMeasure = canvasMeasure(ctx);
  return sharedMeasure;
}
