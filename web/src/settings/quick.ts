/** The settings of the config map that the wrist menu's Home page shows. */
import type { QuickSetting } from '../xr/menu/types.ts';
import { atHand, type MenuLayout } from './menuLayout.ts';
import type { Registry } from './registry.ts';

/** Those at hand in the player's arrangement; none where their settings are in one place, the window. */
export function quickSettings(registry: Registry, layout: MenuLayout): QuickSetting[] {
  if (layout.wrist === 'button') return [];
  return atHand(registry.list(), layout).flatMap((s): QuickSetting[] => {
    const at = { key: s.key, label: s.label };
    if (s.kind === 'toggle') return [{ ...at, kind: 'toggle', on: s.get() }];
    if (s.kind === 'choice') return [{ ...at, kind: 'choice', value: s.get(), options: s.options().map(({ value, name }) => ({ value, name })) }];
    return s.kind === 'action' ? [{ key: s.key, label: s.button(), kind: 'action' }] : [];
  });
}
