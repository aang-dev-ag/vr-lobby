/**
 * A menu of a player's own as a document (docs/MENU-LAYOUT.md): what it is made of, new ones, and reading one that
 * was kept or that an agent wrote. It only arranges: every setting stays in the config map under its key, and under
 * All settings. Which there are and which is on the wrist: menuProfiles.ts.
 */
import type { PartWidth } from '../xr/menu/types.ts';
import { isObject } from '../shared/json.ts';

/**
 * One thing on a menu. `use`: the key of a setting (`sound.microphone`); all settings that begin so, as they come and
 * go (`games.saved.*`); a group of the room's settings (`@sound/Your voice`) or a whole tab of them (`@sound/*`); or
 * a part of the menu itself (`part:talk`, `PARTS`).
 */
export interface MenuItem {
  /** Unlike that of anything else in its menu, for the editor to name it by. */
  id: string;
  use: string;
  width: PartWidth;
  /** What it is called on this menu, in place of its own name. */
  name?: string;
  /** It is half as high again: for what is pressed most. */
  tall?: true;
}

/** Where things stand: a tab, or a sub tab of one. */
export interface Place {
  id: string;
  name: string;
  items: readonly MenuItem[];
}

export interface ProfileTab extends Place {
  /**
   * Its sub tabs, one at least where it has any. What is on it is on them then, and its own `items` are empty: they
   * stay there for a page one version back, which knows no sub tabs and would refuse a tab without.
   */
  tabs?: readonly Place[];
}

/** Where things can stand in a tab: its sub tabs, or the tab itself. */
export const placesIn = (tab: ProfileTab): readonly Place[] => tab.tabs ?? [tab];

export interface Profile {
  id: string;
  name: string;
  tabs: readonly ProfileTab[];
  /** The bar at the bottom, the same on every tab. */
  dock: readonly MenuItem[];
}

/** The room's own menu, where a profile's id would stand. */
export const DEFAULT_PROFILE = 'default';

/** So much may be kept: it is laid out again whenever the menu is looked over. */
export const PROFILE_LIMITS = { profiles: 9, tabs: 10, subTabs: 6, items: 60, dock: 4, name: 28, use: 120, chars: 40000 } as const;

/** The parts of the menu that are no settings. `about`: said under the name of one that opens a tab of the settings. */
export const PARTS = {
  'part:heading': { name: 'Heading' },
  'part:space': { name: 'Empty space' },
  'part:mic': { name: 'Mic' },
  'part:talk': { name: 'Talk' },
  'part:settings': { name: 'All settings' },
  'part:find': { name: 'Find a setting' },
  'part:agent': { name: 'Personas' },
  'part:clipboard': { name: 'Clipboard' },
  'part:status': { name: 'Connection & performance', about: 'Frame rate, delay, history' },
  'part:setup': { name: 'Setup' },
  'part:open_sound': { name: 'Sound settings', about: 'Each thing in the room' },
  'part:open_screens': { name: 'Screen settings', about: 'Which, and who sees them' },
  'part:open_personas': { name: 'Persona settings', about: 'Who hears you, what they may do' },
  'part:open_games': { name: 'Manage games', about: 'Folders, move, delete' },
  'part:open_moving': { name: 'Moving settings', about: 'Turning, walking, comfort' },
  'part:open_graphics': { name: 'Graphics settings', about: 'Sharpness and detail' },
  'part:open_room': { name: 'You and the room', about: 'Name, face, invite link' },
  'part:open_network': { name: 'Network limits', about: 'How much may be sent' },
} as const;
export type PartUse = keyof typeof PARTS;
/** The tab of the settings a part opens, or null. */
export const opensOf = (use: PartUse): string | null => (use === 'part:setup' ? 'setup' : use.startsWith('part:open_') ? use.slice('part:open_'.length) : null);
export const isPart = (use: string): use is PartUse => Object.hasOwn(PARTS, use);

/** It stands for several settings, which come and go. */
export const isList = (use: string): boolean => use.startsWith('@') || use.endsWith('*');

/**
 * Where All settings opens: in the wrist menu itself (`all`), or in a window in front of the player with those at
 * hand on the wrist (`quick`). Of Default and of every menu of the player's.
 */
export type SettingsPlace = 'all' | 'quick';

let made = 0;
export const freshId = (): string => `${Date.now().toString(36)}${(made++).toString(36)}`;
export const item = (use: string, width: PartWidth = 'full', name?: string): MenuItem => ({ id: freshId(), use, width, ...(name ? { name } : {}) });

const tall = (use: string, width: PartWidth, name?: string): MenuItem => ({ ...item(use, width, name), tall: true });
const defaultTab = (name: string, items: MenuItem[]): ProfileTab => ({ id: freshId(), name, items });

/** The bar at the bottom of a menu that says nothing of its own. */
const dock = (): MenuItem[] => [item('part:mic', 'half'), item('part:talk')];

/**
 * The room's own menu: what is reached for most on the first tab, then games and the room, the personas, and the way
 * to every setting. It is never kept or changed; a player changes a copy of it.
 */
export const DEFAULT_MENU: Profile = {
  id: DEFAULT_PROFILE,
  name: 'Default',
  tabs: [
    defaultTab('Home', [
      item('part:heading', 'full', 'Share with your friend'),
      tall('screens.share', 'half', 'Share screen'),
      tall('sound.share', 'half', 'Share sound'),
      item('screens.mouse_control', 'half', 'PC mouse'),
      item('sound.persona_voices', 'half', 'Hear personas'),
      item('room.files', 'full', 'Share a file'),
      item('part:heading', 'full', 'How loud, for you only'),
      item('sound.friend_volume', 'full', 'Your friend'),
      item('sound.friend_pc_volume', 'full', 'Their PC'),
      item('part:open_sound', 'half', 'Other volumes'),
      item('part:find', 'half'),
    ]),
    defaultTab('Room', [
      item('games.saved.*'),
      item('part:heading', 'full', 'The room'),
      item('room.game_table', 'half'),
      item('room.fireworks', 'half', 'Fireworks'),
      item('room.background', 'half', 'Background'),
      item('part:open_games', 'half'),
    ]),
    defaultTab('Personas', [item('part:agent')]),
    defaultTab('Settings', [
      tall('part:setup', 'full'),
      item('part:find'),
      item('part:open_moving', 'half', 'Moving'),
      item('part:open_graphics', 'half', 'Graphics'),
      item('part:open_sound', 'half', 'Sound'),
      item('part:open_screens', 'half', 'Screens'),
      item('part:open_room', 'half', 'You'),
      item('menu.edit', 'half', 'This menu'),
      item('part:status', 'half', 'Connection'),
      item('part:open_network', 'half'),
    ]),
  ],
  dock: [item('part:mic', 'third'), item('part:talk', 'half'), item('comfort.recentre', 'third'), item('room.leave_vr', 'third')],
};

export const blankProfile = (name: string): Profile => ({ id: freshId(), name, tabs: [{ id: freshId(), name: 'Tab 1', items: [] }], dock: [] });

const copyOfPlace = (place: Place): Place => ({ id: freshId(), name: place.name, items: place.items.map((i) => ({ ...i, id: freshId() })) });

/** A menu with the same on it, which nothing done to the other changes. */
export const copyOf = (profile: Profile, name: string): Profile => ({
  id: freshId(),
  name,
  tabs: profile.tabs.map((tab) => ({ ...copyOfPlace(tab), ...(tab.tabs ? { tabs: tab.tabs.map(copyOfPlace) } : {}) })),
  dock: profile.dock.map((i) => ({ ...i, id: freshId() })),
});

/** What Default has, as a menu to change. */
export const copyOfDefault = (name: string): Profile => copyOf(DEFAULT_MENU, name);

// --- Reading a document

const KEY = /^[a-z0-9_]+(\.[^\s*][^*]*)?(\.\*)?$/i;
const REF = /^@[a-z]+\/(\*|[^*\p{Cc}]+)$/u;
const WIDTHS: readonly PartWidth[] = ['full', 'half', 'third'];

class Wrong extends Error {}

function nameOf(value: unknown, at: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > PROFILE_LIMITS.name || /\p{Cc}/u.test(value)) throw new Wrong(`${at} must be a name of at most ${PROFILE_LIMITS.name} characters`);
  return value.trim();
}

function itemsOf(value: unknown, at: string, max: number, ids: Set<string>): MenuItem[] {
  if (!Array.isArray(value) || value.length > max) throw new Wrong(`${at} must be a list of at most ${max} things`);
  return value.map((raw: unknown, i) => {
    const where = `${at}[${i}]`;
    // A bare key is a whole line of its own.
    const { use, width = 'full', name, id, tall: high } = typeof raw === 'string' ? ({ use: raw } as Record<string, unknown>) : isObject(raw) ? raw : ({} as Record<string, unknown>);
    if (typeof use !== 'string' || use.length > PROFILE_LIMITS.use || !(isPart(use) || (!use.startsWith('part:') && (KEY.test(use) || REF.test(use)))))
      throw new Wrong(`${where}.use must be a setting key such as "sound.microphone" or "games.saved.*", a group such as "@sound/Your voice", or one of ${Object.keys(PARTS).join(', ')}`);
    if (!WIDTHS.includes(width as PartWidth)) throw new Wrong(`${where}.width must be one of ${WIDTHS.join(', ')}`);
    return { id: idOf(id, ids), use, width: isList(use) ? 'full' : (width as PartWidth), ...(name === undefined ? {} : { name: nameOf(name, `${where}.name`) }), ...(high === true ? { tall: true as const } : {}) };
  });
}

/** The id that was written where it is one of its own, else a new one. */
function idOf(id: unknown, ids: Set<string>): string {
  const own = typeof id === 'string' && /^[a-z0-9]{1,40}$/i.test(id) && !ids.has(id) ? id : freshId();
  ids.add(own);
  return own;
}

const placeOf = (raw: Record<string, unknown>, at: string, ids: Set<string>): Place => ({ id: idOf(raw.id, ids), name: nameOf(raw.name, `${at}.name`), items: itemsOf(raw.items, `${at}.items`, PROFILE_LIMITS.items, ids) });

function tabOf(raw: unknown, at: string, ids: Set<string>): ProfileTab {
  if (!isObject(raw)) throw new Wrong(`${at} must be an object with "name", and "items" or "tabs"`);
  const { tabs } = raw;
  if (tabs === undefined || (Array.isArray(tabs) && tabs.length === 0)) return placeOf(raw, at, ids);
  if (!Array.isArray(tabs) || tabs.length > PROFILE_LIMITS.subTabs) throw new Wrong(`${at}.tabs must be a list of at most ${PROFILE_LIMITS.subTabs} sub tabs`);
  const tab = placeOf({ ...raw, items: raw.items ?? [] }, at, ids);
  if (tab.items.length > 0) throw new Wrong(`${at} has sub tabs: put its "items" on one of them`);
  return {
    ...tab,
    tabs: tabs.map((one: unknown, i) => {
      const where = `${at}.tabs[${i}]`;
      if (!isObject(one)) throw new Wrong(`${where} must be an object with "name" and "items"`);
      if (one.tabs !== undefined) throw new Wrong(`${where} is a sub tab: it cannot have "tabs" of its own`);
      return placeOf(one, where, ids);
    }),
  };
}

function readProfile(raw: unknown): Profile {
  if (!isObject(raw)) throw new Wrong('it must be a JSON object');
  const ids = new Set<string>([DEFAULT_PROFILE]);
  if (!Array.isArray(raw.tabs) || raw.tabs.length === 0 || raw.tabs.length > PROFILE_LIMITS.tabs) throw new Wrong(`"tabs" must be a list of 1 to ${PROFILE_LIMITS.tabs} tabs`);
  return {
    id: idOf(raw.id, ids),
    name: nameOf(raw.name, '"name"'),
    tabs: raw.tabs.map((tab: unknown, t) => tabOf(tab, `tabs[${t}]`, ids)),
    dock: raw.dock === undefined ? dock() : dockOf(raw.dock, ids),
  };
}

function dockOf(raw: unknown, ids: Set<string>): MenuItem[] {
  const items = itemsOf(raw, '"dock"', PROFILE_LIMITS.dock, ids);
  if (items.some(({ use }) => isList(use))) throw new Wrong('"dock" takes single settings and parts, no lists');
  return items;
}

/** The menu a document describes, or why it is not one, in words its writer can act on. */
export function parseProfile(text: string): { profile: Profile } | { error: string } {
  if (text.length > PROFILE_LIMITS.chars) return { error: `the document is ${text.length} characters; at most ${PROFILE_LIMITS.chars}` };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: 'it is not JSON' };
  }
  try {
    return { profile: readProfile(raw) };
  } catch (err) {
    if (err instanceof Wrong) return { error: err.message };
    throw err;
  }
}
