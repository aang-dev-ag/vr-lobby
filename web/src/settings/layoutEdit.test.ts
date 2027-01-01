import { describe, expect, it } from 'vitest';
import { type Draft, add, addPage, draftOf, drop, entries, has, itemLabel, layoutOf, move, movePage, palette, remove, removePage, renamePage } from './layoutEdit.ts';
import { arrange, BUILT_IN, LAYOUT_SECTION, MORE_TAB, parseLayout, type MenuLayout } from './menuLayout.ts';
import type { Setting } from './registry.ts';

const toggle = (key: string, section: Setting['section'], group: string, label: string, more: Partial<Setting> = {}): Setting => ({ key, section, group, label, kind: 'toggle', get: () => false, set: () => {}, ...more }) as Setting;
const SETTINGS: Setting[] = [
  toggle('sound.microphone', 'sound', 'Your voice', 'Your microphone', { quick: true }),
  toggle('sound.friend_volume', 'sound', 'What you hear', 'Your friend’s volume'),
  toggle('screens.show.a', 'screens', 'Show in the room', 'Show screen A'),
  toggle('comfort.height_cm', 'moving', 'Where you are', 'Your height'),
  toggle('room.leave', 'room', 'Leaving', 'Leave the room'),
  toggle('menu.arrangement', 'layout', 'Look', 'Menu look'),
];
const keys = (rows: readonly Setting[]): string[] => rows.map((s) => s.key);
/** The menu a draft makes, as tab names with the keys on each. */
const menu = (layout: MenuLayout) => arrange(SETTINGS, layout).map((tab) => [tab.label, tab.groups.flatMap(([, rows]) => keys(rows))]);

describe('a menu as the builder has it', () => {
  it('starts from the room’s own tabs, each whole, and makes the same menu of them', () => {
    const draft = draftOf(BUILT_IN.one, SETTINGS);
    expect(draft.pages.map((p) => [p.label, entries(draft, draft.pages.indexOf(p))])).toContainEqual(['Sound', ['@sound/*']]);
    expect(draft.pages.some((p) => p.label === 'Layout')).toBe(false);
    expect(draft.home).toEqual(['sound.microphone']);
    const made = layoutOf(draft);
    expect('layout' in parseLayout(JSON.stringify(made))).toBe(true);
    // Every tab that has something, in the room's order, and the builder's last.
    expect(menu(made).filter(([label]) => label !== 'Home')).toEqual(menu(BUILT_IN.one).filter(([label]) => label !== 'Home'));
    expect(menu(made).at(-1)).toEqual(['Layout', ['menu.arrangement']]);
  });

  it('keeps the groups of a whole tab under their own names', () => {
    const tabs = arrange(SETTINGS, layoutOf(draftOf(BUILT_IN.one, SETTINGS)));
    expect(tabs.find((t) => t.label === 'Sound')!.groups.map(([group]) => group)).toEqual(['Your voice', 'What you hear']);
  });

  it('adds, moves and takes off, and what is on no page is under More', () => {
    let draft: Draft = addPage({ wrist: 'all', home: [], pages: [] }, 'Mine');
    draft = add(draft, 0, '@sound/Your voice', 'Mine');
    draft = add(draft, 0, 'comfort.height_cm', 'Mine');
    draft = add(draft, 0, 'screens.show.a', 'Mine');
    draft = add(draft, 0, 'screens.show.a', 'Mine');
    expect(entries(draft, 0)).toEqual(['@sound/Your voice', 'comfort.height_cm', 'screens.show.a']);
    expect(has(draft, 0, 'comfort.height_cm')).toBe(true);
    draft = move(draft, 0, 2, -1);
    draft = move(draft, 0, 0, -1);
    expect(entries(draft, 0)).toEqual(['@sound/Your voice', 'screens.show.a', 'comfort.height_cm']);
    const layout = layoutOf(draft);
    // The two settings that follow each other are one group under the page's name.
    expect(layout.tabs).toEqual([{ label: 'Mine', groups: [{ label: 'Your voice', keys: ['@sound/Your voice'] }, { label: 'Mine', keys: ['screens.show.a', 'comfort.height_cm'] }] }]);
    expect(menu(layout)).toEqual([
      ['Mine', ['sound.microphone', 'screens.show.a', 'comfort.height_cm']],
      ['More', ['sound.friend_volume', 'room.leave']],
      ['Layout', ['menu.arrangement']],
    ]);
    draft = remove(draft, 0, 0);
    draft = drop(draft, 0, 'comfort.height_cm');
    expect(entries(draft, 0)).toEqual(['screens.show.a']);
    expect(arrange(SETTINGS, layoutOf(draft)).find((t) => t.id === MORE_TAB)!.groups.flatMap(([, rows]) => keys(rows))).toContain('sound.microphone');
  });

  it('cannot lose the builder or a setting: the builder is on no page and on every menu', () => {
    let draft = addPage({ wrist: 'all', home: [], pages: [] }, 'Only');
    draft = add(draft, 0, '@layout/*', 'Only');
    draft = add(draft, 0, 'menu.arrangement', 'Only');
    const tabs = arrange(SETTINGS, layoutOf(draft));
    // The page that asked for it is empty.
    expect(tabs.map((t) => [t.id, t.groups.length])).toEqual([['tab0', 0], [MORE_TAB, 5], [LAYOUT_SECTION, 1]]);
    expect(tabs.flatMap((t) => t.groups.flatMap(([, rows]) => keys(rows))).sort()).toEqual(keys(SETTINGS).sort());
    // With no page at all it is the room's menu again.
    expect(layoutOf(removePage(draft, 0)).tabs).toBeUndefined();
  });

  it('has pages that are named, moved and removed, and settings at hand in their order', () => {
    let draft = addPage(addPage({ wrist: 'quick', home: ['sound.microphone'], pages: [] }, 'One'), 'Two');
    draft = movePage(renamePage(draft, 1, 'Second'), 1, -1);
    expect(draft.pages.map((p) => p.label)).toEqual(['Second', 'One']);
    draft = add(add(draft, 'home', 'room.leave', ''), 'home', '@sound/*', '');
    expect(draft.home).toEqual(['sound.microphone', 'room.leave']);
    expect(move(draft, 'home', 1, -1).home).toEqual(['room.leave', 'sound.microphone']);
    expect(layoutOf(remove(draft, 'home', 0))).toMatchObject({ wrist: 'quick', home: ['room.leave'] });
  });

  it('reads a document an agent wrote, and writes it back with its groups', () => {
    const written: MenuLayout = { version: 1, wrist: 'all', home: ['sound.microphone'], tabs: [{ label: 'Often', groups: [{ label: 'Hear', keys: ['sound.friend_volume', 'sound.microphone'] }, { label: 'Move', keys: ['comfort.height_cm'] }] }] };
    expect(layoutOf(draftOf(written, SETTINGS))).toEqual(written);
  });

  it('names a thing by what it is, and offers the groups and settings of a tab', () => {
    expect(itemLabel({ ref: '@sound/*' }, SETTINGS)).toBe('All of Sound');
    expect(itemLabel({ ref: '@sound/Your voice' }, SETTINGS)).toBe('Sound: Your voice');
    expect(itemLabel({ key: 'room.leave', group: 'x' }, SETTINGS)).toBe('Leave the room');
    expect(itemLabel({ key: 'gone.key', group: 'x' }, SETTINGS)).toBe('gone.key');
    const parts = palette(SETTINGS, 'sound');
    expect(parts.groups).toEqual([{ ref: '@sound/Your voice', name: 'Your voice' }, { ref: '@sound/What you hear', name: 'What you hear' }]);
    expect(keys(parts.settings)).toEqual(['sound.microphone', 'sound.friend_volume']);
  });

  it('has a short look that is a document like any, with the rest under More', () => {
    expect('layout' in parseLayout(JSON.stringify(BUILT_IN.short))).toBe(true);
    expect(menu(BUILT_IN.short).map(([label]) => label)).toEqual(['Home', 'Everyday', 'Things', 'More', 'Layout']);
  });
});
