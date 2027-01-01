/**
 * The arrangement a player made with the menu builder of 2026-12-31 (the Layout tab), read once into a menu of their
 * own (menuProfiles.ts) so that what they built is not lost. What is kept of it is left as it is.
 */
import { browserKeys } from '../store/kept.ts';
import { freshId, isList, item, PROFILE_LIMITS, type MenuItem, type Profile, type ProfileTab, type SettingsPlace } from './menuDocument.ts';

interface OldLayout {
  wrist?: unknown;
  home?: unknown;
  tabs?: unknown;
}

/** The ready-made look that had pages of its own. */
const SHORT: OldLayout = {
  wrist: 'all',
  tabs: [
    { label: 'Everyday', groups: ['@sound/Your voice', '@sound/What you hear', '@screens/Show in the room', '@moving/Where you are', '@moving/Comfort'].map((key) => ({ label: '', keys: [key] })) },
    { label: 'Things', groups: [{ label: '', keys: ['@games/*'] }, { label: '', keys: ['@personas/*'] }] },
  ],
};

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string' && k.length <= PROFILE_LIMITS.use) : []);
const records = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter((o): o is Record<string, unknown> => typeof o === 'object' && o !== null) : []);
const label = (v: unknown, otherwise: string): string => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, PROFILE_LIMITS.name) : otherwise);

/** The tab that held the menu builder is gone. */
const known = (key: string): boolean => !key.startsWith('@layout/') && !key.startsWith('layout.') && !key.startsWith('menu.');

function tabOf(raw: Record<string, unknown>): ProfileTab {
  const items = records(raw.groups).flatMap((group): MenuItem[] => {
    const keys = strings(group.keys).filter(known);
    // A list says its own name.
    const named = keys.length > 0 && !keys.every(isList) && typeof group.label === 'string' && group.label !== '' && group.label !== raw.label;
    return [...(named ? [item('part:heading', 'full', label(group.label, 'Heading'))] : []), ...keys.map((key) => item(key))];
  });
  return { id: freshId(), name: label(raw.label, 'Tab'), items: items.slice(0, PROFILE_LIMITS.items) };
}

function profileOf(old: OldLayout): Profile {
  const home = old.home === undefined ? ['sound.friend_volume', 'screens.mouse_control', 'screens.show.*', 'comfort.recentre'] : strings(old.home).filter(known);
  const first: ProfileTab = { id: freshId(), name: 'Home', items: [item('part:settings', 'half'), item('part:find', 'half'), ...home.map((key) => item(key))].slice(0, PROFILE_LIMITS.items) };
  const rest: ProfileTab[] = [
    { id: freshId(), name: 'Personas', items: [item('part:agent')] },
    { id: freshId(), name: 'Clipboard', items: [item('part:clipboard')] },
  ];
  // What no longer fits is under All settings, as everything is.
  const own = records(old.tabs).slice(0, PROFILE_LIMITS.tabs - 1 - rest.length).map(tabOf);
  return { id: freshId(), name: 'My menu 1', tabs: [first, ...own, ...rest], dock: [item('part:mic', 'half'), item('part:talk')] };
}

const read = (key: string): string => {
  try {
    return browserKeys.getItem(key) ?? '';
  } catch {
    return '';
  }
};

/** What the player had: where their settings opened, and their own menu where they had one. Null for one who never chose. */
export function legacyLayout(): { place: SettingsPlace; profile: Profile | null; chosen: boolean } | null {
  const chosen = read('vr-lobby.menu.arrangement');
  let mine: OldLayout | null = null;
  try {
    const raw: unknown = JSON.parse(read('vr-lobby.menu.document') || 'null');
    if (typeof raw === 'object' && raw !== null) mine = raw;
  } catch {
    // What cannot be read was not used before either.
  }
  if (chosen === '' && !mine) return null;
  const all = (wrist: unknown): SettingsPlace => (wrist === 'all' || wrist === 'button' ? 'all' : 'quick');
  if (chosen === 'mine' && mine) return { place: all(mine.wrist), profile: profileOf(mine), chosen: true };
  if (chosen === 'short') return { place: 'all', profile: profileOf(SHORT), chosen: true };
  return { place: chosen === 'one' ? 'all' : 'quick', profile: mine ? profileOf(mine) : null, chosen: false };
}
