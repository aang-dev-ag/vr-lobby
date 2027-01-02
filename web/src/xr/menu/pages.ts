/** Where everything of the wrist menu is: each page as a list of widgets (widgets.ts). Pure functions. */
import type { DiagTab } from '../../diag/diagnostics.ts';
import { BODY_BOTTOM, BODY_Y, DOCK_H, DOCK_Y, GAP, INNER_W, MENU_H, MENU_W, PAD, PAGE_H, PAGE_Y, TABS_H, TABS_Y, TITLE_H, button, cell, note, pageCount, row } from './cells.ts';
import { quickPage } from './quickPage.ts';
import { settingsPage } from './settingsPage.ts';
import { clampAt, optionsBody, optionsOf, ownBody, ownFrame, ownSubs, wholePage, type OwnAt } from './ownPage.ts';
import { micButton, talkButtons } from './voiceButtons.ts';
import { ROSTER_UI, rosterPage, type RosterUi } from './rosterPage.ts';
import { unseenPictures } from './picturesList.ts';
import { clipboardHint, clipboardPage, type ClipboardUi } from './clipboardPage.ts';
import {
  TAB_PAGES,
  VIEW_TITLES,
  type MenuPage,
  type MenuState,
  type MenuTarget,
  type MenuView,
  type OwnMenu,
} from './types.ts';
import type { IconName, Rect, Widget } from './widgets.ts';

const HEADER_Y = 16;
const HEADER_H = 72;
const MIC_W = 290;
const BACK_W = 200;

export { MENU_H, MENU_W, pageCount };

const TAB_ICONS: Readonly<Record<(typeof TAB_PAGES)[number], IconName>> = { quick: 'settings', agent: 'agent', clipboard: 'clipboard' };

const DIAG_TABS: ReadonlyArray<{ id: DiagTab; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'network', label: 'Network' },
  { id: 'voice', label: 'Voice' },
  { id: 'history', label: 'History' },
  { id: 'fix', label: 'Fix' },
];
/** The buttons of the status page's last tab. */
const DIAG_ACTIONS: ReadonlyArray<{ target: MenuTarget; label: string }> = [
  { target: 'diag_audio', label: 'Restart sound' },
  { target: 'diag_report', label: 'Copy report' },
  { target: 'diag_reset', label: 'Reset graphs' },
];

/** What the menu itself keeps: which page it shows and where it is within it. */
export interface MenuUi extends ClipboardUi {
  page: MenuPage;
  /** Which page of a long list of settings is shown. */
  settingsPage: number;
  /** The open tab of a menu of the player's own, and whether All settings is open over it. */
  ownTab: number;
  /** The open sub tab of each tab, by the tab's place: a tab is come back to as it was left. */
  ownSubs: Readonly<Record<number, number>>;
  ownSettings: boolean;
  /** The setting whose options are open over the tab, and the action pressed once of the two times it takes. */
  choosing: string | null;
  armed: string | null;
  diagTab: DiagTab;
  roster: RosterUi;
}

export const INITIAL_UI: Readonly<MenuUi> = { page: 'quick', settingsPage: 0, ownTab: 0, ownSubs: {}, ownSettings: false, choosing: null, armed: null, diagTab: 'overview', roster: ROSTER_UI, clipboardTab: 'text', clipboardPage: 0, clipboardView: null, picturePage: 0, pictureView: null };

export interface LayoutOptions {
  /** Worn on the wrist: what can be pulled off has a grip. */
  worn: boolean;
  /** The drawing of the status page has arrived. */
  diagReady: boolean;
}

/** Where a view lies on the menu's canvas: what a panel pulled off the wrist shows of it. */
export function viewRect(view: MenuView): Rect {
  return view === 'menu' ? { x: 0, y: 0, w: MENU_W, h: MENU_H } : { x: 0, y: PAGE_Y - 8, w: MENU_W, h: PAGE_H + 16 };
}

function statusPage(state: MenuState, ui: MenuUi, options: LayoutOptions): Widget[] {
  const y = BODY_Y;
  const fix = ui.diagTab === 'fix';
  const out: Widget[] = DIAG_TABS.map((t, i): Widget => ({ kind: 'choice', rect: cell(i, DIAG_TABS.length, y, 72), target: `diag_tab:${t.id}`, label: t.label, selected: ui.diagTab === t.id }));
  const actionY = BODY_BOTTOM - 68;
  const bottom = fix ? actionY - 48 : BODY_BOTTOM;
  out.push({ kind: 'diag', rect: { x: PAD, y: y + 86, w: INNER_W, h: bottom - y - 86 }, tab: ui.diagTab, view: state.diagnostics, ready: options.diagReady });
  if (fix) {
    out.push(note(actionY - 40, state.diagnostics.note));
    DIAG_ACTIONS.forEach((a, i) => out.push(button(cell(i, DIAG_ACTIONS.length, actionY, 64), a.target, a.label, { center: true })));
  }
  return out;
}

/** What a page is called: the first is Settings for a player who has every setting in it. */
const titleOf = (page: MenuPage, state: MenuState): string => (page === 'quick' && state.settings ? 'Settings' : VIEW_TITLES[page]);

/** The hint beside a page's title. */
function pageHint(page: MenuPage, state: MenuState, ui: MenuUi): string {
  if (page === 'quick') return state.settings ? 'all of them are here' : 'the rest: All settings, or say it';
  if (page === 'agent') return 'yours and those shared with you';
  if (page === 'clipboard') return clipboardHint(state, ui);
  const { level, problems } = state.diagnostics;
  return level === 'ok' ? 'all good' : `${problems.length} to check`;
}

function pageBody(page: MenuPage, ui: MenuUi, state: MenuState, options: LayoutOptions, alone = false): Widget[] {
  if (page === 'quick') return state.settings ? settingsPage(state.settings, ui.settingsPage) : quickPage(state);
  if (page === 'agent') return rosterPage(state, ui.roster, alone);
  if (page === 'clipboard') return clipboardPage(state, ui);
  return statusPage(state, ui, options);
}

/** What the menu is pulled off by, and how the connection is doing. */
function statusLine(state: MenuState, worn: boolean): Widget[] {
  const out: Widget[] = [];
  const gripW = worn ? 220 : 0;
  if (worn) out.push({ kind: 'grip', rect: { x: PAD, y: HEADER_Y, w: gripW, h: HEADER_H }, target: 'pull:menu', label: 'Pull off' });
  const { friend, diagnostics } = state;
  const who = friend.connected ? `${friend.name} is here` : 'Waiting for your friend';
  const x = PAD + (worn ? gripW + GAP : 0);
  out.push({
    kind: 'chip',
    rect: { x, y: HEADER_Y + 2, w: MENU_W - PAD - x, h: HEADER_H - 4 },
    target: 'tab:status',
    label: `${who}  ›`,
    // Frame rate and round trip, or what is wrong, without opening the status page.
    detail: diagnostics.summary,
    level: diagnostics.level !== 'ok' ? diagnostics.level : friend.connected ? 'ok' : 'warn',
  });
  return out;
}

function header(state: MenuState, ui: MenuUi, worn: boolean): Widget[] {
  const out = statusLine(state, worn);
  TAB_PAGES.forEach((page, i) =>
    out.push({
      kind: 'tab',
      rect: cell(i, TAB_PAGES.length, TABS_Y, TABS_H),
      target: `tab:${page}`,
      label: page === 'clipboard' && unseenPictures(state) ? `${titleOf(page, state)} (${unseenPictures(state)} new)` : titleOf(page, state),
      icon: TAB_ICONS[page],
      active: ui.page === page,
    }),
  );
  return out;
}

/** The microphone and the talk control: at hand on every page. */
function dock(state: MenuState): Widget[] {
  const at = (x: number, w: number): Rect => ({ x, y: DOCK_Y, w, h: DOCK_H });
  return [micButton(at(PAD, MIC_W), state), ...talkButtons(at(PAD + MIC_W + GAP, INNER_W - MIC_W - GAP), state)];
}

/** The way back to the tab that `title` was opened over. */
const backLine = (target: MenuTarget, title: string): Widget[] => [
  button({ x: PAD, y: PAGE_Y, w: BACK_W, h: TITLE_H }, target, '‹ Back', { center: true }),
  { kind: 'text', style: 'body', text: title, rect: { x: PAD + BACK_W + GAP, y: PAGE_Y + 10, w: INNER_W - BACK_W - GAP, h: 36 } },
];

/** A page of the room's menu that was opened from a menu of the player's own. */
const openedPage = (page: MenuPage, ui: MenuUi, state: MenuState, options: LayoutOptions): Widget[] => [...backLine('tab:quick', ui.ownSettings ? 'All settings' : titleOf(page, state)), ...pageBody(page, ui, state, options)];

const ownAt = (own: OwnMenu, ui: MenuUi): OwnAt => clampAt(own, { tab: ui.ownTab, sub: ui.ownSubs[ui.ownTab] ?? 0 });

/** The page of the room's menu that is shown whole now: opened, or alone on the open tab of the player's own menu. Null for none. */
export function roomPage(ui: MenuUi, state: MenuState): MenuPage | null {
  if (!state.own || ui.page !== 'quick') return ui.page;
  if (ui.ownSettings && state.settings) return 'quick';
  return wholePage(state.own, ownAt(state.own, ui));
}

function ownMenu(own: OwnMenu, ui: MenuUi, state: MenuState, options: LayoutOptions): Widget[] {
  const at = ownAt(own, ui);
  const page = roomPage(ui, state);
  const opened = ui.page !== 'quick' || (ui.ownSettings && Boolean(state.settings));
  const frame = ownFrame(own, opened ? null : at.tab, state, { handle: 0 });
  const subs = opened ? [] : ownSubs(own, at, { handle: 0 }).widgets;
  const choosing = ui.choosing === null ? null : optionsOf(own, ui.choosing);
  if (choosing && !opened) return [...statusLine(state, options.worn), ...frame.widgets, ...backLine('own_choose:', choosing.label), ...optionsBody(choosing, ui.settingsPage)];
  let body: Widget[];
  if (page === null) body = ownBody(own, at, ui.settingsPage, state, { handle: 0 }).widgets;
  else if (opened) body = openedPage(page, ui, state, options);
  // On a sub tab the page has no title of its own: the sub tabs stand there, and say what it is.
  else body = [...(subs.length > 0 ? [] : [titleStrip(page, ui, state, options)]), ...pageBody(page, ui, state, options)];
  return [...statusLine(state, options.worn), ...frame.widgets, ...subs, ...body];
}

function titleStrip(page: MenuPage, ui: MenuUi, state: MenuState, options: LayoutOptions): Widget {
  return { kind: 'grip', rect: row(PAGE_Y, TITLE_H), label: titleOf(page, state), hint: pageHint(page, state, ui), ...(options.worn ? { target: `pull:${page}` as const } : {}) };
}

/**
 * The widgets of a view: the whole menu with the page it is on, or one page by itself (pulled off the
 * wrist), which `ui` then describes the inside of.
 */
export function layoutMenu(view: MenuView, ui: MenuUi, state: MenuState, options: LayoutOptions): Widget[] {
  const widgets = laidOut(view, ui, state, options);
  const first = ui.armed === null ? null : (`arm:${ui.armed}` as const);
  return widgets.map((w) => (first !== null && w.target === first && w.kind === 'button' ? { ...w, target: `set:${ui.armed}=run`, status: 'Press again', tone: 'off' } : w));
}

function laidOut(view: MenuView, ui: MenuUi, state: MenuState, options: LayoutOptions): Widget[] {
  if (view === 'menu' && state.own) return ownMenu(state.own, ui, state, options);
  const page = view === 'menu' ? ui.page : view;
  const body = [titleStrip(page, ui, state, options), ...pageBody(page, ui, state, options, true)];
  return view === 'menu' ? [...header(state, ui, options.worn), ...body, ...dock(state)] : body;
}

/** The widget to be pressed at `u`,`v` (0..1 from the top left of the menu's canvas), or null. */
export function widgetAt(widgets: readonly Widget[], u: number, v: number): Widget | null {
  const x = u * MENU_W;
  const y = v * MENU_H;
  return widgets.find(({ target, rect: r }) => target !== undefined && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) ?? null;
}
