import { beforeEach, describe, expect, it, vi } from 'vitest';
import { copyOfDefault, DEFAULT_PROFILE, parseProfile, PROFILE_LIMITS, type Profile } from './menuDocument.ts';
import { menuOptions } from './menuGizmo.ts';
import { chooseProfile, chosenProfile, createProfile, currentProfile, deleteProfile, findProfile, nextName, profiles, saveProfile, settingsPlace } from './menuProfiles.ts';
import { addItem, addTab, changeItem, moveItem, moveTab, noRoom, removeItem, removeTab, renameTab } from './profileEdit.ts';
import { createRegistry } from './registry.ts';
import { yourMenuSettings } from './sections/yourMenu.ts';

const kept = new Map<string, string>();
vi.stubGlobal('window', { localStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) } });
beforeEach(() => kept.clear());

const uses = (profile: Profile | null): string[][] => profile?.tabs.map((t) => t.items.map((i) => i.use)) ?? [];
const error = (doc: unknown): string => {
  const parsed = parseProfile(typeof doc === 'string' ? doc : JSON.stringify(doc));
  return 'error' in parsed ? parsed.error : '';
};

describe('a player’s menus', () => {
  it('are one to begin with, a copy of Default, which itself is on the wrist', () => {
    expect(profiles().map((p) => p.name)).toEqual(['My menu 1']);
    expect(uses(profiles()[0]!)).toEqual(uses(copyOfDefault('x')));
    expect(chosenProfile()).toBe(DEFAULT_PROFILE);
    expect(currentProfile()).toBeNull();
    // The same one the next time it is asked for.
    expect(profiles()[0]!.id).toBe(profiles()[0]!.id);
  });

  it('are added from Default, from one there is or from nothing, until there is no room', () => {
    const first = profiles()[0]!;
    saveProfile(removeItem(first, first.tabs[0]!.items[0]!.id));
    const copy = createProfile(first.id)!;
    expect(copy.name).toBe('My menu 2');
    expect(uses(copy)).toEqual(uses(findProfile(first.id)));
    expect(copy.tabs[0]!.items[0]!.id).not.toBe(first.tabs[0]!.items[1]!.id);
    expect(uses(createProfile(null))).toEqual([[]]);
    expect(uses(createProfile(DEFAULT_PROFILE))).toEqual(uses(copyOfDefault('x')));
    while (profiles().length < PROFILE_LIMITS.profiles) createProfile(null);
    expect(createProfile(null)).toBeNull();
  });

  it('can all be deleted; where the one on the wrist is, Default takes its place', () => {
    const { id } = profiles()[0]!;
    chooseProfile(id);
    deleteProfile(id);
    expect(profiles()).toEqual([]);
    expect(chosenProfile()).toBe(DEFAULT_PROFILE);
    expect(nextName()).toBe('My menu 1');
  });

  it('take over what was built with the menu builder before', () => {
    kept.set('vr-lobby.menu.document', JSON.stringify({ version: 1, wrist: 'all', home: ['sound.microphone'], tabs: [{ label: 'Often', groups: [{ label: 'Hear', keys: ['sound.thing.*', 'sound.friend_volume'] }] }] }));
    kept.set('vr-lobby.menu.arrangement', 'mine');
    expect(settingsPlace()).toBe('all');
    expect(currentProfile()?.tabs.map((t) => t.name)).toEqual(['Home', 'Often', 'Personas', 'Clipboard']);
    expect(uses(currentProfile())[1]).toEqual(['part:heading', 'sound.thing.*', 'sound.friend_volume']);
  });
});

describe('a menu as a document', () => {
  it('is read with widths, names and bare keys, and keeps its ids', () => {
    const parsed = parseProfile(JSON.stringify({ id: 'a1', name: 'Mine', tabs: [{ name: 'T', items: ['sound.microphone', { use: '@sound/*', width: 'half', name: 'Loud' }] }], dock: ['part:mic'] }));
    expect(parsed).toMatchObject({ profile: { id: 'a1', name: 'Mine', tabs: [{ name: 'T', items: [{ use: 'sound.microphone', width: 'full' }, { use: '@sound/*', width: 'full', name: 'Loud' }] }], dock: [{ use: 'part:mic' }] } });
  });

  it('says what is wrong in words its writer can act on', () => {
    expect(error('{nope')).toContain('not JSON');
    expect(error({ name: 'A' })).toContain('"tabs"');
    expect(error({ name: 'A', tabs: [{ name: 'T', items: ['Sound microphone'] }] })).toContain('tabs[0].items[0].use');
    expect(error({ name: 'A', tabs: [{ name: 'T', items: ['part:nope'] }] })).toContain('part:heading');
    expect(error({ name: 'A', tabs: [{ name: 'T', items: [{ use: 'a.b', width: 'wide' }] }] })).toContain('width');
    expect(error({ name: 'A', tabs: [{ name: 'T', items: [] }], dock: ['@sound/*'] })).toContain('"dock"');
  });
});

describe('sub tabs in a document', () => {
  const doc = { name: 'M', tabs: [{ name: 'T', tabs: [{ name: 'A', items: ['sound.microphone'] }, { name: 'B', items: [] }] }, { name: 'U', items: ['a.a'], tabs: [] }] };
  const read = (raw: unknown): Profile => {
    const parsed = parseProfile(JSON.stringify(raw));
    if ('error' in parsed) throw new Error(parsed.error);
    return parsed.profile;
  };

  it('are read and kept, with the empty "items" that a page one version back asks for', () => {
    const profile = read(doc);
    expect(profile.tabs[0]).toMatchObject({ name: 'T', items: [], tabs: [{ name: 'A', items: [{ use: 'sound.microphone' }] }, { name: 'B' }] });
    expect(profile.tabs[1]).not.toHaveProperty('tabs');
    expect(read(profile)).toEqual(profile);
  });

  it('have ids of their own in a copy', () => {
    saveProfile(read(doc));
    const from = profiles().at(-1)!;
    const copy = createProfile(from.id)!;
    const ids = (p: Profile): string[] => p.tabs.flatMap((t) => [t.id, ...(t.tabs ?? []).flatMap((s) => [s.id, ...s.items.map((i) => i.id)])]);
    expect(copy.tabs[0]!.tabs!.map((s) => s.name)).toEqual(['A', 'B']);
    expect(ids(copy).filter((id) => ids(from).includes(id))).toEqual([]);
  });

  it('are refused two deep, beside things on the tab itself, and when there are too many', () => {
    const tab = (more: object): unknown => ({ name: 'M', tabs: [{ name: 'T', ...more }] });
    expect(error(tab({ tabs: [{ name: 'A', tabs: [], items: [] }] }))).toContain('tabs[0].tabs[0]');
    expect(error(tab({ items: ['a.a'], tabs: [{ name: 'A', items: [] }] }))).toContain('put its "items" on one of them');
    expect(error(tab({ tabs: Array.from({ length: PROFILE_LIMITS.subTabs + 1 }, () => ({ name: 'A', items: [] })) }))).toContain('at most 6');
  });

  it('do not let a menu grow past what can be read again', () => {
    const profile = read(doc);
    const items = Array.from({ length: 60 }, (_, i) => ({ id: `x${i}`, use: `a.${'b'.repeat(100)}`, width: 'full' as const }));
    expect(saveProfile({ ...profile, tabs: profile.tabs.map((t) => ({ ...t, items: [], tabs: Array.from({ length: 6 }, (_, i) => ({ id: `${t.id}${i}`, name: 'S', items })) })) })).toBe(false);
  });
});

describe('the steps of the editor', () => {
  const start = (): Profile => {
    const parsed = parseProfile(JSON.stringify({ name: 'M', tabs: [{ id: 't1', name: 'One', items: ['a.a', 'a.b', 'a.c'].map((use, i) => ({ id: `i${i}`, use })) }, { id: 't2', name: 'Two', items: [] }], dock: [] }));
    if ('error' in parsed) throw new Error(parsed.error);
    return parsed.profile;
  };
  const t1 = { tab: 't1' };

  it('move a thing within its tab, to another and to the bar', () => {
    expect(uses(moveItem(start(), 'i0', t1, 2))[0]).toEqual(['a.b', 'a.a', 'a.c']);
    expect(uses(moveItem(start(), 'i2', t1, 0))[0]).toEqual(['a.c', 'a.a', 'a.b']);
    const same = start();
    expect(moveItem(same, 'i1', t1, 1)).toBe(same);
    expect(moveItem(same, 'i1', t1, 2)).toBe(same);
    expect(uses(moveItem(start(), 'i1', { tab: 't2' }))).toEqual([['a.a', 'a.c'], ['a.b']]);
    expect(moveItem(start(), 'i1', 'dock').dock.map((i) => i.use)).toEqual(['a.b']);
  });

  it('rename, widen and take off, and give a thing its own name back', () => {
    const named = changeItem(start(), 'i0', { name: ' Loud ', width: 'third' });
    expect(named.tabs[0]!.items[0]).toMatchObject({ name: 'Loud', width: 'third' });
    expect(changeItem(named, 'i0', { name: '' }).tabs[0]!.items[0]).not.toHaveProperty('name');
    expect(uses(removeItem(start(), 'i1'))[0]).toEqual(['a.a', 'a.c']);
    expect(renameTab(start(), 't1', 'Often').tabs[0]!.name).toBe('Often');
    expect(renameTab(start(), 't1', '  ').tabs[0]!.name).toBe('One');
  });

  it('add, move and remove tabs, and keep one', () => {
    expect(moveTab(start(), 't1', 2).tabs.map((t) => t.id)).toEqual(['t2', 't1']);
    expect(moveTab(start(), 't2', 0).tabs.map((t) => t.id)).toEqual(['t2', 't1']);
    expect(addTab(start())!.tab.name).toBe('Tab 3');
    const one = removeTab(start(), 't2');
    expect(one.tabs).toHaveLength(1);
    expect(removeTab(one, 't1')).toBe(one);
  });

  it('say why there is no room, and then change nothing', () => {
    const list = { id: 'l', use: '@sound/*', width: 'full' as const };
    expect(noRoom(start(), 'dock', list.use)).toContain('list');
    const same = start();
    expect(addItem(same, 'dock', list)).toBe(same);
  });
});

describe('the gizmo’s menu of the whole wrist menu', () => {
  it('has Default without a pencil, one line for each menu with its pencil, and New menu under them', () => {
    const edit = vi.fn();
    const changed = vi.fn();
    const options = menuOptions({ edit, changed });
    const { id } = profiles()[0]!;
    expect(options.map((o) => o.id)).toEqual(['menus', 'menu:default', `menu:${id}`, `edit:${id}`, 'new-menu']);
    expect(options[1]).toMatchObject({ label: 'Default', on: true });
    expect(options[3]).toMatchObject({ icon: 'pencil', row: `menu:${id}`, closes: true });
    const press = (o: (typeof options)[number] | undefined): void => {
      if (o?.kind === 'button') o.press?.();
    };
    press(options[2]);
    expect(chosenProfile()).toBe(id);
    expect(changed).toHaveBeenCalledOnce();
    press(options[3]);
    expect(edit).toHaveBeenLastCalledWith(id);
    const fresh = options[4]!;
    if (fresh.kind !== 'menu') throw new Error('no page for a new one');
    expect(fresh.options.map((o) => o.label)).toEqual(['Start new', 'Or copy one you have', 'Default', 'My menu 1']);
    press(fresh.options[0]);
    expect(edit).toHaveBeenLastCalledWith(profiles()[1]!.id);
    expect(uses(profiles()[1]!)).toEqual([[]]);
  });
});

describe('the settings of it', () => {
  const edit = vi.fn();
  const registry = createRegistry([() => yourMenuSettings(edit)]);

  it('choose the menu on the wrist and open the editor', () => {
    const { id } = profiles()[0]!;
    expect(registry.write('menu.profile', id)).toBeNull();
    expect(chosenProfile()).toBe(id);
    expect(registry.write('menu.profile', 'gone')).toContain('not one of its options');
    registry.write('menu.edit', 'run');
    expect(edit).toHaveBeenCalledOnce();
  });

  it('take a menu an agent wrote: over the one on the wrist, or as a new one beside Default', () => {
    const doc = JSON.stringify({ name: 'Theirs', tabs: [{ name: 'T', items: ['sound.microphone'] }] });
    expect(registry.find('menu.document')).toMatchObject({ hidden: true });
    expect(registry.write('menu.document', '{"name":"A"}')).toContain('"tabs"');
    expect(registry.write('menu.document', doc)).toBeNull();
    expect(profiles().map((p) => p.name)).toEqual(['My menu 1', 'Theirs']);
    expect(currentProfile()?.name).toBe('Theirs');
    registry.write('menu.document', doc.replace('Theirs', 'Again'));
    expect(profiles().map((p) => p.name)).toEqual(['My menu 1', 'Again']);
  });
});
