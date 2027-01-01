import { describe, expect, it } from 'vitest';
import { configContent, configKey, found, sectionsShown, type ConfigActions, type ConfigModel } from './configContent.ts';
import { arrange, atHand, HOME_TAB, named, wholeTab, type MenuLayout } from './menuLayout.ts';
import { quickSettings } from './quick.ts';
import { createRegistry, SECTIONS, type Setting } from './registry.ts';

const toggle = (key: string, section: Setting['section'], group: string, label: string, more: Partial<Setting> = {}): Setting => ({ key, section, group, label, kind: 'toggle', get: () => false, set: () => {}, ...more }) as Setting;
const SETTINGS: Setting[] = [
  toggle('sound.microphone', 'sound', 'Your voice', 'Your microphone'),
  toggle('sound.thing.music', 'sound', 'Volume of each thing', 'Volume: music'),
  toggle('sound.thing.video', 'sound', 'Volume of each thing', 'Volume: video'),
  toggle('screens.show.s0', 'screens', 'Show in the room', 'Show Work PC', { quick: true }),
  toggle('room.game_table', 'games', 'Table and shelf', 'Game table', { quick: true }),
  { key: 'comfort.height_cm', section: 'moving', group: 'Where you are', label: 'Your height', kind: 'number', min: 100, max: 220, step: 1, unit: 'cm', get: () => 170, set: () => {} },
  toggle('speech.stt', 'setup', 'In use', 'Speech to text', { hidden: true }),
  toggle('services.mine.stt.a.share', 'setup', 'Sharing', 'Share Whisper', { service: 'mine.stt.a' }),
];
const SPLIT: MenuLayout = { wrist: 'quick' };
const ONE: MenuLayout = { wrist: 'all' };
const keys = (settings: readonly Setting[]): string[] => settings.map((s) => s.key);

describe('the tabs of the window', () => {
  it("are the room's own where the player has the settings on the wrist as well", () => {
    const tabs = arrange(SETTINGS, SPLIT);
    expect(tabs.map((t) => t.id)).toEqual(SECTIONS.map((s) => s.id));
    expect(tabs[0]!.groups.map(([group, rows]) => [group, keys(rows)])).toEqual([
      ['Your voice', ['sound.microphone']],
      ['Volume of each thing', ['sound.thing.music', 'sound.thing.video']],
    ]);
  });

  it('begin with those at hand where the settings are in one place, each also where it is at home', () => {
    const tabs = arrange(SETTINGS, ONE);
    expect(tabs[0]).toMatchObject({ id: HOME_TAB, label: 'Home' });
    expect(keys(tabs[0]!.groups[0]![1])).toEqual(['room.game_table', 'screens.show.s0']);
    expect(tabs.slice(1).map((t) => t.id)).toEqual(SECTIONS.map((s) => s.id));
    expect(keys(tabs.find((t) => t.id === 'screens')!.groups[0]![1])).toEqual(['screens.show.s0']);
  });

  it('never hold what is for agents only, or what is on a service’s page', () => {
    for (const layout of [SPLIT, ONE]) {
      const shown = arrange(SETTINGS, layout).flatMap((t) => t.groups.flatMap(([, rows]) => keys(rows)));
      expect(shown).not.toContain('speech.stt');
      expect(shown).not.toContain('services.mine.stt.a.share');
    }
  });
});

describe('the settings at hand', () => {
  const registry = createRegistry([() => SETTINGS]);

  it('are those the room marks', () => {
    expect(quickSettings(registry, SPLIT).map((q) => q.key)).toEqual(['room.game_table', 'screens.show.s0']);
    expect(keys(atHand(SETTINGS))).toEqual(['room.game_table', 'screens.show.s0']);
  });

  it('are not on the wrist where the settings are in one place', () => {
    expect(quickSettings(registry, ONE)).toEqual([]);
  });
});

describe('what a menu names', () => {
  it('is one setting, all that begin so, a group or a whole tab, and never what stands elsewhere', () => {
    expect(keys(named(SETTINGS, 'sound.microphone'))).toEqual(['sound.microphone']);
    expect(keys(named(SETTINGS, 'sound.thing.*'))).toEqual(['sound.thing.music', 'sound.thing.video']);
    expect(keys(named(SETTINGS, '@sound/Your voice'))).toEqual(['sound.microphone']);
    expect(keys(named(SETTINGS, '@sound/*'))).toEqual(['sound.microphone', 'sound.thing.music', 'sound.thing.video']);
    expect(named(SETTINGS, 'speech.*')).toEqual([]);
    expect(named(SETTINGS, '@setup/*')).toEqual([]);
    expect([wholeTab('@sound/*'), wholeTab('@sound/Your voice'), wholeTab('@gone/*')]).toEqual(['sound', null, null]);
  });
});

describe('the window', () => {
  const actions = {} as ConfigActions;
  const model = (layout: MenuLayout, more: Partial<ConfigModel> = {}): ConfigModel => ({ services: { list: [], open: null, friend: null }, layout, section: '', settings: SETTINGS, editing: null, problem: '', note: '', query: '', ...more });

  it('shows the first tab until one is chosen, and one that is gone falls back to it', () => {
    const on = (m: ConfigModel): string => configContent(m, actions).chips!.find((c) => c.on)!.label;
    expect(on(model(ONE))).toBe('Home');
    expect(on(model(ONE, { section: 'screens' }))).toBe('Screens');
    expect(on(model(SPLIT, { section: 'tab1' }))).toBe('Sound');
  });

  it('says where a found setting is, and is drawn again when its place changes', () => {
    expect(found(model(SPLIT, { query: 'microphone' }))[0]).toMatchObject({ where: 'Sound › Your voice' });
    expect(configKey(model(ONE))).not.toBe(configKey(model(SPLIT)));
  });

  it('tells which sections are on show, whatever the tab is called', () => {
    expect(sectionsShown(model(ONE))).toEqual(['games', 'screens']);
    expect(sectionsShown(model(SPLIT))).toEqual(['sound']);
    expect(sectionsShown(model(SPLIT, { query: 'mic' }))).toEqual([]);
  });
});
