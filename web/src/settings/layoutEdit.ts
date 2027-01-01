/**
 * Building one's own menu: a player's arrangement (menuLayout.ts) as the menu builder works on it. The pages
 * with what is on each as a plain list, and the steps of the builder over that list: add, take off, move.
 * Every step gives a new draft; `layoutOf` makes the document of it. Pure, so that the builder (sections/layout.ts)
 * only shows it and an agent's document is edited the same way.
 */
import { atHand, LAYOUT_SECTION, wholeTab, type LayoutGroup, type MenuLayout } from './menuLayout.ts';
import { GROUPS, sectionLabel, SECTIONS, type SectionId, type Setting } from './registry.ts';

/**
 * One thing on a page. `ref`: a group of the room's menu (`@sound/Your voice`) or a whole tab of it (`@sound/*`),
 * which stays as the room has it. `key`: one setting, under the heading `group`.
 */
export type Item = { ref: string } | { key: string; group: string };

export interface Page {
  label: string;
  items: Item[];
}

export interface Draft {
  wrist: MenuLayout['wrist'];
  /** The settings at hand, by key. */
  home: string[];
  pages: Page[];
}

/** The settings at hand, or a page by its place. */
export type Target = 'home' | number;

/** The tabs of the room's menu that a player arranges: all but the builder's own. */
export const ROOM_TABS = SECTIONS.filter((section) => section.id !== LAYOUT_SECTION);

const isRef = (group: LayoutGroup): boolean => group.keys.length === 1 && group.keys[0]!.startsWith('@');

/** The arrangement as a draft. One without tabs of its own has the room's, each whole. */
export function draftOf(layout: MenuLayout, settings: readonly Setting[]): Draft {
  const pages: Page[] = layout.tabs
    ? layout.tabs.map((tab) => ({ label: tab.label, items: tab.groups.flatMap((group): Item[] => (isRef(group) ? [{ ref: group.keys[0]! }] : group.keys.map((key) => ({ key, group: group.label })))) }))
    : ROOM_TABS.map(({ id, label }) => ({ label, items: [{ ref: `@${id}/*` }] }));
  return { wrist: layout.wrist, home: [...(layout.home ?? atHand(settings, layout).map((s) => s.key))], pages };
}

/** What an item is called: the group or tab of the room's menu, or the setting. */
export function itemLabel(item: Item, settings: readonly Setting[]): string {
  if ('key' in item) return settings.find((s) => s.key === item.key)?.label ?? item.key;
  const slash = item.ref.indexOf('/');
  const tab = sectionLabel(item.ref.slice(1, slash) as SectionId);
  return wholeTab(item.ref) === null ? `${tab}: ${item.ref.slice(slash + 1)}` : `All of ${tab}`;
}

/** The heading a group of the room's menu stands under on a page. */
const refLabel = (ref: string): string => (wholeTab(ref) === null ? ref.slice(ref.indexOf('/') + 1) : sectionLabel(wholeTab(ref) as SectionId)).slice(0, 28);

/** The document of a draft. Settings that follow each other under one heading are a group. */
export function layoutOf(draft: Draft): MenuLayout {
  const tabs = draft.pages.map((page) => {
    const groups: Array<{ label: string; keys: string[] }> = [];
    for (const item of page.items) {
      const last = groups.at(-1);
      if ('ref' in item) groups.push({ label: refLabel(item.ref), keys: [item.ref] });
      else if (last && last.label === item.group && !last.keys[0]!.startsWith('@')) last.keys.push(item.key);
      else groups.push({ label: item.group, keys: [item.key] });
    }
    return { label: page.label, groups };
  });
  return { version: 1, wrist: draft.wrist, home: draft.home, ...(tabs.length > 0 ? { tabs } : {}) };
}

const entryOf = (item: Item): string => ('ref' in item ? item.ref : item.key);

/** What is on the target, as keys and refs, in order. */
export function entries(draft: Draft, target: Target): string[] {
  return target === 'home' ? draft.home : (draft.pages[target]?.items.map(entryOf) ?? []);
}

/** With the list of the target changed by `change`. A target that is not there changes nothing. */
function withList<T>(list: readonly T[], change: (list: T[]) => void): T[] {
  const next = [...list];
  change(next);
  return next;
}

function onTarget(draft: Draft, target: Target, home: (keys: string[]) => void, page: (items: Item[]) => void): Draft {
  if (target === 'home') return { ...draft, home: withList(draft.home, home) };
  return { ...draft, pages: draft.pages.map((one, i) => (i === target ? { ...one, items: withList(one.items, page) } : one)) };
}

const swap = <T>(list: T[], i: number, by: number): void => {
  const j = i + by;
  if (i < 0 || j < 0 || i >= list.length || j >= list.length) return;
  [list[i], list[j]] = [list[j]!, list[i]!];
};

/** The thing at `i` a place up (`by` -1) or down (1). */
export const move = (draft: Draft, target: Target, i: number, by: -1 | 1): Draft =>
  onTarget(draft, target, (keys) => swap(keys, i, by), (items) => swap(items, i, by));

/** Takes the thing at `i` off. A setting that is on no page is under More, so nothing is lost. */
export const remove = (draft: Draft, target: Target, i: number): Draft =>
  onTarget(draft, target, (keys) => void keys.splice(i, 1), (items) => void items.splice(i, 1));

/** The entry is on the target. */
export const has = (draft: Draft, target: Target, entry: string): boolean => entries(draft, target).includes(entry);

/**
 * Puts a setting (its key) or a group or tab of the room's menu (a ref) at the bottom of the target. At hand
 * are single settings only. A setting on a page stands under the heading of the setting above it, or `group`.
 */
export function add(draft: Draft, target: Target, entry: string, group: string): Draft {
  if (has(draft, target, entry)) return draft;
  if (target === 'home') return entry.startsWith('@') ? draft : { ...draft, home: [...draft.home, entry] };
  return onTarget(draft, target, () => {}, (items) => {
    const above = items.at(-1);
    items.push(entry.startsWith('@') ? { ref: entry } : { key: entry, group: above && 'key' in above ? above.group : group });
  });
}

/** Takes the entry off the target, wherever on it. */
export function drop(draft: Draft, target: Target, entry: string): Draft {
  const at = entries(draft, target).indexOf(entry);
  return at < 0 ? draft : remove(draft, target, at);
}

export const addPage = (draft: Draft, label: string): Draft => ({ ...draft, pages: [...draft.pages, { label, items: [] }] });

export const removePage = (draft: Draft, i: number): Draft => ({ ...draft, pages: draft.pages.filter((_, at) => at !== i) });

export const renamePage = (draft: Draft, i: number, label: string): Draft => ({ ...draft, pages: draft.pages.map((page, at) => (at === i ? { ...page, label } : page)) });

export const movePage = (draft: Draft, i: number, by: -1 | 1): Draft => ({ ...draft, pages: withList(draft.pages, (pages) => swap(pages, i, by)) });

/** What can be added from a tab of the room's menu: its groups as refs, and its settings one by one. */
export function palette(settings: readonly Setting[], tab: SectionId): { groups: Array<{ ref: string; name: string }>; settings: Setting[] } {
  const of = settings.filter((s) => s.section === tab && !s.hidden && s.beside === undefined && s.service === undefined);
  const names = [...new Set([...GROUPS[tab].filter((group) => of.some((s) => s.group === group)), ...of.map((s) => s.group)])];
  return { groups: names.map((name) => ({ ref: `@${tab}/${name}`, name })), settings: of };
}
