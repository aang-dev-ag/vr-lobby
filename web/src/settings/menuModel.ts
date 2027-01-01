/**
 * The config menu as data, whatever shows it: the big window (configContent.ts) and the wrist menu's
 * Settings page (wristSettings.ts). Which tabs there are by the player's arrangement, where each setting
 * stands, and what a search finds.
 */
import type { ServicesModel } from '../services/view.ts';
import { arrange, placesOf, type MenuLayout, type MenuTab } from './menuLayout.ts';
import { inMenuOrder, type SectionId, type Setting } from './registry.ts';
import { searchSettings } from './search.ts';

/** The text setting being typed into, or the search field (`SEARCH`). */
export interface Editing {
  key: string;
  value: string;
  selection: readonly [number, number];
}

export interface ConfigModel {
  services: ServicesModel;
  /** How this player has their menu arranged (menuLayout.ts). */
  layout: MenuLayout;
  /** The tab on show (`MenuTab.id`); one that is not there shows the first. */
  section: string;
  /** The sub-tab on show in a tab that has them (`Setting.sub`); one that is not there shows the first. */
  sub?: string;
  settings: readonly Setting[];
  editing: Editing | null;
  /** Why the last change was not made. */
  problem: string;
  /** What is searched for; empty shows the section. */
  query: string;
  /** What is being done by itself, or waited for, so that a changed setting holds. */
  note: string;
}

/** A tab as it is shown: its sub-tabs, the one picked, and the groups of that one with those that are on none. */
export interface TabShown {
  /** Empty where the tab has no sub-tabs. */
  subs: string[];
  sub: string | null;
  groups: MenuTab['groups'];
}

/** `wanted`: the sub-tab to show; one that is not there shows the first. */
export function tabShown(tab: MenuTab, wanted: string | undefined): TabShown {
  const subs = [...new Set(tab.groups.flatMap(([, settings]) => settings.flatMap((s) => (s.sub === undefined ? [] : [s.sub]))))];
  // One sub-tab alone is no choice: the tab is shown whole.
  if (subs.length < 2) return { subs: [], sub: null, groups: tab.groups };
  const sub = wanted !== undefined && subs.includes(wanted) ? wanted : subs[0]!;
  const of = (mine: boolean): MenuTab['groups'] =>
    tab.groups.map(([group, settings]): MenuTab['groups'][number] => [group, settings.filter((s) => (mine ? s.sub === sub : s.sub === undefined))]).filter(([, settings]) => settings.length > 0);
  // What is the sub-tab's own comes first, then what stands on every one of them.
  return { subs, sub, groups: [...of(true), ...of(false)] };
}

/**
 * The menu as the player has it arranged: its tabs, the one on show with what of it is shown, and the one the
 * services are listed on.
 */
export function menuOf(model: ConfigModel): { tabs: MenuTab[]; tab: MenuTab; services: MenuTab; shown: TabShown } {
  const tabs = arrange(model.settings, model.layout);
  const tab = tabs.find((one) => one.id === model.section) ?? tabs[0]!;
  // The services have pages of their own, listed at the end of Setup, or of the last tab where there is no Setup.
  return { tabs, tab, services: tabs.find((one) => one.id === 'setup') ?? tabs.at(-1)!, shown: tabShown(tab, model.sub) };
}

/** The settings a search goes through: all that the menu shows, with the words they are found by. */
function searched(model: ConfigModel) {
  const names = new Map(model.services.list.map((service) => [service.ref, service.name]));
  const menu = menuOf(model);
  // Where each stands: its tab and group. Those at hand are found where they are at home.
  const places = placesOf(menu.tabs);
  const placeOf = (s: Setting): { tab: MenuTab; group: string } => places.get(s) ?? (s.beside !== undefined ? places.get(model.settings.find((other) => other.key === s.beside)!) : undefined) ?? { tab: menu.services, group: s.group };
  // In the order of the menu. The room's own order also has what stands on a service's page in its place.
  const all = model.layout.tabs ? [...new Set([...places.keys(), ...inMenuOrder(model.settings)])] : inMenuOrder(model.settings);
  return all
    .filter((s) => !s.hidden && !s.listed)
    .map((setting) => {
      const { tab, group } = placeOf(setting);
      return {
        setting,
        key: setting.key,
        label: setting.label,
        help: setting.help,
        group,
        section: tab.words,
        keywords: setting.keywords,
        options: setting.kind === 'choice' ? setting.options().map((o) => o.name) : undefined,
        // Where it is: its tab and group, or the service whose page it is on.
        where: `${tab.label} › ${(setting.service && names.get(setting.service)) || group}`,
      };
    });
}

/** What a search found, the best first: each a row to change it there and then, under where it is in the menu. */
export function found(model: ConfigModel): Array<{ setting: Setting; where: string }> {
  return searchSettings(searched(model), model.query);
}

/** The sections the settings on show are of, for what is only looked for while it is shown (the games folder). */
export function sectionsShown(model: ConfigModel): SectionId[] {
  if (model.query.trim() !== '') return [];
  return [...new Set(menuOf(model).shown.groups.flatMap(([, settings]) => settings.map((s) => s.section)))];
}
