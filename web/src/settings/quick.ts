/** The settings of the config map that the wrist menu's Quick page shows. */
import type { QuickSetting } from '../xr/menu/types.ts';
import type { Registry, SectionId, Setting } from './registry.ts';

/** In the order of their rows: what changes most often first. */
const ORDER: readonly SectionId[] = ['games', 'sound', 'screens'];
const rank = (s: Setting): number => (ORDER.includes(s.section) ? ORDER.indexOf(s.section) : ORDER.length);

export function quickSettings(registry: Registry): QuickSetting[] {
  return registry
    .list()
    .filter((s) => s.quick)
    .sort((a, b) => rank(a) - rank(b))
    .flatMap((s): QuickSetting[] => {
      const at = { key: s.key, label: s.label };
      if (s.kind === 'toggle') return [{ ...at, kind: 'toggle', on: s.get() }];
      if (s.kind === 'choice') return [{ ...at, kind: 'choice', value: s.get(), options: s.options().map(({ value, name }) => ({ value, name })) }];
      return s.kind === 'action' ? [{ key: s.key, label: s.button(), kind: 'action' }] : [];
    });
}
