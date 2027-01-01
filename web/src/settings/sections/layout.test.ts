import { beforeEach, describe, expect, it, vi } from 'vitest';
import { arrange, arrangement, layoutDocument, menuLayout } from '../menuLayout.ts';
import { createRegistry, type Registry, type Setting } from '../registry.ts';
import { layoutSettings } from './layout.ts';

const kept = new Map<string, string>();
vi.stubGlobal('window', { localStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) } });

const toggle = (key: string, section: Setting['section'], group: string, label: string, more: Partial<Setting> = {}): Setting => ({ key, section, group, label, kind: 'toggle', get: () => false, set: () => {}, ...more }) as Setting;
const ROOM: Setting[] = [
  toggle('sound.microphone', 'sound', 'Your voice', 'Your microphone', { quick: true }),
  toggle('sound.friend_volume', 'sound', 'What you hear', 'Your friend’s volume'),
  toggle('screens.show.a', 'screens', 'Show in the room', 'Show screen A'),
  toggle('room.leave', 'room', 'Leaving', 'Leave the room'),
];

/** A page's settings with the builder among them, as the page has them. */
function page(): Registry {
  const registry: Registry = createRegistry([() => ROOM, () => layoutSettings(all)]);
  const all = () => registry.list();
  return registry;
}
const optionsOf = (registry: Registry, key: string): string[] => {
  const setting = registry.find(key);
  return setting?.kind === 'choice' ? setting.options().map((o) => o.name) : [];
};
const menu = () => arrange(page().list(), menuLayout()).map((tab) => [tab.label, tab.groups.flatMap(([, rows]) => rows.map((s) => s.key)).filter((key) => !key.startsWith('layout.') && !key.startsWith('menu.'))]);
const items = (registry: Registry): string[] => registry.list().filter((s) => /^layout\.item\.\d+$/.test(s.key)).map((s) => s.label);

beforeEach(() => {
  kept.clear();
  vi.spyOn(performance, 'now').mockImplementation(() => (clock += 1000));
});
let clock = 0;

describe('the menu builder', () => {
  it('is three sub-tabs of the Layout tab, and shows the room’s menu as pages before anything is built', () => {
    const registry = page();
    expect([...new Set(registry.list().filter((s) => s.section === 'layout' && s.sub).map((s) => s.sub))]).toEqual(['Look', 'Pages', 'Add']);
    expect(optionsOf(registry, 'menu.arrangement')).toEqual(['Wrist and window', 'One place', 'Short', 'Custom']);
    expect(optionsOf(registry, 'layout.page').slice(0, 3)).toEqual(['At hand', 'Sound', 'Screens']);
    expect(items(registry)).toEqual(['1. All of Sound']);
    expect(layoutDocument()).toBe('');
  });

  it('makes the look one’s own with the first step, kept in the browser, and a new page is the one built next', () => {
    const registry = page();
    expect(registry.write('layout.new_page', 'Mine')).toBeNull();
    expect(arrangement()).toBe('mine');
    expect(kept.get('vr-lobby.menu.document')).toContain('"Mine"');
    expect(registry.find('layout.page')).toMatchObject({ kind: 'choice' });
    expect(items(registry)).toEqual([]);
    expect(registry.find('layout.item.none')!.label).toBe('Nothing on Mine yet');
  });

  it('adds from the palette to the bottom of the page, ticks what is on it, and takes it off when pressed again', () => {
    const registry = page();
    registry.write('layout.new_page', 'Mine');
    expect(optionsOf(registry, 'layout.add_group')).toEqual(['+ Your voice', '+ What you hear']);
    expect(registry.write('layout.add_group', '@sound/What you hear')).toBeNull();
    expect(registry.write('layout.from', 'room')).toBeNull();
    expect(registry.write('layout.add_setting', 'room.leave')).toBeNull();
    expect(registry.write('layout.add_tab', '@screens/*')).toBeNull();
    expect(items(registry)).toEqual(['1. Sound: What you hear', '2. Leave the room', '3. All of Screens']);
    expect(optionsOf(registry, 'layout.add_setting')).toEqual(['✓ Leave the room']);
    expect(optionsOf(registry, 'layout.add_tab')).toContain('✓ Screens');
    expect(menu().find(([label]) => label === 'Mine')).toEqual(['Mine', ['sound.friend_volume', 'room.leave', 'screens.show.a']]);
    registry.write('layout.add_setting', 'room.leave');
    expect(items(registry)).toEqual(['1. Sound: What you hear', '2. All of Screens']);
  });

  it('moves a thing up and down and takes it off with the buttons beside it', () => {
    const registry = page();
    registry.write('layout.new_page', 'Mine');
    for (const entry of ['@sound/Your voice', '@sound/What you hear']) registry.write('layout.add_group', entry);
    expect(registry.list().filter((s) => s.beside === 'layout.item.1').map((s) => (s.kind === 'action' ? s.button() : ''))).toEqual(['▲', '▼', '×']);
    registry.write('layout.up.1', 'run');
    expect(items(registry)).toEqual(['1. Sound: What you hear', '2. Sound: Your voice']);
    registry.write('layout.down.0', 'run');
    registry.write('layout.off.0', 'run');
    expect(items(registry)).toEqual(['1. Sound: What you hear']);
    // What was taken off is not lost: it is where the room has it.
    expect(menu().find(([label]) => label === 'Sound')![1]).toContain('sound.microphone');
  });

  it('builds the settings at hand too, which are single settings', () => {
    const registry = page();
    registry.write('layout.page', 'home');
    expect(items(registry)).toEqual(['1. Your microphone']);
    expect(registry.find('layout.add_group')).toBeUndefined();
    expect(registry.find('layout.add_tab')).toBeUndefined();
    registry.write('layout.from', 'room');
    registry.write('layout.add_setting', 'room.leave');
    expect(menuLayout().home).toEqual(['sound.microphone', 'room.leave']);
  });

  it('renames, moves and removes a page, and says why a step was not made', () => {
    const registry = page();
    registry.write('layout.new_page', 'Mine');
    registry.write('layout.page_name', 'Daily');
    registry.write('layout.page_earlier', 'run');
    const labels = () => menuLayout().tabs!.map((t) => t.label);
    expect(labels().slice(-2)).toEqual(['Daily', 'Network']);
    expect(optionsOf(registry, 'layout.page')[Number((registry.find('layout.page') as Extract<Setting, { kind: 'choice' }>).get()) + 1]).toBe('Daily');
    registry.write('layout.page_remove', 'run');
    expect(labels()).not.toContain('Daily');
    for (let i = 0; i < 12; i++) registry.write('layout.new_page', `P${i}`);
    expect(registry.find('layout.problem')).toMatchObject({ kind: 'info' });
    expect(menuLayout().tabs!.length).toBe(12);
  });

  it('always has its own tab and the way back to the room’s menu', () => {
    const registry = page();
    registry.write('layout.new_page', 'Mine');
    registry.write('layout.wrist', 'all');
    expect(menuLayout().wrist).toBe('all');
    expect(arrange(registry.list(), menuLayout()).at(-1)!.id).toBe('layout');
    expect(registry.write('layout.reset', 'run')).toBeNull();
    expect([arrangement(), layoutDocument()]).toEqual(['split', '']);
    // Custom then starts from the look there is.
    registry.write('menu.arrangement', 'one');
    registry.write('menu.arrangement', 'mine');
    expect(arrangement()).toBe('mine');
    expect(menuLayout().wrist).toBe('all');
  });
});
