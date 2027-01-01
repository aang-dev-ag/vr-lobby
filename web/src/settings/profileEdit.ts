/** The steps of the menu editor over a menu (menuProfiles.ts). Each gives a new one; one that changes nothing gives the same back. */
import { freshId, isList, PROFILE_LIMITS, type MenuItem, type Profile, type ProfileTab } from './menuDocument.ts';

/** Where things stand: on a tab, by its id, or in the bar at the bottom. */
export type Zone = { tab: string } | 'dock';

export const sameZone = (a: Zone, b: Zone): boolean => (a === 'dock' || b === 'dock' ? a === b : a.tab === b.tab);

export const itemsIn = (profile: Profile, zone: Zone): readonly MenuItem[] => (zone === 'dock' ? profile.dock : (profile.tabs.find((t) => t.id === zone.tab)?.items ?? []));

export function findItem(profile: Profile, id: string): { item: MenuItem; zone: Zone; index: number } | null {
  const zones: Zone[] = [...profile.tabs.map((t) => ({ tab: t.id })), 'dock'];
  for (const zone of zones) {
    const items = itemsIn(profile, zone);
    const index = items.findIndex((i) => i.id === id);
    if (index >= 0) return { item: items[index]!, zone, index };
  }
  return null;
}

/** Why `use` cannot be put there, or null. */
export function noRoom(profile: Profile, zone: Zone, use: string): string | null {
  const count = itemsIn(profile, zone).length;
  if (zone === 'dock') {
    if (isList(use)) return 'A list needs room: put it on a tab';
    return count >= PROFILE_LIMITS.dock ? `The bottom bar takes ${PROFILE_LIMITS.dock} things` : null;
  }
  return count >= PROFILE_LIMITS.items ? 'This tab is full' : null;
}

const withItems = (profile: Profile, zone: Zone, change: (items: MenuItem[]) => void): Profile => {
  const next = [...itemsIn(profile, zone)];
  change(next);
  if (zone === 'dock') return { ...profile, dock: next };
  return { ...profile, tabs: profile.tabs.map((t) => (t.id === zone.tab ? { ...t, items: next } : t)) };
};

/** Puts `item` before the `at`th thing there, or last. */
export const addItem = (profile: Profile, zone: Zone, item: MenuItem, at = Infinity): Profile =>
  noRoom(profile, zone, item.use) === null ? withItems(profile, zone, (items) => void items.splice(at, 0, item)) : profile;

export function removeItem(profile: Profile, id: string): Profile {
  const found = findItem(profile, id);
  return found ? withItems(profile, found.zone, (items) => void items.splice(found.index, 1)) : profile;
}

/** Moves a thing before what is the `at`th there now, or last; also to another tab or the bar. */
export function moveItem(profile: Profile, id: string, zone: Zone, at = Infinity): Profile {
  const found = findItem(profile, id);
  if (!found) return profile;
  const same = sameZone(found.zone, zone);
  if (!same && noRoom(profile, zone, found.item.use) !== null) return profile;
  // Taken out first, what stood after it is one place further up.
  const to = same && found.index < at ? at - 1 : at;
  if (same && to === found.index) return profile;
  return withItems(removeItem(profile, id), zone, (items) => void items.splice(to, 0, found.item));
}

/** `name` empty gives a thing its own name back. */
export function changeItem(profile: Profile, id: string, change: { width?: MenuItem['width']; name?: string }): Profile {
  const found = findItem(profile, id);
  if (!found) return profile;
  const { name: old, ...rest } = found.item;
  const name = change.name === undefined ? old : change.name.trim().slice(0, PROFILE_LIMITS.name);
  const next: MenuItem = { ...rest, ...(change.width && !isList(rest.use) ? { width: change.width } : {}), ...(name ? { name } : {}) };
  return withItems(profile, found.zone, (items) => void items.splice(found.index, 1, next));
}

export function addTab(profile: Profile): { profile: Profile; tab: ProfileTab } | null {
  if (profile.tabs.length >= PROFILE_LIMITS.tabs) return null;
  const names = new Set(profile.tabs.map((t) => t.name));
  let n = profile.tabs.length + 1;
  while (names.has(`Tab ${n}`)) n++;
  const tab: ProfileTab = { id: freshId(), name: `Tab ${n}`, items: [] };
  return { profile: { ...profile, tabs: [...profile.tabs, tab] }, tab };
}

/** The last tab stays: a menu has one at least. */
export const removeTab = (profile: Profile, id: string): Profile => (profile.tabs.length > 1 ? { ...profile, tabs: profile.tabs.filter((t) => t.id !== id) } : profile);

/** A tab keeps its name where the new one is empty. */
export const renameTab = (profile: Profile, id: string, name: string): Profile => {
  const next = name.trim().slice(0, PROFILE_LIMITS.name);
  return next === '' ? profile : { ...profile, tabs: profile.tabs.map((t) => (t.id === id ? { ...t, name: next } : t)) };
};

/** Moves a tab before what is the `at`th now. */
export function moveTab(profile: Profile, id: string, at: number): Profile {
  const from = profile.tabs.findIndex((t) => t.id === id);
  const to = from < at ? at - 1 : at;
  if (from < 0 || to === from || to < 0 || to >= profile.tabs.length) return profile;
  const tabs = profile.tabs.filter((t) => t.id !== id);
  tabs.splice(to, 0, profile.tabs[from]!);
  return { ...profile, tabs };
}
