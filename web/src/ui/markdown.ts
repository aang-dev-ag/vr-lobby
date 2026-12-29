import type { UiElement } from './elements.ts';
import type { Pass } from './ops.ts';
import { PALETTE, TYPE } from './theme.ts';

/** Lays the element out in a column at `x`,`y`, `w` across, and returns its height. */
export function layoutMarkdown(p: Pass, _el: Extract<UiElement, { type: 'Markdown' }>, x: number, y: number, _w: number): number {
  const font = TYPE.label;
  p.ops.push({ op: 'text', x, y: y + font.line / 2, text: 'Markdown cannot be shown yet', size: font.size, weight: font.weight, color: PALETTE.muted, align: 'left' });
  return font.line;
}
