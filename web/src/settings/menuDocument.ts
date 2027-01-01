/**
 * A menu of a player's own as a document (docs/MENU-LAYOUT.md): what it is made of, new ones, and reading one that
 * was kept or that an agent wrote. It only arranges: every setting stays in the config map under its key, and under
 * All settings. Which there are and which is on the wrist: menuProfiles.ts.
 */
import type { PartWidth } from '../xr/menu/types.ts';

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
}

export interface ProfileTab {
  id: string;
  name: string;
  items: readonly MenuItem[];
}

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
export const PROFILE_LIMITS = { profiles: 9, tabs: 10, items: 60, dock: 4, name: 28, use: 120, chars: 40000 } as const;

/** The parts of the menu that are no settings. `list`: it takes the whole width. */
export const PARTS = {
  'part:heading': { name: 'Heading' },
  'part:space': { name: 'Empty space' },
  'part:mic': { name: 'Mic' },
  'part:talk': { name: 'Talk' },
  'part:settings': { name: 'All settings' },
  'part:find': { name: 'Find a setting' },
  'part:agent': { name: 'Personas' },
  'part:clipboard': { name: 'Clipboard' },
  'part:status': { name: 'Connection & performance' },
} as const;
export type PartUse = keyof typeof PARTS;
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

/** The bar at the bottom as Default has it. */
const dock = (): MenuItem[] => [item('part:mic', 'half'), item('part:talk')];

/** What Default has, as a menu to change. */
export const copyOfDefault = (name: string): Profile => ({
  id: freshId(),
  name,
  tabs: [
    {
      id: freshId(),
      name: 'Home',
      items: [
        item('part:settings', 'half'),
        item('part:find', 'half'),
        item('sound.friend_volume'),
        item('room.game_table', 'half'),
        item('sound.persona_voices', 'half'),
        item('screens.mouse_control', 'half'),
        item('comfort.recentre', 'half'),
        item('screens.show.*'),
      ],
    },
    { id: freshId(), name: 'Personas', items: [item('part:agent')] },
    { id: freshId(), name: 'Clipboard', items: [item('part:clipboard')] },
  ],
  dock: dock(),
});

export const blankProfile = (name: string): Profile => ({ id: freshId(), name, tabs: [{ id: freshId(), name: 'Tab 1', items: [] }], dock: [] });

/** A menu with the same on it, which nothing done to the other changes. */
export const copyOf = (profile: Profile, name: string): Profile => ({
  id: freshId(),
  name,
  tabs: profile.tabs.map((tab) => ({ ...tab, id: freshId(), items: tab.items.map((i) => ({ ...i, id: freshId() })) })),
  dock: profile.dock.map((i) => ({ ...i, id: freshId() })),
});

// --- Reading a document

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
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
    const { use, width = 'full', name, id } = typeof raw === 'string' ? ({ use: raw } as Record<string, unknown>) : isObject(raw) ? raw : ({} as Record<string, unknown>);
    if (typeof use !== 'string' || use.length > PROFILE_LIMITS.use || !(isPart(use) || (!use.startsWith('part:') && (KEY.test(use) || REF.test(use)))))
      throw new Wrong(`${where}.use must be a setting key such as "sound.microphone" or "games.saved.*", a group such as "@sound/Your voice", or one of ${Object.keys(PARTS).join(', ')}`);
    if (!WIDTHS.includes(width as PartWidth)) throw new Wrong(`${where}.width must be one of ${WIDTHS.join(', ')}`);
    return { id: idOf(id, ids), use, width: isList(use) ? 'full' : (width as PartWidth), ...(name === undefined ? {} : { name: nameOf(name, `${where}.name`) }) };
  });
}

/** The id that was written where it is one of its own, else a new one. */
function idOf(id: unknown, ids: Set<string>): string {
  const own = typeof id === 'string' && /^[a-z0-9]{1,40}$/i.test(id) && !ids.has(id) ? id : freshId();
  ids.add(own);
  return own;
}

function readProfile(raw: unknown): Profile {
  if (!isObject(raw)) throw new Wrong('it must be a JSON object');
  const ids = new Set<string>([DEFAULT_PROFILE]);
  if (!Array.isArray(raw.tabs) || raw.tabs.length === 0 || raw.tabs.length > PROFILE_LIMITS.tabs) throw new Wrong(`"tabs" must be a list of 1 to ${PROFILE_LIMITS.tabs} tabs`);
  return {
    id: idOf(raw.id, ids),
    name: nameOf(raw.name, '"name"'),
    tabs: raw.tabs.map((tab: unknown, t) => {
      if (!isObject(tab)) throw new Wrong(`tabs[${t}] must be an object with "name" and "items"`);
      return { id: idOf(tab.id, ids), name: nameOf(tab.name, `tabs[${t}].name`), items: itemsOf(tab.items, `tabs[${t}].items`, PROFILE_LIMITS.items, ids) };
    }),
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
