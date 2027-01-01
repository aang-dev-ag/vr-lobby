/** Your menu: which menu is on this player's wrist, where all settings open, and the way into the menu editor (menuEditor.ts). */
import { PARTS, parseProfile, PROFILE_LIMITS, DEFAULT_PROFILE, type SettingsPlace } from '../menuDocument.ts';
import { chooseProfile, chosenProfile, currentProfile, profiles, saveProfile, setSettingsPlace, settingsPlace } from '../menuProfiles.ts';
import type { Setting } from '../registry.ts';

/** What an agent that writes a player's menu is told, with the setting. */
const FORMAT =
  'JSON on one line: {"name":"…","tabs":[{"name":"…","items":[…]}],"dock":[…]}. An item is {"use":"…","width":"full"|"half"|"third","name":"…"} (width and name optional), or only its "use". ' +
  `"use": a setting's key; "games.saved.*" for all that begin so; "@sound/Your voice" or "@sound/*" for a group or a whole tab of the settings; or ${Object.keys(PARTS).join(', ')}. ` +
  `A tab can have up to ${PROFILE_LIMITS.subTabs} sub tabs in place of "items": {"name":"…","tabs":[{"name":"…","items":[…]}]}, one level deep. ` +
  `"dock" (optional) is the bar at the bottom of every tab, at most ${PROFILE_LIMITS.dock} items. ` +
  'Setting it changes the menu that is on the wrist, or makes a new one where that is Default, which never changes. The player edits the same menu in the menu editor.';

/** `edit`: opens the editor in front of the player. */
export function yourMenuSettings(edit: () => void): Setting[] {
  const at = (key: string, label: string, keywords: string, help: string) => ({ key, section: 'room' as const, group: 'Your menu', label, keywords, help });
  return [
    {
      ...at('menu.profile', 'Menu on your wrist', 'profile preset layout arrangement wrist default my own custom switch style', 'Yours alone: your friend has their own'),
      kind: 'choice',
      options: () => [{ value: DEFAULT_PROFILE, name: 'Default' }, ...profiles().map(({ id, name }) => ({ value: id, name }))],
      get: chosenProfile,
      set: chooseProfile,
    },
    { ...at('menu.edit', 'Edit your menu', 'editor builder arrange customize customise organize organise tabs buttons build my own layout rename move', 'Tabs, buttons and sliders as you want them'), kind: 'action', button: () => 'Open the editor', run: edit },
    {
      ...at('layout.wrist', 'Where all settings open', 'window wrist one place separate', 'In the wrist menu itself, or in a window in front of you'),
      kind: 'choice',
      options: () => [{ value: 'all', name: 'In the wrist menu' }, { value: 'quick', name: 'In a window' }],
      get: settingsPlace,
      set: (place) => setSettingsPlace(place as SettingsPlace),
    },
    {
      ...at('menu.document', 'The menu on your wrist, as a document', '', FORMAT),
      // Written by the player's agent as they tell it; the player has the editor.
      hidden: true,
      kind: 'text',
      max: PROFILE_LIMITS.chars,
      check(text) {
        const parsed = parseProfile(text);
        if ('error' in parsed) return parsed.error;
        return currentProfile() === null && profiles().length >= PROFILE_LIMITS.profiles ? `there are ${PROFILE_LIMITS.profiles} menus already: the player has to delete one` : null;
      },
      get: () => {
        const now = currentProfile();
        return now ? JSON.stringify(now) : '';
      },
      set(text) {
        const parsed = parseProfile(text);
        if ('error' in parsed) return;
        const now = currentProfile();
        // The one on the wrist stays that one, whatever id was written.
        const next = now ? { ...parsed.profile, id: now.id } : parsed.profile;
        if (saveProfile(next)) chooseProfile(next.id);
      },
    },
  ];
}
