/**
 * The menu editor as it stands in the room: the menu that is edited at the left, drawn by the code that draws it on
 * the wrist (ownPage.ts) with a handle before each thing; at the right what there is to put on it, or what can be done
 * with the one that is chosen; and the player's menus at the bottom. Pure functions over what the editor
 * (settings/menuEditor.ts) says there is.
 */
import { BODY_BOTTOM, DOCK_H, DOCK_Y, GAP, INNER_W, MENU_H, MENU_W, PAD, PAGE_Y, TITLE_H, button, cell, clampPage, note, pager, row } from './cells.ts';
import { ownBody, ownFrame, ownSubs, type OwnAt, type Spot } from './ownPage.ts';
import { INITIAL_UI, layoutMenu } from './pages.ts';
import { CELL_GAP, HEADING_H, PAGER_H, paged, ROW_H, type Block } from './settingsPage.ts';
import type { MenuPage, MenuState, MenuTarget, OwnMenu, PartWidth } from './types.ts';
import type { Rect, Widget } from './widgets.ts';

/** The line over both halves, and where the right one begins. */
const TOP = 88;
const RIGHT = MENU_W + GAP;
export const EDITOR_W = RIGHT + MENU_W;
export const EDITOR_H = TOP + MENU_H;
/** The two halves on the canvas. */
export const EDITOR_PANES: readonly Rect[] = [0, RIGHT].map((x) => ({ x, y: TOP, w: MENU_W, h: MENU_H }));

const HANDLE_W = 46;
const ADD_TAB_W = 140;
const ADD_SUB_W = 190;
const CROSS = 54;
const MENUS_PER_LINE = 5;
const MARK = 8;

/** One thing there is to put on a menu. */
export type PaletteRow = { heading: string } | { use: string; name: string; on: boolean };

/** A place to go to, and whether it is there now. */
export interface ToZone {
  id: string;
  label: string;
  on: boolean;
}

export type EditorPane =
  | { kind: 'list'; query: string; searching: boolean; sections: ReadonlyArray<{ id: string; label: string }>; section: string; rows: readonly PaletteRow[]; page: number }
  /** `width` null: it always takes the whole line. `zones`: where else it can stand; `subs`: the sub tabs beside its own. */
  | { kind: 'item'; name: string; typing: string | null; width: PartWidth | null; zones: readonly ToZone[]; subs: readonly ToZone[]; note: string }
  /** `sub`: it is a sub tab. `into`: the tabs it can go into as one. `note`: why there are none. */
  | { kind: 'tab'; name: string; typing: string | null; removable: boolean; sub: boolean; into: readonly ToZone[]; canLift: boolean; note: string }
  | { kind: 'menu'; name: string; typing: string | null }
  | { kind: 'new'; from: ReadonlyArray<{ id: string; name: string }> }
  | { kind: 'delete'; id: string; name: string }
  | { kind: 'locked'; canAdd: boolean };

export interface EditorView {
  /** What the menu is told of the lobby. */
  state: MenuState;
  /** The menu that is edited; null: Default, which is only looked at. */
  own: OwnMenu | null;
  at: OwnAt;
  /** Which page of the open tab. */
  page: number;
  /** The open page of Default. */
  defaultPage: MenuPage;
  /** The thing or tab that is chosen. */
  selected: string | null;
  menus: ReadonlyArray<{ id: string; name: string; locked: boolean; chosen: boolean }>;
  canAddMenu: boolean;
  canAddTab: boolean;
  canAddSub: boolean;
  canUndo: boolean;
  canRedo: boolean;
  /** What was done just now, or why not. */
  said: string;
  pane: EditorPane;
}

export interface EditorLayout {
  widgets: Widget[];
  tabs: Spot[];
  /** The sub tabs of the open tab. */
  subs: Spot[];
  parts: Spot[];
  dock: Spot[];
  /** Which page of the open tab, and of the list, is shown. */
  page: number;
  listPage: number;
}

const moved = ({ x, y, w, h }: Rect, dx: number, dy: number): Rect => ({ x: x + dx, y: y + dy, w, h });
const movedSpots = (spots: readonly Spot[]): Spot[] => spots.map((s) => ({ id: s.id, rect: moved(s.rect, 0, TOP), handle: moved(s.handle, 0, TOP) }));

/** A widget of the menu in the editor: what it does on the wrist it does not do here. */
function still({ target, ...w }: Widget, to: (target: MenuTarget) => MenuTarget | undefined): Widget {
  const next = target === undefined ? undefined : to(target);
  return { ...w, ...(next === undefined ? {} : { target: next }) } as Widget;
}

const inEditor = (target: MenuTarget): MenuTarget | undefined => {
  if (target.startsWith('own_tab:')) return `ed:tab:${target.slice('own_tab:'.length)}`;
  if (target.startsWith('own_sub:')) return `ed:sub:${target.slice('own_sub:'.length)}`;
  if (target.startsWith('cfg_page:')) return `ed:page:${target.slice('cfg_page:'.length)}`;
  return undefined;
};

/** The left half: the menu itself. */
function menuHalf(view: EditorView): Omit<EditorLayout, 'listPage'> {
  const { own, state } = view;
  if (!own) {
    const shown = layoutMenu('menu', { ...INITIAL_UI, page: view.defaultPage }, { ...state, own: null }, { worn: false, diagReady: false });
    const open = (target: MenuTarget): MenuTarget | undefined => (target.startsWith('tab:') ? `ed:default:${target.slice('tab:'.length)}` : undefined);
    return { widgets: shown.map((w) => still(w, open)), tabs: [], subs: [], parts: [], dock: [], page: 0 };
  }
  const options = { handle: HANDLE_W };
  const frame = ownFrame(own, view.at.tab, state, options);
  const line = ownSubs(own, view.at, options);
  const body = ownBody(own, view.at, view.page, state, options);
  const spots = [...frame.tabs, ...line.subs, ...body.parts, ...frame.dock];
  const widgets = [...frame.widgets, ...line.widgets, ...body.widgets].map((w) => still(w, inEditor));
  widgets.push({ kind: 'text', style: 'label', text: 'The line on how the connection is doing', rect: { x: PAD, y: 36, w: 540, h: 32 } });
  if (own.dock.length === 0) widgets.push(note(DOCK_Y + 38, 'The bottom bar: what you drop here is on every tab'));
  for (const { id, rect, handle } of spots) {
    widgets.push({ kind: 'handle', rect: handle, target: `ed:grab:${id}` });
    if (id === view.selected) widgets.push({ kind: 'outline', rect });
  }
  return { widgets, tabs: frame.tabs, subs: line.subs, parts: body.parts, dock: frame.dock, page: body.page };
}

function nameField(y: number, name: string, typing: string | null, label: string): Widget[] {
  return [button(row(y, 96), typing === null ? 'ed:rename' : 'ed:done', label, { status: typing === null ? name : `${typing}▍  type, or hold Talk and say it, then press here`, tone: typing === null ? 'plain' : 'on' })];
}

function listPane(pane: Extract<EditorPane, { kind: 'list' }>): { widgets: Widget[]; page: number } {
  const found = pane.searching || pane.query !== '';
  const out: Widget[] = [
    button({ x: PAD, y: 20, w: INNER_W - (found ? 212 : 0), h: ROW_H }, pane.searching ? 'ed:done' : 'ed:search', pane.query === '' && !pane.searching ? 'Find something to add' : `${pane.query}${pane.searching ? '▍' : ''}`, {
      status: pane.searching ? 'Type, or hold Talk and say it' : 'Press, then type or say it',
      tone: pane.searching ? 'on' : 'plain',
    }),
  ];
  if (found) out.push(button({ x: PAD + INNER_W - 200, y: 20, w: 200, h: ROW_H }, 'ed:clear', 'Clear', { center: true }));
  const per = Math.ceil(pane.sections.length / 2);
  pane.sections.forEach((s, i) => out.push({ kind: 'choice', rect: cell(i % per, per, 112 + Math.floor(i / per) * 68, 60), target: `ed:section:${s.id}`, label: s.label, selected: !found && s.id === pane.section }));
  const top = 112 + 2 * 68 + 8;
  const blocks: Block[] = [];
  let pair: Array<Extract<PaletteRow, { use: string }>> = [];
  const flush = (): void => {
    const shown = pair;
    pair = [];
    if (shown.length > 0) blocks.push({ h: ROW_H, at: (y) => shown.flatMap((r, i) => paletteRow(r, cell(i, 2, y, ROW_H))) });
  };
  for (const r of pane.rows) {
    if ('heading' in r) {
      flush();
      blocks.push({ h: HEADING_H, heading: true, at: (y) => [{ kind: 'text', style: 'heading', text: r.heading, rect: row(y, HEADING_H) }] });
    } else if (pair.push(r) === 2) flush();
  }
  flush();
  if (blocks.length === 0) out.push(note(top + 40, pane.query === '' ? 'Type or say what you look for, such as “volume”' : `Nothing found for “${pane.query}”`));
  const pages = paged(blocks, DOCK_Y - 20 - PAGER_H - GAP - top);
  const page = clampPage(pane.page, pages.length, 1);
  let y = top;
  for (const block of pages[page] ?? []) {
    out.push(...block.at(y));
    y += block.h + CELL_GAP;
  }
  pager(out, DOCK_Y - 20 - PAGER_H, page, pages.length, 'ed:list:prev', 'ed:list:next');
  return { widgets: out, page };
}

const paletteRow = (r: Extract<PaletteRow, { use: string }>, at: Rect): Widget[] => [
  { kind: 'handle', rect: { ...at, w: HANDLE_W }, target: `ed:take:${r.use}` },
  button({ ...at, x: at.x + HANDLE_W, w: at.w - HANDLE_W }, `ed:add:${r.use}`, r.name, { status: r.on ? '✓ On this menu' : '+ Add' }),
];

const WIDTHS: ReadonlyArray<readonly [PartWidth, string]> = [['full', 'Whole line'], ['half', 'Half'], ['third', 'A third']];
const DONE: Widget = button(row(20, ROW_H), 'ed:unselect', '‹ Back to the list', { center: true });

/** Buttons side by side, `per` to a line, and where the next thing goes. */
function choices(y: number, label: string, per: number, all: ReadonlyArray<{ target: MenuTarget; label: string; on: boolean }>): { widgets: Widget[]; y: number } {
  const widgets: Widget[] = [{ kind: 'text', style: 'body', text: label, rect: row(y, 34) }];
  all.forEach((c, i) => widgets.push({ kind: 'choice', rect: cell(i % per, per, y + 42 + Math.floor(i / per) * 76, 68), target: c.target, label: c.label, selected: c.on }));
  return { widgets, y: y + 42 + Math.ceil(all.length / per) * 76 + 16 };
}

const zoneChoices = (zones: readonly ToZone[]) => zones.map((z) => ({ target: `ed:zone:${z.id}` as const, label: z.label, on: z.on }));

function chosenPane(pane: Extract<EditorPane, { kind: 'item' | 'tab' }>): Widget[] {
  const out: Widget[] = [DONE, ...nameField(116, pane.name, pane.typing, pane.kind === 'item' ? 'Name on the menu' : pane.sub ? 'Name of the sub tab' : 'Name of the tab')];
  let y = 232;
  const add = (part: { widgets: Widget[]; y: number }): void => {
    out.push(...part.widgets);
    y = part.y;
  };
  if (pane.kind === 'item' && pane.width !== null) add(choices(y, 'How wide', 3, WIDTHS.map(([w, label]) => ({ target: `ed:width:${w}`, label, on: pane.width === w }))));
  add(choices(y, 'Move it', 2, [{ target: 'ed:earlier', label: '◀ Earlier', on: false }, { target: 'ed:later', label: 'Later ▶', on: false }]));
  if (pane.kind === 'item') {
    add(choices(y, 'Put it on', 5, zoneChoices(pane.zones)));
    if (pane.subs.length > 0) add(choices(y, 'On its sub tab', 6, zoneChoices(pane.subs)));
  } else {
    if (pane.into.length > 0) add(choices(y, pane.sub ? 'It is a sub tab of' : 'Make it a sub tab of', 5, pane.into.map((z) => ({ target: `ed:into:${z.id}`, label: z.label, on: z.on }))));
    if (pane.canLift) {
      out.push(button(row(y, ROW_H), 'ed:lift', 'Make it a tab of its own', { center: true }));
      y += ROW_H + 16;
    }
  }
  if (pane.note) {
    out.push(note(y, pane.note));
    y += 50;
  }
  const removable = pane.kind === 'item' || pane.removable;
  out.push(button(row(y, ROW_H), removable ? 'ed:remove' : null, pane.kind === 'item' ? 'Take it off' : pane.sub ? 'Remove this sub tab' : 'Remove this tab', { tone: 'off', center: true, dim: !removable }));
  return out;
}

function paneWidgets(pane: Exclude<EditorPane, { kind: 'list' }>): Widget[] {
  switch (pane.kind) {
    case 'item':
    case 'tab':
      return chosenPane(pane);
    case 'menu':
      return [DONE, ...nameField(116, pane.name, pane.typing, 'Name of this menu')];
    case 'new':
      return [
        { kind: 'text', style: 'body', text: 'A new menu', rect: row(36, 40) },
        button(row(96, 96), 'ed:new:blank', 'Start new', { status: 'An empty menu', tone: 'main', arrow: true }),
        { kind: 'text', style: 'body', text: 'Or copy one you have', rect: row(216, 40) },
        ...pane.from.map((m, i) => button(cell(i % 2, 2, 268 + Math.floor(i / 2) * (ROW_H + CELL_GAP), ROW_H), `ed:new:${m.id}`, m.name, { arrow: true })),
        button(row(BODY_BOTTOM - ROW_H, ROW_H), 'ed:unselect', 'Cancel', { center: true }),
      ];
    case 'delete':
      return [
        { kind: 'text', style: 'body', text: `Delete “${pane.name}”? It cannot be brought back.`, rect: row(40, 40) },
        button(cell(0, 2, 110, 96), `ed:delete:${pane.id}`, 'Delete', { tone: 'off', center: true }),
        button(cell(1, 2, 110, 96), 'ed:unselect', 'Keep it', { center: true }),
      ];
    case 'locked':
      return [
        note(60, 'Default stays as it is, so that there is always a menu that works.'),
        note(104, 'Pick one of your menus below, or make one from it.'),
        ...(pane.canAdd ? [button(row(170, 96), 'ed:new:default', 'Copy Default to a new menu', { tone: 'main', arrow: true })] : []),
      ];
  }
}

/** The player's menus, at the bottom of the right half: Default first, and a plus for a new one. */
function menusBar(view: EditorView): Widget[] {
  const out: Widget[] = [];
  const plus = view.canAddMenu ? 96 : 0;
  const w = INNER_W - (plus ? plus + GAP : 0);
  const lines = Math.ceil(view.menus.length / MENUS_PER_LINE);
  const h = (DOCK_H - (lines - 1) * CELL_GAP) / lines;
  view.menus.forEach((m, i) => {
    const line = Math.floor(i / MENUS_PER_LINE);
    const r = cell(i % MENUS_PER_LINE, lines === 1 ? view.menus.length : MENUS_PER_LINE, DOCK_Y + line * (h + CELL_GAP), h, PAD, w);
    const cross = m.locked ? 0 : CROSS;
    // Its cross is in its upper corner, over it; where it is low, beside it.
    const tall = lines === 1;
    out.push({ kind: 'choice', rect: tall ? r : { ...r, w: r.w - cross }, target: `ed:menu:${m.id}`, label: m.name, selected: m.chosen });
    if (cross) out.push(button({ x: r.x + r.w - CROSS, y: r.y, w: CROSS, h: tall ? CROSS : r.h }, `ed:ask:${m.id}`, '×', { center: true, small: true }));
  });
  if (plus) out.push(button({ x: PAD + w + GAP, y: DOCK_Y, w: plus, h: DOCK_H }, 'ed:new', '+', { center: true, tone: 'main' }));
  return out;
}

function topLine(view: EditorView): Widget[] {
  const right = EDITOR_W - PAD;
  const at = (x: number, w: number): Rect => ({ x, y: 10, w, h: 68 });
  return [
    { kind: 'text', style: 'body', text: 'Menu editor', rect: { x: PAD, y: 26, w: 240, h: 36 } },
    { kind: 'text', style: 'note', text: view.said, rect: { x: 290, y: 26, w: right - 620 - 310, h: 36 } },
    button(at(right - 620, 180), view.canUndo ? 'ed:undo' : null, 'Undo', { center: true, dim: !view.canUndo }),
    button(at(right - 428, 180), view.canRedo ? 'ed:redo' : null, 'Redo', { center: true, dim: !view.canRedo }),
    button(at(right - 236, 236), 'ed:close', 'Done', { center: true, tone: 'main' }),
  ];
}

export function editorLayout(view: EditorView): EditorLayout {
  const menu = menuHalf(view);
  const right = view.pane.kind === 'list' ? listPane(view.pane) : { widgets: paneWidgets(view.pane), page: 0 };
  const tabX = MENU_W - PAD - ADD_TAB_W;
  const adding: Widget[] = [
    ...(view.canAddTab ? [button({ x: tabX, y: 16, w: ADD_TAB_W, h: 72 }, 'ed:add_tab', '+ Tab', { center: true })] : []),
    ...(view.canAddSub ? [button({ x: tabX - GAP - ADD_SUB_W, y: 16, w: ADD_SUB_W, h: 72 }, 'ed:add_sub', '+ Sub tab', { center: true })] : []),
  ];
  return {
    widgets: [
      ...topLine(view),
      ...[...menu.widgets, ...adding].map((w) => ({ ...w, rect: moved(w.rect, 0, TOP) })),
      ...[...right.widgets, ...menusBar(view)].map((w) => ({ ...w, rect: moved(w.rect, RIGHT, TOP) })),
    ],
    tabs: movedSpots(menu.tabs),
    subs: movedSpots(menu.subs),
    parts: movedSpots(menu.parts),
    dock: movedSpots(menu.dock),
    page: menu.page,
    listPage: right.page,
  };
}

const inside = (x: number, y: number, r: Rect): boolean => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

/** What is under `x`,`y`: a control, or the thing of the menu that stands there. */
export function editorTargetAt(layout: EditorLayout, x: number, y: number): MenuTarget | null {
  const on = layout.widgets.filter((w) => w.target !== undefined && inside(x, y, w.rect)).at(-1)?.target;
  if (on) return on;
  const spot = [...layout.parts, ...layout.dock].find((s) => inside(x, y, s.rect));
  return spot ? `ed:pick:${spot.id}` : null;
}

/** Where `target` is, for the light on what is pointed at. */
export function editorRect(layout: EditorLayout, target: MenuTarget): Rect | null {
  const spot = target.startsWith('ed:pick:') ? [...layout.parts, ...layout.dock].find((s) => target === `ed:pick:${s.id}`) : undefined;
  return spot?.rect ?? layout.widgets.find((w) => w.target === target)?.rect ?? null;
}

/** Where what is held would go if it were let go now. `before`: the thing it would stand before; null: last of those shown. */
export type Drop =
  | { to: 'tabs' | 'subs' | 'body' | 'dock'; before: string | null; mark: Rect }
  /** On a tab or a sub tab: at the end of what is on it. */
  | { to: 'tab'; id: string; mark: Rect }
  /** Off the menu: taken off. */
  | { to: 'off' }
  /** On what turns the page: it is turned. */
  | { to: 'page'; way: 'prev' | 'next' };

const LEFT_BODY: Rect = { x: 0, y: TOP + PAGE_Y - 12, w: MENU_W, h: BODY_BOTTOM - PAGE_Y + 12 };
const LEFT_DOCK: Rect = { x: 0, y: TOP + BODY_BOTTOM, w: MENU_W, h: MENU_H - BODY_BOTTOM };
const LEFT_TABS: Rect = { x: 0, y: TOP, w: MENU_W, h: PAGE_Y - 12 };
const LEFT_SUBS: Rect = { x: 0, y: TOP + PAGE_Y - 12, w: MENU_W, h: TITLE_H + 24 };

/** Between which two of `spots` a pointer is: they stand in lines. */
function between(spots: readonly Spot[], x: number, y: number, empty: Rect): { before: string | null; mark: Rect } {
  const wide = (r: Rect): boolean => r.w > INNER_W * 0.7;
  const next = spots.find(({ rect: r }) => y < r.y || (y < r.y + r.h && (wide(r) ? y < r.y + r.h / 2 : x < r.x + r.w / 2)));
  const last = spots.at(-1);
  const by = next ?? last;
  if (!by) return { before: null, mark: { x: empty.x + PAD, y: empty.y + 12, w: INNER_W, h: MARK } };
  const r = by.rect;
  const mark = wide(r) ? { ...r, y: next ? r.y - MARK : r.y + r.h, h: MARK } : { ...r, x: next ? r.x - MARK - 2 : r.x + r.w + 2, w: MARK };
  return { before: next?.id ?? null, mark };
}

export function dropAt(layout: EditorLayout, held: 'tab' | 'sub' | 'part', x: number, y: number): Drop | null {
  if (held === 'tab') return inside(x, y, LEFT_TABS) ? { to: 'tabs', ...between(layout.tabs, x, y, LEFT_TABS) } : null;
  const tab = [...layout.tabs, ...layout.subs].find((t) => inside(x, y, t.rect));
  const onTab: Drop | null = tab ? { to: 'tab', id: tab.id, mark: { ...tab.rect, y: tab.rect.y + tab.rect.h - MARK, h: MARK } } : null;
  if (held === 'sub') return inside(x, y, LEFT_SUBS) ? { to: 'subs', ...between(layout.subs, x, y, LEFT_SUBS) } : onTab;
  const turn = layout.widgets.find((w) => w.target?.startsWith('ed:page:') && inside(x, y, w.rect))?.target;
  if (turn) return { to: 'page', way: turn === 'ed:page:next' ? 'next' : 'prev' };
  if (onTab) return onTab;
  if (inside(x, y, LEFT_BODY)) return { to: 'body', ...between(layout.parts, x, y, LEFT_BODY) };
  if (inside(x, y, LEFT_DOCK)) return { to: 'dock', ...between(layout.dock, x, y, { ...LEFT_DOCK, y: LEFT_DOCK.y + 4 }) };
  return x >= RIGHT ? { to: 'off' } : null;
}
