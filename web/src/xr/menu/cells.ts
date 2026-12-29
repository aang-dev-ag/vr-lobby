/** What the pages of the wrist menu are laid out with: its canvas, rows and cells, and lists with pages. */
import type { MenuTarget } from './types.ts';
import type { ButtonWidget, Rect, Widget } from './widgets.ts';

/** The menu's canvas. */
export const MENU_W = 960;
export const MENU_H = 1188;
export const PAD = 24;
export const GAP = 12;
export const INNER_W = MENU_W - 2 * PAD;

export const PAGE_Y = 216;
export const PAGE_H = 828;
export const TITLE_H = 56;
/** Where a page's own content starts, under its title. */
export const BODY_Y = PAGE_Y + TITLE_H + GAP;
export const BODY_BOTTOM = PAGE_Y + PAGE_H;

/** The `i`th of `count` cells side by side. */
export function cell(i: number, count: number, y: number, h: number, x = PAD, w = INNER_W): Rect {
  const each = (w - GAP * (count - 1)) / count;
  return { x: x + i * (each + GAP), y, w: each, h };
}

export const row = (y: number, h: number): Rect => ({ x: PAD, y, w: INNER_W, h });

export const button = (rect: Rect, target: MenuTarget | null, label: string, more: Partial<Omit<ButtonWidget, 'kind' | 'rect' | 'label'>> = {}): ButtonWidget => ({
  kind: 'button',
  rect,
  label,
  ...(target ? { target } : {}),
  ...more,
});

export const heading = (y: number, text: string): Widget => ({ kind: 'text', style: 'heading', text, rect: row(y, 30) });
export const note = (y: number, text: string): Widget => ({ kind: 'text', style: 'note', text, rect: row(y, 34) });

export function pager(out: Widget[], y: number, page: number, pages: number, prev: MenuTarget, next: MenuTarget): void {
  if (pages < 2) return;
  if (page > 0) out.push(button({ x: PAD, y, w: 200, h: 64 }, prev, '◀ Prev', { center: true }));
  out.push({ kind: 'text', style: 'note', text: `${page + 1} / ${pages}`, rect: { x: PAD + 212, y: y + 15, w: INNER_W - 424, h: 34 } });
  if (page < pages - 1) out.push(button({ x: MENU_W - PAD - 200, y, w: 200, h: 64 }, next, 'Next ▶', { center: true }));
}

export function pageCount(items: number, each: number): number {
  return Math.max(1, Math.ceil(items / each));
}

export const clampPage = (wanted: number, items: number, each: number): number => Math.min(pageCount(items, each) - 1, Math.max(0, wanted));

export interface PickList {
  title: string;
  back: MenuTarget;
  /** `target` null: it cannot be chosen now. */
  options: ReadonlyArray<{ name: string; selected: boolean; target: MenuTarget | null; dim?: boolean }>;
  page: number;
  perPage: number;
  /** `<turn>:prev` and `<turn>:next` turn the pages. */
  turn: 'pick_page' | 'bridge_page';
}

/** A list to choose one of, in place of a page's own content. */
export function pickList({ title, back, options, page, perPage, turn }: PickList): Widget[] {
  const y = BODY_Y;
  const out: Widget[] = [
    button({ x: PAD, y, w: 220, h: 72 }, back, '‹ Back', { center: true }),
    { kind: 'text', style: 'label', text: title, rect: { x: PAD + 248, y: y + 20, w: INNER_W - 248, h: 32 } },
  ];
  const at = clampPage(page, options.length, perPage);
  options.slice(at * perPage, (at + 1) * perPage).forEach((option, i) => {
    out.push(button(row(y + 88 + i * 92, 82), option.target, option.name, { tone: option.selected ? 'on' : 'plain', dim: option.dim === true }));
  });
  pager(out, y + 88 + perPage * 92, at, pageCount(options.length, perPage), `${turn}:prev`, `${turn}:next`);
  return out;
}
