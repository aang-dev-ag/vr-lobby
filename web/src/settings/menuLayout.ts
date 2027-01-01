/**
 * Each player's own arrangement of their menu: a small document (docs/MENU-LAYOUT.md) that says whether the
 * settings are all in the wrist menu or in a window beside it, which of them are at hand, and in which tabs and groups
 * they stand. It is kept in this browser's store (store/kept.ts), so the two players each have theirs, and
 * it only arranges: every setting stays in the config map with its key, for agents and the search.
 */
import { browserKeys } from '../store/kept.ts';
import { grouped, inMenuOrder, sectionLabel, sectionWords, SECTIONS, type Setting } from './registry.ts';

export interface LayoutGroup {
  label: string;
  /**
   * Keys of settings, in their order. One that ends in `*` takes all that begin so, as they come and go.
   * `@sound/Your voice` takes a group of the room's own menu as it is then, and `@sound/*` a whole tab of it;
   * a group that is one such whole tab stands as that tab's own groups, under their names.
   */
  keys: readonly string[];
}

export interface LayoutTab {
  label: string;
  groups: readonly LayoutGroup[];
}

export interface MenuLayout {
  version: 1;
  /**
   * `quick`: the wrist menu's Home page has the settings at hand, and a window of its own has all of them.
   * `all`: every setting is in the wrist menu itself, on pages of its Settings page (xr/menu/settingsPage.ts),
   * and it opens no other window.
   */
  wrist: 'quick' | 'all';
  /** The settings at hand. Without it: those the room marks so. */
  home?: readonly string[];
  /** The tabs of the window. Without it: the room's own. What they leave out is under a last tab, so nothing is lost. */
  tabs?: readonly LayoutTab[];
}

/** The arrangements that come with the room, and `mine`: the document the player keeps. */
export const ARRANGEMENTS = [
  { id: 'split', name: 'Wrist and window' },
  { id: 'one', name: 'One place' },
  { id: 'short', name: 'Short' },
  { id: 'mine', name: 'Custom' },
] as const;
export type ArrangementId = (typeof ARRANGEMENTS)[number]['id'];

/** The ready-made ones: documents like a player's own, so that each can be built on (layoutEdit.ts). */
export const BUILT_IN: Readonly<Record<Exclude<ArrangementId, 'mine'>, MenuLayout>> = {
  split: { version: 1, wrist: 'quick' },
  one: { version: 1, wrist: 'all' },
  // What is reached for daily on two pages; everything else is under More.
  short: {
    version: 1,
    wrist: 'all',
    tabs: [
      { label: 'Everyday', groups: ['@sound/Your voice', '@sound/What you hear', '@screens/Show in the room', '@moving/Where you are', '@moving/Comfort'].map((key) => ({ label: key.slice(key.indexOf('/') + 1), keys: [key] })) },
      { label: 'Things', groups: [{ label: 'Assets', keys: ['@games/*'] }, { label: 'Personas', keys: ['@personas/*'] }] },
    ],
  },
};

/** The tab with the menu builder: in every arrangement, last, and in no other tab, so that it cannot be lost. */
export const LAYOUT_SECTION = 'layout';

/** So much a document may hold: it is laid out again whenever the menu is looked over. */
export const LAYOUT_LIMITS = { chars: 20000, tabs: 12, groups: 12, keys: 60, label: 28, key: 120 } as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const KEY = /^[a-z0-9_]+(\.[^\s*]+)*(\.\*)?$/i;
/** A group, or with `*` a whole tab, of the room's own menu. */
const REF = /^@[a-z]+\/(\*|[^*\p{Cc}]+)$/u;

function keysOf(value: unknown, path: string): readonly string[] | string {
  if (!Array.isArray(value)) return `${path} must be a list of setting keys`;
  if (value.length > LAYOUT_LIMITS.keys) return `${path} has ${value.length} keys; at most ${LAYOUT_LIMITS.keys}`;
  for (const key of value) {
    if (typeof key !== 'string' || key.length > LAYOUT_LIMITS.key || !(KEY.test(key) || REF.test(key))) return `${path}: ${JSON.stringify(key)} is not a setting key such as "sound.microphone" or "sound.thing.*", or a group of the room's menu such as "@sound/Your voice"`;
  }
  return value as string[];
}

function labelOf(value: unknown, path: string): string | { error: string } {
  if (typeof value !== 'string' || value.trim() === '' || value.length > LAYOUT_LIMITS.label) return { error: `${path} must be a name of at most ${LAYOUT_LIMITS.label} characters` };
  return value.trim();
}

/** The layout a document describes, or why it is not one, in words its writer can act on. */
export function parseLayout(text: string): { layout: MenuLayout } | { error: string } {
  if (text.length > LAYOUT_LIMITS.chars) return { error: `the document is ${text.length} characters; at most ${LAYOUT_LIMITS.chars}` };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: 'it is not JSON' };
  }
  if (!isObject(raw)) return { error: 'it must be a JSON object' };
  if (raw.version !== 1) return { error: '"version" must be 1' };
  // The words of the first day of the format are still read.
  const wrist = raw.wrist === 'settings' ? 'quick' : raw.wrist === 'button' ? 'all' : raw.wrist;
  if (wrist !== 'quick' && wrist !== 'all') return { error: '"wrist" must be "all" (every setting in the wrist menu itself) or "quick" (those at hand on the wrist, all of them in a window)' };
  const layout: { version: 1; wrist: MenuLayout['wrist']; home?: readonly string[]; tabs?: LayoutTab[] } = { version: 1, wrist };
  if (raw.home !== undefined) {
    const home = keysOf(raw.home, '"home"');
    if (typeof home === 'string') return { error: home };
    layout.home = home;
  }
  if (raw.tabs !== undefined) {
    if (!Array.isArray(raw.tabs) || raw.tabs.length === 0 || raw.tabs.length > LAYOUT_LIMITS.tabs) return { error: `"tabs" must be a list of 1 to ${LAYOUT_LIMITS.tabs} tabs` };
    const tabs: LayoutTab[] = [];
    for (const [t, tab] of raw.tabs.entries()) {
      const at = `tabs[${t}]`;
      if (!isObject(tab)) return { error: `${at} must be an object with "label" and "groups"` };
      const label = labelOf(tab.label, `${at}.label`);
      if (typeof label !== 'string') return label;
      if (!Array.isArray(tab.groups) || tab.groups.length > LAYOUT_LIMITS.groups) return { error: `${at}.groups must be a list of at most ${LAYOUT_LIMITS.groups} groups` };
      const groups: LayoutGroup[] = [];
      for (const [g, group] of tab.groups.entries()) {
        const where = `${at}.groups[${g}]`;
        if (!isObject(group)) return { error: `${where} must be an object with "label" and "keys"` };
        const name = labelOf(group.label, `${where}.label`);
        if (typeof name !== 'string') return name;
        const keys = keysOf(group.keys, `${where}.keys`);
        if (typeof keys === 'string') return { error: keys };
        groups.push({ label: name, keys });
      }
      tabs.push({ label, groups });
    }
    layout.tabs = tabs;
  }
  return { layout };
}

const CHOSEN = 'vr-lobby.menu.arrangement';
const DOCUMENT = 'vr-lobby.menu.document';

const read = (key: string): string => {
  try {
    return browserKeys.getItem(key) ?? '';
  } catch {
    return '';
  }
};

/** The player's own document as it is kept, or ''. */
export const layoutDocument = (): string => read(DOCUMENT);

/** Keeps the player's own document and arranges the menu by it; '' takes it away. It has to be one (`parseLayout`). */
export function setLayoutDocument(text: string): void {
  if (text === '') {
    browserKeys.removeItem(DOCUMENT);
    if (read(CHOSEN) === 'mine') browserKeys.removeItem(CHOSEN);
    return;
  }
  browserKeys.setItem(DOCUMENT, text);
  browserKeys.setItem(CHOSEN, 'mine');
}

/** Which arrangement the player has; their own only while there is a document that can be read. */
export function arrangement(): ArrangementId {
  const chosen = read(CHOSEN);
  if (chosen === 'one' || chosen === 'short') return chosen;
  return chosen === 'mine' && 'layout' in parseKept() ? 'mine' : 'split';
}

export function setArrangement(id: ArrangementId): void {
  browserKeys.setItem(CHOSEN, id);
}

let kept: { text: string; parsed: ReturnType<typeof parseLayout> } | null = null;
/** The kept document, read anew only when it changed: the menu asks many times a second. */
function parseKept(): ReturnType<typeof parseLayout> {
  const text = layoutDocument();
  if (kept?.text !== text) kept = { text, parsed: text === '' ? { error: 'there is none' } : parseLayout(text) };
  return kept.parsed;
}

/** How this player's menu is arranged now. */
export function menuLayout(): MenuLayout {
  const id = arrangement();
  if (id !== 'mine') return BUILT_IN[id];
  const parsed = parseKept();
  return 'layout' in parsed ? parsed.layout : BUILT_IN.split;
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
/** What a player's own tabs leave out. */
export const MORE_TAB = 'more';

/** The tab of the room's menu that `@sound/*` takes whole; null for any other key. */
export const wholeTab = (key: string): string | null => (key.startsWith('@') && key.endsWith('/*') ? key.slice(1, -2) : null);

function matches(pattern: string, setting: Setting): boolean {
  if (pattern.startsWith('@')) {
    const slash = pattern.indexOf('/');
    const group = pattern.slice(slash + 1);
    return setting.section === pattern.slice(1, slash) && (group === '*' || setting.group === group);
  }
  return pattern.endsWith('*') ? setting.key.startsWith(pattern.slice(0, -1)) : setting.key === pattern;
}

/** The settings the keys name, in the order of the keys, each once. */
export function named(settings: readonly Setting[], keys: readonly string[]): Setting[] {
  const out = new Set<Setting>();
  for (const pattern of keys) for (const setting of settings) if (matches(pattern, setting)) out.add(setting);
  return [...out];
}

/** What can stand in a tab: not what is for agents only, beside another, or on a service's page. */
export const placeable = (s: Setting): boolean => !s.hidden && s.beside === undefined && s.service === undefined;

/** The settings at hand, in their order: on the first page of the wrist menu, and the window's first tab where all are on the wrist. */
export function atHand(settings: readonly Setting[], layout: MenuLayout): Setting[] {
  const usable = settings.filter(placeable);
  if (layout.home) return named(usable, layout.home);
  // What changes most often first.
  const order = ['games', 'sound', 'screens'];
  const rank = (s: Setting): number => (order.includes(s.section) ? order.indexOf(s.section) : order.length);
  return usable.filter((s) => s.quick).sort((a, b) => rank(a) - rank(b));
}

/** The tabs of the window for `layout`, with every setting that can stand in one. */
export function arrange(settings: readonly Setting[], layout: MenuLayout): MenuTab[] {
  const usable = settings.filter(placeable);
  const tabs: MenuTab[] = [];
  if (layout.wrist === 'all') {
    const home = atHand(settings, layout);
    if (home.length > 0) tabs.push({ id: HOME_TAB, label: 'Home', words: 'Home quick at hand favourites favorites', groups: [['At hand', home]] });
  }
  if (!layout.tabs) {
    for (const { id, label } of SECTIONS) tabs.push({ id, label, words: sectionWords(id), groups: grouped(usable, id) });
    return tabs;
  }
  // The builder is on a tab of its own, after all the others, whatever the document says.
  const builder = usable.filter((s) => s.section === LAYOUT_SECTION);
  const free = usable.filter((s) => s.section !== LAYOUT_SECTION);
  const placed = new Set<Setting>();
  layout.tabs.forEach((tab, i) => {
    const own = new Set<Setting>();
    const taken = (rows: Setting[]): Setting[] => rows.filter((s) => !own.has(s) && (own.add(s), placed.add(s), true));
    const groups = tab.groups.flatMap(({ label, keys }): Array<[string, Setting[]]> => {
      const whole = keys.length === 1 ? SECTIONS.find((section) => section.id === wholeTab(keys[0]!)) : undefined;
      // A whole tab of the room's menu keeps its groups.
      if (whole) return grouped(free, whole.id).map(([group, rows]): [string, Setting[]] => [group, taken(rows)]);
      return [[label, taken(named(free, keys))]];
    });
    tabs.push({ id: `tab${i}`, label: tab.label, words: tab.label, groups: groups.filter(([, rows]) => rows.length > 0) });
  });
  const last = (): void => {
    if (builder.length > 0) tabs.push({ id: LAYOUT_SECTION, label: sectionLabel(LAYOUT_SECTION), words: sectionWords(LAYOUT_SECTION), groups: grouped(builder, LAYOUT_SECTION) });
  };
  const rest = new Map<string, Setting[]>();
  for (const setting of inMenuOrder(free)) {
    if (placed.has(setting)) continue;
    const group = `${sectionLabel(setting.section)}: ${setting.group}`;
    rest.set(group, [...(rest.get(group) ?? []), setting]);
  }
  if (rest.size > 0) tabs.push({ id: MORE_TAB, label: 'More', words: 'More other rest everything else', groups: [...rest] });
  last();
  return tabs;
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
