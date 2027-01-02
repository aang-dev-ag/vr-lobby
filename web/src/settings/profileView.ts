/** A menu of the player's own (menuDocument.ts) with the settings that are on it as they stand now, for the wrist menu and the editor to draw. */
import type { OwnMenu, OwnPart, SettingRow } from '../xr/menu/types.ts';
import { isList, isPart, opensOf, PARTS, type MenuItem, type PartUse, type Place, type Profile } from './menuDocument.ts';
import { named, wholeTab } from './menuLayout.ts';
import type { ConfigModel } from './menuModel.ts';
import { sectionLabel, type Setting } from './registry.ts';
import { rowOf } from './wristSettings.ts';

/** The lists that have a name of their own; another is called by its group or tab. */
export const LISTS: Readonly<Record<string, string>> = {
  'games.saved.*': 'All your games',
  'screens.show.*': 'All your screens',
  'sound.thing.*': 'Every volume',
};

/** What a thing is called where its player gave it no name. */
export function useLabel(use: string, settings: readonly Setting[]): string {
  if (isPart(use)) return PARTS[use].name;
  if (Object.hasOwn(LISTS, use)) return LISTS[use]!;
  const whole = wholeTab(use);
  if (whole !== null) return `All of ${sectionLabel(whole)}`;
  if (use.startsWith('@')) return use.slice(use.indexOf('/') + 1);
  return settings.find((s) => s.key === use)?.label ?? use;
}

const placed = ({ id, width, tall }: MenuItem) => ({ id, width, ...(tall ? { tall } : {}) });

function partOf(item: MenuItem & { use: PartUse }, label: string, setup: ConfigModel['setup']): OwnPart {
  const at = placed(item);
  switch (item.use) {
    case 'part:heading':
      return { ...at, kind: 'heading', text: label };
    case 'part:space':
      return { ...at, kind: 'space' };
    case 'part:mic':
      return { ...at, kind: 'mic' };
    case 'part:talk':
      return { ...at, kind: 'talk' };
    case 'part:settings':
      return { ...at, kind: 'settings', label };
    case 'part:find':
      return { ...at, kind: 'find', label };
    case 'part:agent':
      return { ...at, kind: 'page', page: 'agent', label };
    case 'part:clipboard':
      return { ...at, kind: 'page', page: 'clipboard', label };
    case 'part:status':
      return { ...at, kind: 'page', page: 'status', label, about: PARTS[item.use].about };
    case 'part:setup':
      return { ...at, kind: 'open', section: 'setup', label, about: setup?.line ?? '', calls: setup?.calls ?? false };
    default:
      return { ...at, kind: 'open', section: opensOf(item.use)!, label, about: PARTS[item.use].about, calls: false };
  }
}

const isPartItem = (item: MenuItem): item is MenuItem & { use: PartUse } => isPart(item.use);

/** In a list every name is under the list's: "Run Darts" is Darts there. */
const short = (row: SettingRow): SettingRow => (row.kind === 'heading' ? row : { ...row, label: row.label.replace(/^(Run|Show|Volume:) /, '') });

/** The settings of a list. Those of several sub-tabs, as the folders of what is kept, stand under the name of theirs. */
function listRows(settings: readonly Setting[], model: ConfigModel): SettingRow[] {
  const subs = new Set(settings.map((s) => s.sub));
  if (subs.size < 2) return settings.map((s) => short(rowOf(s, model)));
  return [...subs].flatMap((sub) => [{ kind: 'heading' as const, text: sub ?? 'Others' }, ...settings.filter((s) => s.sub === sub).map((s) => short(rowOf(s, model)))]);
}

export function profileView(profile: Profile, model: ConfigModel): OwnMenu {
  const { settings } = model;
  // A thing that stands twice on a menu is looked up once.
  const byKey = new Map(settings.map((s) => [s.key, s]));
  const show = (item: MenuItem): OwnPart => {
    const label = item.name ?? useLabel(item.use, settings);
    if (isPartItem(item)) return partOf(item, label, model.setup);
    const at = placed(item);
    if (isList(item.use)) return { ...at, kind: 'list', label, rows: listRows(named(settings, item.use), model) };
    const setting = byKey.get(item.use);
    if (!setting || setting.hidden) return { ...at, kind: 'missing', label };
    return { ...at, kind: 'setting', row: { ...rowOf(setting, model), label } as SettingRow };
  };
  const place = ({ id, name, items }: Place) => ({ id, label: name, parts: items.map(show) });
  return {
    tabs: profile.tabs.map((tab) => ({ ...place(tab), ...(tab.tabs ? { tabs: tab.tabs.map(place) } : {}) })),
    dock: profile.dock.map(show),
    problem: model.problem || model.note,
  };
}
