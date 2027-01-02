/**
 * A menu the player made themselves, in place of the room's tabs and pages (pages.ts): its tabs, what is on the one
 * that is open, and its bar at the bottom. The menu editor draws it with the same code (editorPage.ts), with room for a
 * handle before each thing. Pure functions over what the settings say is on it (settings/profileView.ts).
 */
import { BODY_BOTTOM, BODY_Y, DOCK_H, DOCK_Y, GAP, INNER_W, PAD, PAGE_Y, TABS_H, TABS_Y, TITLE_H, button, cell, clampPage, note, pager } from './cells.ts';
import { blocksOf, CELL_GAP, HEADING_H, PAGER_H, paged, ROW_H, type Block, type Span } from './settingsPage.ts';
import type { MenuState, MenuTarget, OwnMenu, OwnPart, OwnPlace, PartWidth, SettingRow } from './types.ts';
import { unseenPictures } from './picturesList.ts';
import { micButton, talkButtons } from './voiceButtons.ts';
import type { Rect, Widget } from './widgets.ts';

/** What is pressed most is this high. */
const TALL_H = 120;

/** In sixths of a line. */
const UNITS: Readonly<Record<PartWidth, number>> = { full: 6, half: 3, third: 2 };
/** So many tabs stand side by side; more take a second, lower line. */
const TABS_PER_LINE = 5;
/** What takes this little height beside others in a list goes two to a line. */
const isShort = (kind: string): boolean => kind === 'toggle' || kind === 'action';

/** Where a thing of the menu is, for the editor. `handle`: what it is taken hold of by. */
export interface Spot {
  id: string;
  rect: Rect;
  handle: Rect;
}

export interface OwnLayout {
  widgets: Widget[];
  tabs: Spot[];
  /** The sub tabs of the open tab. */
  subs: Spot[];
  parts: Spot[];
  dock: Spot[];
  /** Which page of the tab is shown, of how many. */
  page: number;
  pages: number;
}

export interface OwnOptions {
  /** The width kept free for a handle before each thing; 0 on the wrist. */
  handle: number;
}

/** Which tab is open, and which of its sub tabs where it has some. */
export interface OwnAt {
  tab: number;
  sub: number;
}

const clamped = (wanted: number, count: number): number => Math.min(Math.max(0, wanted), count - 1);

/** The nearest there is to what is asked for: tabs come and go as the menu is edited. */
export function clampAt(own: OwnMenu, at: OwnAt): OwnAt {
  const tab = clamped(at.tab, own.tabs.length);
  return { tab, sub: clamped(at.sub, own.tabs[tab]?.tabs?.length ?? 1) };
}

/** What is open: a tab, or a sub tab of it. */
export function openPlace(own: OwnMenu, { tab, sub }: OwnAt): OwnPlace | undefined {
  const open = own.tabs[tab];
  return open?.tabs ? open.tabs[sub] : open;
}

/** The page that is open, where that is all there is on its tab. */
export function wholePage(own: OwnMenu, at: OwnAt) {
  const parts = openPlace(own, at)?.parts.filter((p) => p.kind !== 'missing') ?? [];
  return parts.length === 1 && parts[0]!.kind === 'page' ? parts[0]!.page : null;
}

/** What a part is made of, `span` across; the editor's `missing` too. */
function blocksOfPart(part: OwnPart, span: Span, state: MenuState, high = part.tall ? TALL_H : ROW_H): Block[] {
  const whole = (y: number, h = high): Rect => ({ x: span.x, y, w: span.w, h });
  const one = (h: number, at: (y: number) => Widget[]): Block[] => [{ h, at }];
  switch (part.kind) {
    case 'heading':
      return [{ h: HEADING_H, heading: true, at: (y) => [{ kind: 'text', style: 'heading', text: part.text, rect: whole(y, HEADING_H) }] }];
    case 'space':
      return one(high, () => []);
    case 'mic':
      return one(high, (y) => [micButton(whole(y), state)]);
    case 'talk':
      return one(high, (y) => talkButtons(whole(y), state));
    case 'settings':
      // The settings are in this menu, or in a window in front of the player.
      return one(high, (y) => [button(whole(y), state.settings ? 'own_settings' : 'config', part.label, { tone: 'main', arrow: true })]);
    case 'find':
      return one(high, (y) => [button(whole(y), 'config_search', part.label, { status: 'Press, then say it', arrow: true })]);
    case 'page':
      return one(high, (y) => [button(whole(y), `tab:${part.page}`, part.label, { arrow: true, ...(part.about ? { status: part.about } : {}) })]);
    case 'open':
      return one(high, (y) => [button(whole(y), `open:${part.section}`, part.label, { status: part.about, arrow: true, ...(part.calls ? { tone: 'main' as const } : {}) })]);
    case 'missing':
      return one(high, (y) => [button(whole(y), null, part.label, { status: 'Not here now', dim: true })]);
    case 'setting':
      return blocksOf(part.row, span, high);
    case 'list':
      return listBlocks(part, span);
  }
}

/** The settings of a list under its name: switches and actions two to a line, the rest a line each. */
function listBlocks({ label, rows }: Extract<OwnPart, { kind: 'list' }>, span: Span): Block[] {
  // One in parts has a name over each of them.
  const blocks: Block[] = rows[0]?.kind === 'heading' ? [] : [{ h: HEADING_H, heading: true, at: (y) => [{ kind: 'text', style: 'heading', text: label, rect: { ...span, y, h: HEADING_H } }] }];
  const half = (i: 0 | 1): Span => {
    const { x, w } = cell(i, 2, 0, 0, span.x, span.w);
    return { x, w };
  };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const next = rows[i + 1];
    if (!isShort(row.kind)) blocks.push(...blocksOf(row, span));
    else {
      const pair = next && isShort(next.kind) ? [row, next] : [row];
      const cells = pair.map((r, n) => blocksOf(r, half(n as 0 | 1))[0]!);
      blocks.push({ h: ROW_H, at: (y) => cells.flatMap((c) => c.at(y)) });
      i += pair.length - 1;
    }
  }
  if (rows.length === 0) blocks.push({ h: HEADING_H, at: (y) => [{ kind: 'text', style: 'note', text: 'Nothing here yet', rect: { ...span, y, h: HEADING_H } }] });
  return blocks;
}

/** A handle is at least this high, for a hand to hit it. */
const HANDLE_MIN_H = 56;

/** In the editor a low block, such as a heading, takes the room its handle needs. */
function roomy(block: Block, handle: number): Block {
  const spare = HANDLE_MIN_H - block.h;
  return handle > 0 && spare > 0 ? { ...block, h: HANDLE_MIN_H, at: (y) => block.at(y + spare / 2) } : block;
}

/** A block with the spots of what is in it; a part that goes on in a further block has its spot on its first. */
type Line = Block & { spots: (y: number) => Spot[] };

const spotAt = (id: string, x: number, y: number, w: number, h: number, handle: number): Spot => ({ id, rect: { x, y, w, h }, handle: { x, y, w: handle, h } });

/** The things of a tab in lines: side by side as far as a line goes. */
function linesOf(parts: readonly OwnPart[], state: MenuState, handle: number): Line[] {
  const lines: Line[] = [];
  let beside: OwnPart[] = [];
  const unit = (INNER_W + GAP) / 6;
  const flush = (): void => {
    if (beside.length === 0) return;
    let from = 0;
    const cells = beside.map((part) => {
      const x = PAD + from * unit;
      const w = UNITS[part.width] * unit - GAP;
      from += UNITS[part.width];
      return { id: part.id, x, w, blocks: blocksOfPart(part, { x: x + handle, w: w - handle }, state).map((block, n) => (n === 0 ? roomy(block, handle) : block)) };
    });
    beside = [];
    const deepest = Math.max(...cells.map((c) => c.blocks.length));
    for (let n = 0; n < deepest; n++) {
      const row = cells.flatMap((c) => (c.blocks[n] ? [{ ...c, block: c.blocks[n]! }] : []));
      const h = Math.max(...row.map((c) => c.block.h));
      lines.push({
        h,
        ...(row.every((c) => c.block.heading) ? { heading: true as const } : {}),
        at: (y) => row.flatMap((c) => c.block.at(y)),
        spots: (y) => (n === 0 ? row.map((c) => spotAt(c.id, c.x, y, c.w, c.block.h, handle)) : []),
      });
    }
  };
  let used = 0;
  for (const part of parts) {
    if (used + UNITS[part.width] > 6) {
      flush();
      used = 0;
    }
    beside.push(part);
    used += UNITS[part.width];
  }
  flush();
  return lines;
}

function tabSpots(own: OwnMenu, handle: number): Spot[] {
  const count = own.tabs.length;
  const lines = Math.ceil(count / TABS_PER_LINE);
  const h = (TABS_H - (lines - 1) * CELL_GAP) / lines;
  return own.tabs.map(({ id }, i) => {
    const line = Math.floor(i / TABS_PER_LINE);
    const inLine = lines === 1 ? count : TABS_PER_LINE;
    const r = cell(i % TABS_PER_LINE, inLine, TABS_Y + line * (h + CELL_GAP), h);
    return spotAt(id, r.x, r.y, r.w, r.h, handle);
  });
}

/** A tab, or a sub tab, with room for its handle. */
const tabWidget = (target: MenuTarget, label: string, { rect, handle }: Spot, selected: boolean): Widget => ({ kind: 'choice', rect: { ...rect, x: rect.x + handle.w, w: rect.w - handle.w }, target, label, selected });

/** The tab that new pictures are behind: the one with the clipboard on it, else the personas', whose page leads there. */
function newsTab(own: OwnMenu): number {
  const has = (page: string) => (tab: OwnMenu['tabs'][number]): boolean => [tab, ...(tab.tabs ?? [])].some((place) => place.parts.some((p) => p.kind === 'page' && p.page === page));
  const at = own.tabs.findIndex(has('clipboard'));
  return at >= 0 ? at : own.tabs.findIndex(has('agent'));
}

/** The sub tabs of the open tab in a line above what is on them, where a page of the room's menu has its title. */
export function ownSubs(own: OwnMenu, { tab, sub }: OwnAt, { handle }: OwnOptions): Pick<OwnLayout, 'widgets' | 'subs'> {
  const all = own.tabs[tab]?.tabs ?? [];
  const subs = all.map(({ id }, i) => {
    // A few do not fill the line: they are not taken for the tabs over them.
    const r = cell(i, Math.max(4, all.length), PAGE_Y, TITLE_H);
    return spotAt(id, r.x, r.y, r.w, r.h, handle);
  });
  return { widgets: all.map(({ label }, i) => tabWidget(`own_sub:${i}`, label, subs[i]!, i === sub)), subs };
}

/** The bar fills its line, whatever is on it. */
function dockSpots(parts: readonly OwnPart[], handle: number): Spot[] {
  const all = parts.reduce((sum, p) => sum + UNITS[p.width], 0);
  const room = INNER_W - GAP * (parts.length - 1);
  let x = PAD;
  return parts.map((part) => {
    const w = (room * UNITS[part.width]) / all;
    const spot = spotAt(part.id, x, DOCK_Y, w, DOCK_H, handle);
    x += w + GAP;
    return spot;
  });
}

/** What is in the bar at the bottom, in the middle of its height. */
function dockPart(part: OwnPart, { rect, handle }: Spot, state: MenuState): Widget[] {
  const span = { x: rect.x + handle.w, w: rect.w - handle.w };
  const tall: Rect = { ...span, y: rect.y, h: rect.h };
  if (part.kind === 'mic') return [micButton(tall, state)];
  if (part.kind === 'talk') return talkButtons(tall, state);
  const block = blocksOfPart(part, span, state, rect.h)[0]!;
  const widgets = block.at(rect.y + Math.max(0, (rect.h - block.h) / 2));
  // So narrow a button has its words in the middle, as Mic and Talk beside it.
  return widgets.map((w) => (w.kind === 'button' ? { ...w, arrow: false, center: true } : w));
}

/** The widgets that are on every tab: the tabs themselves and the bar. */
export function ownFrame(own: OwnMenu, open: number | null, state: MenuState, { handle }: OwnOptions): Pick<OwnLayout, 'widgets' | 'tabs' | 'dock'> {
  const tabs = tabSpots(own, handle);
  const shown = handle > 0 ? own.dock : own.dock.filter((p) => p.kind !== 'missing');
  const dock = dockSpots(shown, handle);
  const unseen = handle > 0 ? 0 : unseenPictures(state);
  const news = unseen ? newsTab(own) : -1;
  return {
    widgets: [
      ...own.tabs.map((tab, i) => tabWidget(`own_tab:${i}`, i === news ? `${tab.label} (${unseen} new)` : tab.label, tabs[i]!, i === open)),
      ...shown.flatMap((part, i) => dockPart(part, dock[i]!, state)),
    ],
    tabs,
    dock,
  };
}

/** What is on the open tab or sub tab, a page of it at a time. */
export function ownBody(own: OwnMenu, at: OwnAt, wanted: number, state: MenuState, { handle }: OwnOptions): Pick<OwnLayout, 'widgets' | 'parts' | 'page' | 'pages'> {
  const widgets: Widget[] = [];
  const parts: Spot[] = [];
  let y = own.tabs[at.tab]?.tabs ? BODY_Y : PAGE_Y;
  if (own.problem) {
    widgets.push(note(y, own.problem));
    y += 34 + CELL_GAP;
  }
  const all = openPlace(own, at)?.parts ?? [];
  const lines = linesOf(handle > 0 ? all : all.filter((p) => p.kind !== 'missing'), state, handle);
  if (lines.length === 0) {
    widgets.push(note(y + 40, handle > 0 ? 'Nothing on this tab yet: press something in the list, or drag it here' : 'Nothing on this tab yet. Pull the menu off and open its handle to edit it'));
  }
  const whole = paged(lines, BODY_BOTTOM - y);
  const pages = whole.length > 1 ? paged(lines, BODY_BOTTOM - y - PAGER_H - GAP) : whole;
  const page = clampPage(wanted, pages.length, 1);
  for (const line of pages[page] ?? []) {
    widgets.push(...line.at(y));
    parts.push(...line.spots(y));
    y += line.h + CELL_GAP;
  }
  pager(widgets, BODY_BOTTOM - PAGER_H, page, pages.length, 'cfg_page:prev' satisfies MenuTarget, 'cfg_page:next');
  return { widgets, parts, page, pages: pages.length };
}

/** The options of the setting `key` of the menu on a page of their own; null where it is no longer on it. */
export function optionsOf(own: OwnMenu, key: string): Extract<SettingRow, { kind: 'choice' }> | null {
  const places = own.tabs.flatMap((tab) => tab.tabs ?? [tab]);
  for (const part of [...places.flatMap((p) => p.parts), ...own.dock]) {
    const rows = part.kind === 'setting' ? [part.row] : part.kind === 'list' ? part.rows : [];
    for (const row of rows) if (row.kind === 'choice' && row.key === key) return row;
  }
  return null;
}

/** A page of the options, under the way back. */
export function optionsBody(row: Extract<SettingRow, { kind: 'choice' }>, wanted: number): Widget[] {
  const widgets: Widget[] = [];
  const blocks = blocksOf({ ...row, label: 'Press one' });
  const room = BODY_BOTTOM - BODY_Y;
  const whole = paged(blocks, room);
  const pages = whole.length > 1 ? paged(blocks, room - PAGER_H - GAP) : whole;
  const page = clampPage(wanted, pages.length, 1);
  let y = BODY_Y;
  for (const block of pages[page] ?? []) {
    widgets.push(...block.at(y));
    y += block.h + CELL_GAP;
  }
  pager(widgets, BODY_BOTTOM - PAGER_H, page, pages.length, 'cfg_page:prev' satisfies MenuTarget, 'cfg_page:next');
  return widgets;
}
