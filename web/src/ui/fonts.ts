import type { Measure, TextStyle } from './text.ts';
import { FONT_FAMILY } from './theme.ts';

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

/** A measurer that asks a canvas, and remembers what it was told. */
export function canvasMeasure(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D): Measure {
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

/** Without a canvas (a test in Node) text is taken to be this wide. */
export const roughMeasure: Measure = (text, style) => text.length * style.size * 0.5;
