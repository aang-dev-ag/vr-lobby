/** The screens in the room: which are shown, who sees them, and whether the pointer drives them. */
import type { ScreenMenu } from '../../xr/menu/types.ts';
import type { Setting } from '../registry.ts';

export interface ScreensAccess {
  forwarded: { menu: () => ScreenMenu; toggleMouse: () => void; toggleSource: (id: string) => void };
  screens: { readonly all: ReadonlyArray<{ id: string; label?: string | undefined }>; prefs: (id: string) => { shared: boolean } };
  screenControls: { control: (id: string, what: 'share') => void };
}

export function screenSettings(page: ScreensAccess): Setting[] {
  const menu = page.forwarded.menu();
  const at = (key: string, group: string, label: string, help?: string) => ({ key: `screens.${key}`, section: 'screens' as const, group, label, ...(help ? { help } : {}) });
  return [
    {
      ...at('mouse_control', 'Control', 'Mouse control', 'Your pointer drives the computer behind a forwarded screen'),
      quick: true,
      kind: 'toggle',
      get: () => page.forwarded.menu().mouse,
      set: () => page.forwarded.toggleMouse(),
      confirm: (to) => (to === 'on' ? 'Pointing at a screen then moves your computer’s mouse' : null),
    },
    ...menu.sources.map(
      (source): Setting => ({
        ...at(`show.${source.id}`, 'Screens of your computer', source.label, 'From your lobby bridge'),
        quick: true,
        kind: 'toggle',
        get: () => page.forwarded.menu().sources.some((s) => s.id === source.id && s.state !== 'off'),
        set: () => page.forwarded.toggleSource(source.id),
        confirm: (to) => (to === 'on' ? `It puts “${source.label}” in the room, where your friend sees it` : null),
      }),
    ),
    ...page.screens.all.map(({ id, label }): Setting => {
      const name = label || 'Your screen';
      return {
        ...at(`shared.${id}`, 'Who sees your screens', name, 'Your friend sees it'),
        kind: 'toggle',
        get: () => page.screens.prefs(id).shared,
        set: () => page.screenControls.control(id, 'share'),
        confirm: (to) => (to === 'on' ? `It shows “${name}” to your friend` : null),
      };
    }),
  ];
}
