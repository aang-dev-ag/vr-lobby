/**
 * How the settings are arranged, for the window and for the wrist menu's own pages of them: the room's tabs, and
 * those at hand. Where they open is each player's choice (menuDocument.ts `SettingsPlace`); a menu of the player's own
 * is another matter, and has of them what its player put on it (menuProfiles.ts, profileView.ts).
 */
import type { SettingsPlace } from './menuDocument.ts';
import { grouped, sectionWords, SECTIONS, type SectionId, type Setting } from './registry.ts';

export interface MenuLayout {
  /**
   * `quick`: the wrist menu's Home page has the settings at hand, and a window of its own has all of them.
   * `all`: every setting is in the wrist menu itself, on pages of its Settings page (xr/menu/settingsPage.ts),
   * and it opens no other window.
   */
  wrist: SettingsPlace;
}

/** A tab of the window as it is shown: its groups with the settings that are there now. */
export interface MenuTab {
  id: string;
  label: string;
  /** What else it is called, for the search. */
  words: string;
  groups: Array<[group: string, settings: Setting[]]>;
}

/** The window's first tab for a player who has every setting on the wrist: the settings at hand. The wrist has them on its first page. */
export const HOME_TAB = 'home';

/** The tab that `use` of a menu stands for whole (`@sound/*`), or null. */
export const wholeTab = (use: string): SectionId | null => SECTIONS.find(({ id }) => use === `@${id}/*`)?.id ?? null;

function matches(pattern: string, setting: Setting): boolean {
  if (pattern.startsWith('@')) {
    const slash = pattern.indexOf('/');
    const group = pattern.slice(slash + 1);
    return setting.section === pattern.slice(1, slash) && (group === '*' || setting.group === group);
  }
  return pattern.endsWith('*') ? setting.key.startsWith(pattern.slice(0, -1)) : setting.key === pattern;
}

/** The settings `use` of a menu names (menuDocument.ts `MenuItem`), in the order of the room's menu. */
export const named = (settings: readonly Setting[], use: string): Setting[] => settings.filter((s) => placeable(s) && matches(use, s));

/** What can stand in a tab: not what is for agents only, beside another, or on a service's page. */
export const placeable = (s: Setting): boolean => !s.hidden && s.beside === undefined && s.service === undefined;

/** The settings at hand: on the first page of the wrist menu, and the window's first tab where all are on the wrist. */
export function atHand(settings: readonly Setting[]): Setting[] {
  // What changes most often first.
  const order = ['games', 'sound', 'screens'];
  const rank = (s: Setting): number => (order.includes(s.section) ? order.indexOf(s.section) : order.length);
  return settings.filter((s) => placeable(s) && s.quick).sort((a, b) => rank(a) - rank(b));
}

/** The tabs of the window for `layout`, with every setting that can stand in one. */
export function arrange(settings: readonly Setting[], layout: MenuLayout): MenuTab[] {
  const usable = settings.filter(placeable);
  const home = layout.wrist === 'all' ? atHand(settings) : [];
  return [
    ...(home.length > 0 ? [{ id: HOME_TAB, label: 'Home', words: 'Home quick at hand favourites favorites', groups: [['At hand', home]] as MenuTab['groups'] }] : []),
    ...SECTIONS.map(({ id, label }) => ({ id, label, words: sectionWords(id), groups: grouped(usable, id) })),
  ];
}

/** Where each setting stands: its tab and group. One at hand is found where it is at home, and one in two tabs in the first. */
export function placesOf(tabs: readonly MenuTab[]): Map<Setting, { tab: MenuTab; group: string }> {
  const places = new Map<Setting, { tab: MenuTab; group: string }>();
  for (const tab of tabs) {
    if (tab.id === HOME_TAB) continue;
    for (const [group, settings] of tab.groups) {
      for (const setting of settings) if (!places.has(setting)) places.set(setting, { tab, group });
    }
  }
  return places;
}
