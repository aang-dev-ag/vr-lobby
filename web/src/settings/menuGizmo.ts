/** What the gizmo of the pulled-off wrist menu offers: which menu is on the wrist, a pencil beside each to edit it, and a new one. */
import type { ThingOption } from '../ui/thingOption.ts';
import { DEFAULT_PROFILE, PROFILE_LIMITS } from './menuDocument.ts';
import { chooseProfile, chosenProfile, createProfile, profiles } from './menuProfiles.ts';

export interface MenuGizmoDeps {
  /** Opens the editor on the menu with this id. */
  edit: (id: string) => void;
  /** Another menu is on the wrist. */
  changed: () => void;
}

export function menuOptions({ edit, changed }: MenuGizmoDeps): ThingOption[] {
  const own = profiles();
  const chosen = chosenProfile();
  const pick = (id: string, name: string): Extract<ThingOption, { kind: 'button' }> => ({
    kind: 'button',
    id: `menu:${id}`,
    label: name,
    on: id === chosen,
    press() {
      chooseProfile(id);
      changed();
    },
  });
  const from = (id: string, label: string, source: string | null): ThingOption => ({
    kind: 'button',
    id,
    label,
    closes: true,
    press() {
      const made = createProfile(source);
      if (made) edit(made.id);
    },
  });
  return [
    { kind: 'note', id: 'menus', label: 'Menu on your wrist' },
    pick(DEFAULT_PROFILE, 'Default'),
    ...own.flatMap(({ id, name }): ThingOption[] => [
      { ...pick(id, name), row: `menu:${id}` },
      { kind: 'button', id: `edit:${id}`, label: `Edit ${name}`, icon: 'pencil', row: `menu:${id}`, closes: true, press: () => edit(id) },
    ]),
    ...(own.length < PROFILE_LIMITS.profiles
      ? [
          {
            kind: 'menu' as const,
            id: 'new-menu',
            label: '+ New menu',
            options: [from('blank', 'Start new', null), { kind: 'note' as const, id: 'copy', label: 'Or copy one you have' }, from('copy:default', 'Default', DEFAULT_PROFILE), ...own.map((p) => from(`copy:${p.id}`, p.name, p.id))],
          },
        ]
      : []),
  ];
}
