/** The steps of the menu editor over a menu (menuProfiles.ts). Each gives a new one; one that changes nothing gives the same back. */
import { freshId, isList, placesIn, PROFILE_LIMITS, type MenuItem, type Place, type Profile, type ProfileTab } from './menuDocument.ts';

/** Where things stand: on a tab or a sub tab, by its id, or in the bar at the bottom. The id of a tab with sub tabs means its first. */
export type Zone = { tab: string } | 'dock';

export const sameZone = (a: Zone, b: Zone): boolean => (a === 'dock' || b === 'dock' ? a === b : a.tab === b.tab);

/** Everywhere things can stand but the bar. */
export const allPlaces = (profile: Profile): readonly Place[] => profile.tabs.flatMap(placesIn);

const placeAt = (profile: Profile, id: string): Place | undefined => {
  const tab = profile.tabs.find((t) => t.id === id);
  return tab ? placesIn(tab)[0] : allPlaces(profile).find((p) => p.id === id);
};

/** The tab that `id` is, or is a sub tab of. */
export const tabWith = (profile: Profile, id: string): ProfileTab | undefined => profile.tabs.find((t) => t.id === id || t.tabs?.some((s) => s.id === id));

/** What is called `id`, a tab or a sub tab. */
export const findTab = (profile: Profile, id: string): Place | undefined => profile.tabs.find((t) => t.id === id) ?? allPlaces(profile).find((p) => p.id === id);

const resolved = (profile: Profile, zone: Zone): Zone => (zone === 'dock' ? zone : { tab: placeAt(profile, zone.tab)?.id ?? zone.tab });

export const itemsIn = (profile: Profile, zone: Zone): readonly MenuItem[] => (zone === 'dock' ? profile.dock : (placeAt(profile, zone.tab)?.items ?? []));

export function findItem(profile: Profile, id: string): { item: MenuItem; zone: Zone; index: number } | null {
  const zones: Zone[] = [...allPlaces(profile).map((t) => ({ tab: t.id })), 'dock'];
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
  return count >= PROFILE_LIMITS.items ? 'There is no more room on that tab' : null;
}

/** With the tab or sub tab called `id` changed. */
const withPlace = (profile: Profile, id: string | undefined, change: (place: Place) => Place): Profile => ({
  ...profile,
  tabs: profile.tabs.map((t) => (t.id === id ? { ...t, ...change(t) } : t.tabs?.some((s) => s.id === id) ? { ...t, tabs: t.tabs.map((s) => (s.id === id ? change(s) : s)) } : t)),
});

const withItems = (profile: Profile, zone: Zone, change: (items: MenuItem[]) => void): Profile => {
  const next = [...itemsIn(profile, zone)];
  change(next);
  if (zone === 'dock') return { ...profile, dock: next };
  return withPlace(profile, placeAt(profile, zone.tab)?.id, (place) => ({ ...place, items: next }));
};

/** Puts `item` before the `at`th thing there, or last. */
export const addItem = (profile: Profile, zone: Zone, item: MenuItem, at = Infinity): Profile =>
  noRoom(profile, zone, item.use) === null ? withItems(profile, zone, (items) => void items.splice(at, 0, item)) : profile;

export function removeItem(profile: Profile, id: string): Profile {
  const found = findItem(profile, id);
  return found ? withItems(profile, found.zone, (items) => void items.splice(found.index, 1)) : profile;
}

/** Moves a thing before what is the `at`th there now, or last; also to another tab or the bar. */
export function moveItem(profile: Profile, id: string, where: Zone, at = Infinity): Profile {
  const zone = resolved(profile, where);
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
export function changeItem(profile: Profile, id: string, change: { width?: MenuItem['width']; name?: string; tall?: boolean }): Profile {
  const found = findItem(profile, id);
  if (!found) return profile;
  const { name: old, tall: high, ...rest } = found.item;
  const name = change.name === undefined ? old : change.name.trim().slice(0, PROFILE_LIMITS.name);
  const next: MenuItem = { ...rest, ...(change.width && !isList(rest.use) ? { width: change.width } : {}), ...(name ? { name } : {}), ...((change.tall ?? high) ? { tall: true as const } : {}) };
  return withItems(profile, found.zone, (items) => void items.splice(found.index, 1, next));
}

/** The first "Tab" or "Sub" number that is free, from `n` on. */
function freeName(word: string, n: number, taken: readonly Place[]): string {
  const names = new Set(taken.map((t) => t.name));
  while (names.has(`${word} ${n}`)) n++;
  return `${word} ${n}`;
}

export function addTab(profile: Profile): { profile: Profile; tab: Place } | null {
  if (profile.tabs.length >= PROFILE_LIMITS.tabs) return null;
  const tab: ProfileTab = { id: freshId(), name: freeName('Tab', profile.tabs.length + 1, profile.tabs), items: [] };
  return { profile: { ...profile, tabs: [...profile.tabs, tab] }, tab };
}

const withTab = (profile: Profile, next: ProfileTab): Profile => ({ ...profile, tabs: profile.tabs.map((t) => (t.id === next.id ? next : t)) });

/** The tab with `subs` in it, or with what was on `rest` where there are none. */
const holding = (tab: ProfileTab, subs: readonly Place[], rest: readonly MenuItem[] = []): ProfileTab => ({ id: tab.id, name: tab.name, items: subs.length > 0 ? [] : rest, ...(subs.length > 0 ? { tabs: subs } : {}) });

/** The sub tabs of a tab. Where it has none yet, what is on it becomes the first. */
const subsOf = (tab: ProfileTab): readonly Place[] => tab.tabs ?? (tab.items.length > 0 ? [{ id: freshId(), name: 'Sub 1', items: tab.items }] : []);

/** Gives the tab `id` one more sub tab. */
export function addSubTab(profile: Profile, id: string): { profile: Profile; tab: Place } | null {
  const tab = profile.tabs.find((t) => t.id === id);
  const subs = tab ? subsOf(tab) : [];
  if (!tab || subs.length >= PROFILE_LIMITS.subTabs) return null;
  const made: Place = { id: freshId(), name: freeName('Sub', subs.length + 1, subs), items: [] };
  return { profile: withTab(profile, holding(tab, [...subs, made])), tab: made };
}

/** Takes a tab away with what is on it; the last one stays, as a menu has one at least. Without its last sub tab a tab keeps what was on that. */
export function removeTab(profile: Profile, id: string): Profile {
  const tab = tabWith(profile, id);
  if (!tab) return profile;
  if (tab.id === id) return profile.tabs.length > 1 ? { ...profile, tabs: profile.tabs.filter((t) => t.id !== id) } : profile;
  return withTab(profile, holding(tab, placesIn(tab).filter((s) => s.id !== id), findTab(profile, id)?.items));
}

/** A tab keeps its name where the new one is empty. */
export const renameTab = (profile: Profile, id: string, name: string): Profile => {
  const next = name.trim().slice(0, PROFILE_LIMITS.name);
  return next === '' ? profile : withPlace(profile, id, (t) => ({ ...t, name: next }));
};

/** `all` with the one called `id` before what is the `at`th now; null where that changes nothing. */
function reordered<T extends Place>(all: readonly T[], id: string, at: number): T[] | null {
  const from = all.findIndex((t) => t.id === id);
  const to = from < at ? at - 1 : at;
  if (from < 0 || to === from || to < 0 || to >= all.length) return null;
  const next = all.filter((t) => t.id !== id);
  next.splice(to, 0, all[from]!);
  return next;
}

/** Moves a tab before what is the `at`th now, or a sub tab among those beside it. */
export function moveTab(profile: Profile, id: string, at: number): Profile {
  const tab = tabWith(profile, id);
  if (!tab) return profile;
  if (tab.id === id) {
    const tabs = reordered(profile.tabs, id, at);
    return tabs ? { ...profile, tabs } : profile;
  }
  const tabs = reordered(placesIn(tab), id, at);
  return tabs ? withTab(profile, holding(tab, tabs)) : profile;
}

/** Why a tab or sub tab cannot go into the tab `into`, or null. */
export function noNest(profile: Profile, id: string, into: string): string | null {
  const target = profile.tabs.find((t) => t.id === into);
  if (!target || into === id) return 'It cannot go in there';
  if (profile.tabs.find((t) => t.id === id)?.tabs) return 'It has sub tabs of its own, so it cannot be one';
  return subsOf(target).length >= PROFILE_LIMITS.subTabs ? `A tab takes ${PROFILE_LIMITS.subTabs} sub tabs` : null;
}

/** Makes a tab, or a sub tab of another, the last sub tab of the tab `into`. */
export function nestTab(profile: Profile, id: string, into: string): Profile {
  const moved = findTab(profile, id);
  const from = tabWith(profile, id);
  if (!moved || !from || from.id === into || noNest(profile, id, into) !== null) return profile;
  const without = from.id === id ? { ...profile, tabs: profile.tabs.filter((t) => t.id !== id) } : withTab(profile, holding(from, placesIn(from).filter((s) => s.id !== id)));
  const target = without.tabs.find((t) => t.id === into)!;
  return withTab(without, holding(target, [...subsOf(target), { id: moved.id, name: moved.name, items: moved.items }]));
}

/** Makes a sub tab a tab of its own, after the one it was in. */
export function liftTab(profile: Profile, id: string): Profile {
  const from = tabWith(profile, id);
  const moved = findTab(profile, id);
  if (!from || !moved || from.id === id || profile.tabs.length >= PROFILE_LIMITS.tabs) return profile;
  const rest = holding(from, placesIn(from).filter((s) => s.id !== id));
  return { ...profile, tabs: profile.tabs.flatMap((t) => (t.id === from.id ? [rest, moved] : [t])) };
}
