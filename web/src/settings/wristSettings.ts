/**
 * The whole config menu as the wrist menu shows it (xr/menu/settingsPage.ts), for a player who has their
 * settings in one place (menuLayout.ts `wrist: 'all'`): the tabs as pages of the same menu, the settings
 * at hand before them, and what a search found. Plain data, so that the wrist menu needs none of this code.
 */
import type { SettingRow, SettingsMenu } from '../xr/menu/types.ts';
import { atHand, HOME_TAB } from './menuLayout.ts';
import { found, menuOf, type ConfigModel } from './menuModel.ts';
import { readSetting, type Setting } from './registry.ts';
import { SEARCH } from './search.ts';

/** A number a step further, as text, or null where the setting ends. */
function stepped(setting: Extract<Setting, { kind: 'number' }>, by: number): string | null {
  const next = Number((setting.get() + by * setting.step).toFixed(6));
  return next < setting.min || next > setting.max ? null : String(next);
}

const besideOf = (setting: Setting, model: ConfigModel): Setting[] => model.settings.filter((other) => other.beside === setting.key && !other.hidden);

/** One setting as a row. `note`: where it is in the menu, for one that a search found. */
export function rowOf(setting: Setting, model: ConfigModel, note?: string): SettingRow {
  const at = { key: setting.key, label: setting.label, ...(note ? { note } : {}) };
  switch (setting.kind) {
    case 'toggle':
      return { ...at, kind: 'toggle', on: setting.get(), ...(setting.says ? { says: setting.says() } : {}) };
    case 'choice':
      return { ...at, kind: 'choice', value: setting.get(), options: setting.options().map(({ value, name }) => ({ value, name })) };
    case 'number':
      return { ...at, kind: 'number', shown: `${setting.get()} ${setting.unit}`, down: stepped(setting, -1), up: stepped(setting, 1), range: { value: setting.get(), min: setting.min, max: setting.max, step: setting.step } };
    case 'text': {
      const editing = model.editing?.key === setting.key ? model.editing : null;
      const value = editing ? editing.value : readSetting(setting);
      return { ...at, kind: 'text', value: editing && setting.secret ? '•'.repeat(value.length) : value, typing: editing !== null };
    }
    case 'action':
      return { ...at, kind: 'action', button: setting.button(), ...(setting.twice ? { twice: true as const } : {}) };
    default: {
      const side = besideOf(setting, model).flatMap((s) => (s.kind === 'action' ? [{ key: s.key, label: s.button() }] : []));
      return { kind: 'info', label: setting.label, value: setting.get(), ...(side.length > 0 ? { side } : {}) };
    }
  }
}

/** A setting and the actions that stand beside it in the window: here each has a row, but for a line that is only read, which has them as buttons at its right. */
const withBeside = (setting: Setting, model: ConfigModel): Setting[] => (setting.kind === 'info' ? [setting] : [setting, ...besideOf(setting, model)]);

/** `tab`: the tab whose page is shown; null shows the first page, with the tabs and the settings at hand. */
export function wristSettings(model: ConfigModel, tab: string | null): SettingsMenu {
  const menu = menuOf({ ...model, section: tab ?? '' });
  const searching = model.editing?.key === SEARCH;
  // Those at hand are on the first page itself, so the window's tab for them is not one here.
  const base = { tabs: menu.tabs.filter((t) => t.id !== HOME_TAB).map(({ id, label }) => ({ id, label })), query: model.query, searching, problem: model.problem || model.note };
  if (searching || model.query.trim() !== '') {
    const rows = model.query.trim() === '' ? [] : found(model).map(({ setting, where }) => rowOf(setting, model, where));
    return { ...base, tab: null, rows };
  }
  if (tab === null) return { ...base, tab: null, rows: atHand(model.settings).map((s) => rowOf(s, model)) };
  const rows: SettingRow[] = [];
  const { subs, sub: picked } = menu.shown;
  for (const [group, settings] of menu.shown.groups) {
    // The sub-tab says it already.
    if (group !== picked) rows.push({ kind: 'heading', text: group });
    for (const setting of settings) for (const s of withBeside(setting, model)) rows.push(rowOf(s, model));
  }
  if (menu.tab === menu.services) {
    // What the window has on a page for each service stands here under the service's name.
    const names = new Map(model.services.list.map((service) => [service.ref, service.name]));
    const of = new Map<string, Setting[]>();
    for (const s of model.settings) if (s.service !== undefined && !s.hidden) of.set(s.service, [...(of.get(s.service) ?? []), s]);
    for (const [ref, settings] of of) {
      rows.push({ kind: 'heading', text: names.get(ref) ?? settings[0]!.group });
      for (const s of settings) rows.push(rowOf(s, model));
    }
  }
  return { ...base, tab: { id: menu.tab.id, label: menu.tab.label }, ...(picked !== null ? { subs, sub: picked } : {}), rows };
}
