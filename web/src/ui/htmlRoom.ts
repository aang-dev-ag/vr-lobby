import type { UiElement } from './elements.ts';
import { layoutElements } from './layout.ts';
import type { Measure } from './text.ts';
import { SPACE } from './theme.ts';

/**
 * A window with HTML in it, pulled to another size by its player: the document gets the new width and height to lay
 * itself out in, as a page does in a browser's window, and its letters keep their size.
 */

/** However much else is in the window, a document has this much room; the rest scrolls. */
const MIN_ROOM_PX = 160;

function countHtml(children: readonly UiElement[]): number {
  let n = 0;
  for (const child of children) n += child.type === 'Html' ? 1 : 'children' in child ? countHtml(child.children) : 0;
  return n;
}

export const hasHtml = (children: readonly UiElement[]): boolean => countHtml(children) > 0;

/**
 * `children` with the room that is left of `view` given to the one document among them. With several, or one inside a
 * card or a row, each is as tall as it is, and only its width follows the window.
 */
export function giveRoom(children: readonly UiElement[], width: number, view: number, measure: Measure): readonly UiElement[] {
  const html = children.find((child) => child.type === 'Html');
  if (!html || countHtml(children) !== 1) return children;
  const others = children.filter((child) => child !== html);
  const taken = others.length > 0 ? layoutElements(others, width, measure).height + SPACE.gap : 0;
  const room = Math.max(MIN_ROOM_PX, Math.floor(view - taken));
  return children.map((child) => (child === html ? { ...html, room } : child));
}
