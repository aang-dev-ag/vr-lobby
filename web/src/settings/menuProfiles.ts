/**
 * Menus of a player's own, as many as they like, one of which the wrist menu shows in place of the room's (Default).
 * They are kept in this browser's store, so the two players each have theirs. They are made in the menu editor
 * (menuEditor.ts), or written by the player's agent (`menu.document`).
 *
 * Nothing here ever changes Default, which is the room's own menu and no document.
 */
import { browserKeys } from '../store/kept.ts';
import { legacyLayout } from './legacyLayout.ts';
import { blankProfile, copyOf, copyOfDefault, DEFAULT_PROFILE, parseProfile, PROFILE_LIMITS, type Profile, type SettingsPlace } from './menuDocument.ts';

const KEPT = 'vr-lobby.menu.profiles';
const CHOSEN = 'vr-lobby.menu.profile';
const PLACE = 'vr-lobby.menu.settings_place';

/** What a browser that keeps nothing for the page could not store: it holds until the page is left. */
const unkept = new Map<string, string>();

const read = (key: string): string => {
  try {
    return unkept.get(key) ?? browserKeys.getItem(key) ?? '';
  } catch {
    return '';
  }
};

const write = (key: string, value: string): void => {
  try {
    browserKeys.setItem(key, value);
    unkept.delete(key);
  } catch {
    unkept.set(key, value);
  }
};

let last: { text: string; profiles: readonly Profile[] } | null = null;

/** Those of them that can be read; null where nothing is kept yet. */
function readKept(text: string): readonly Profile[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const list = (raw as { profiles?: unknown } | null)?.profiles;
  if (!Array.isArray(list)) return null;
  return list.flatMap((one: unknown) => {
    const parsed = parseProfile(JSON.stringify(one));
    return 'profile' in parsed ? [parsed.profile] : [];
  });
}

/** The player's menus, in the order they were made. The first time there is one, a copy of Default or the menu they built before. */
export function profiles(): readonly Profile[] {
  const text = read(KEPT);
  // Asked for many times a second: read anew only when it changed.
  if (last && last.text === text) return last.profiles;
  const kept = text === '' ? null : readKept(text);
  if (kept) {
    last = { text, profiles: kept };
    return kept;
  }
  const before = legacyLayout();
  const first = before?.profile ?? copyOfDefault('My menu 1');
  if (before?.chosen) write(CHOSEN, first.id);
  return keep([first]);
}

function keep(next: readonly Profile[]): readonly Profile[] {
  const text = JSON.stringify({ version: 1, profiles: next });
  write(KEPT, text);
  last = { text, profiles: next };
  return next;
}

/** The id of the menu on the wrist. */
export function chosenProfile(): string {
  const all = profiles();
  const id = read(CHOSEN);
  return all.some((p) => p.id === id) ? id : DEFAULT_PROFILE;
}

export const chooseProfile = (id: string): void => write(CHOSEN, id);

/** The menu on the wrist; null: Default. */
export const currentProfile = (): Profile | null => findProfile(chosenProfile());

export const findProfile = (id: string): Profile | null => profiles().find((p) => p.id === id) ?? null;

/** Keeps `profile` in place of the one with its id, or as a new one. False when there is no room: for another, or for so much on one. */
export function saveProfile(profile: Profile): boolean {
  const all = profiles();
  // One that is longer could not be read again.
  if (JSON.stringify(profile).length > PROFILE_LIMITS.chars) return false;
  if (all.some((p) => p.id === profile.id)) keep(all.map((p) => (p.id === profile.id ? profile : p)));
  else if (all.length >= PROFILE_LIMITS.profiles) return false;
  else keep([...all, profile]);
  return true;
}

/** Makes and keeps a new one: a copy of the menu `from` (Default has an id too), or with nothing on it. Null when there is no room. */
export function createProfile(from: string | null): Profile | null {
  const name = nextName();
  const source = from === null ? null : findProfile(from);
  const made = source ? copyOf(source, name) : from === DEFAULT_PROFILE ? copyOfDefault(name) : blankProfile(name);
  return saveProfile(made) ? made : null;
}

/** Deletes one; where it was on the wrist, Default is. */
export function deleteProfile(id: string): void {
  if (chosenProfile() === id) chooseProfile(DEFAULT_PROFILE);
  keep(profiles().filter((p) => p.id !== id));
}

/** A name for the next one: the first "My menu" number that is free. */
export function nextName(): string {
  const names = new Set(profiles().map((p) => p.name));
  let n = 1;
  while (names.has(`My menu ${n}`)) n++;
  return `My menu ${n}`;
}

export function settingsPlace(): SettingsPlace {
  const kept = read(PLACE);
  if (kept === 'all' || kept === 'quick') return kept;
  return legacyLayout()?.place ?? 'quick';
}

export const setSettingsPlace = (place: SettingsPlace): void => write(PLACE, place);
