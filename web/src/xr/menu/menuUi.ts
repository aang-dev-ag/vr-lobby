/** Where the wrist menu is within itself, and its outline. In the page from the start; what is on the pages comes after (book.ts). */
import type { DiagTab } from '../../diag/diagnostics.ts';
import { MENU_H, MENU_W, PAGE_H, PAGE_Y } from './cells.ts';
import type { ClipboardUi } from './clipboardPage.ts';
import type { MenuPage, MenuView } from './types.ts';
import type { Rect, Widget } from './widgets.ts';

export interface RosterUi {
  at: 'room' | 'library' | 'instance' | 'persona' | 'new' | 'more' | 'copies';
  /** The persona or instance whose page (or copies) are shown; null for the copies of all. */
  of: string | null;
  page: number;
  /** Set while several copies are being chosen. */
  picked: readonly string[] | null;
  /** What waits for a second press to be deleted: copies where they are listed, else the persona. */
  asked: readonly string[] | null;
}

export const ROSTER_UI: Readonly<RosterUi> = { at: 'room', of: null, page: 0, picked: null, asked: null };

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

/** Where a view lies on the menu's canvas: what a panel pulled off the wrist shows of it. */
export function viewRect(view: MenuView): Rect {
  return view === 'menu' ? { x: 0, y: 0, w: MENU_W, h: MENU_H } : { x: 0, y: PAGE_Y - 8, w: MENU_W, h: PAGE_H + 16 };
}

/** The widget to be pressed at `u`,`v` (0..1 from the top left of the menu's canvas), or null. */
export function widgetAt(widgets: readonly Widget[], u: number, v: number): Widget | null {
  const x = u * MENU_W;
  const y = v * MENU_H;
  return widgets.find(({ target, rect: r }) => target !== undefined && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) ?? null;
}
