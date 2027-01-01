import { beforeEach, describe, expect, it, vi } from 'vitest';
import { configContent, configKey, found, sectionsShown, type ConfigActions, type ConfigModel } from './configContent.ts';
import { arrange, arrangement, atHand, HOME_TAB, LAYOUT_LIMITS, layoutDocument, menuLayout, MORE_TAB, parseLayout, setArrangement, setLayoutDocument, type MenuLayout } from './menuLayout.ts';
import { quickSettings } from './quick.ts';
import { createRegistry, SECTIONS, type Setting } from './registry.ts';
import { menuSettings } from './sections/menu.ts';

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
const SPLIT: MenuLayout = { version: 1, wrist: 'quick' };
const ONE: MenuLayout = { version: 1, wrist: 'all' };
const MINE: MenuLayout = {
  version: 1,
  wrist: 'all',
  home: ['sound.microphone', 'comfort.height_cm'],
  tabs: [
    { label: 'Often', groups: [{ label: 'Hear', keys: ['sound.thing.*', 'sound.microphone'] }, { label: 'Nothing here', keys: ['no.such.setting'] }] },
    { label: 'Screens', groups: [{ label: 'Show', keys: ['screens.show.*'] }] },
  ],
};
const keys = (settings: readonly Setting[]): string[] => settings.map((s) => s.key);

/** The browser's store, as far as the arrangement uses it. */
const kept = new Map<string, string>();
const localStorage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) };
vi.stubGlobal('window', { localStorage });
beforeEach(() => kept.clear());

describe('a document that arranges a menu', () => {
  it('is read when it says what it has to, and keeps only what the format knows', () => {
    const parsed = parseLayout(JSON.stringify({ ...MINE, extra: 1 }));
    expect(parsed).toEqual({ layout: MINE });
    expect(parseLayout('{"version":1,"wrist":"quick"}')).toEqual({ layout: SPLIT });
    // The words of the format's first day.
    expect(parseLayout('{"version":1,"wrist":"settings"}')).toEqual({ layout: SPLIT });
    expect(parseLayout('{"version":1,"wrist":"button"}')).toEqual({ layout: ONE });
  });

  it('says what is wrong in words its writer can act on', () => {
    const why = (doc: unknown): string => {
      const parsed = parseLayout(typeof doc === 'string' ? doc : JSON.stringify(doc));
      return 'error' in parsed ? parsed.error : '';
    };
    expect(why('{nope')).toContain('not JSON');
    expect(why({ version: 2, wrist: 'all' })).toContain('"version" must be 1');
    expect(why({ version: 1 })).toContain('"wrist"');
    expect(why({ version: 1, wrist: 'all', home: ['Sound microphone'] })).toContain('not a setting key');
    expect(why({ version: 1, wrist: 'all', tabs: [{ label: 'A', groups: [{ label: '', keys: [] }] }] })).toContain('tabs[0].groups[0].label');
    expect(why({ version: 1, wrist: 'all', tabs: Array.from({ length: LAYOUT_LIMITS.tabs + 1 }, () => ({ label: 'A', groups: [] })) })).toContain(`1 to ${LAYOUT_LIMITS.tabs}`);
    expect(why(' '.repeat(LAYOUT_LIMITS.chars + 1))).toContain('at most');
  });
});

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

  it("are the player's own where they wrote them: in their order, with what comes and goes, and nothing lost", () => {
    const tabs = arrange(SETTINGS, MINE);
    expect(tabs.map((t) => t.label)).toEqual(['Home', 'Often', 'Screens', 'More']);
    expect(keys(tabs[0]!.groups[0]![1])).toEqual(['sound.microphone', 'comfort.height_cm']);
    // A group with nothing in it now is not shown.
    expect(tabs[1]!.groups.map(([group, rows]) => [group, keys(rows)])).toEqual([['Hear', ['sound.thing.music', 'sound.thing.video', 'sound.microphone']]]);
    expect(tabs.at(-1)).toMatchObject({ id: MORE_TAB });
    expect(tabs.at(-1)!.groups.map(([group, rows]) => [group, keys(rows)])).toEqual([
      ['Assets: Table and shelf', ['room.game_table']],
      ['Moving: Where you are', ['comfort.height_cm']],
    ]);
  });

  it('never hold what is for agents only, or what is on a service’s page', () => {
    for (const layout of [SPLIT, ONE, MINE, { ...MINE, tabs: [{ label: 'All', groups: [{ label: 'All', keys: ['speech.*', 'services.*'] }] }] } as MenuLayout]) {
      const shown = arrange(SETTINGS, layout).flatMap((t) => t.groups.flatMap(([, rows]) => keys(rows)));
      expect(shown).not.toContain('speech.stt');
      expect(shown).not.toContain('services.mine.stt.a.share');
    }
  });
});

describe('the settings at hand', () => {
  const registry = createRegistry([() => SETTINGS]);

  it("are those the room marks, or the player's own list, on the wrist", () => {
    expect(quickSettings(registry, SPLIT).map((q) => q.key)).toEqual(['room.game_table', 'screens.show.s0']);
    // The wrist has no slider: a number is at hand only in the window.
    expect(quickSettings(registry, { ...SPLIT, home: ['comfort.height_cm', 'sound.thing.*'] }).map((q) => q.key)).toEqual(['sound.thing.music', 'sound.thing.video']);
    expect(keys(atHand(SETTINGS, { ...SPLIT, home: ['comfort.height_cm'] }))).toEqual(['comfort.height_cm']);
  });

  it('are not on the wrist where the settings are in one place', () => {
    expect(quickSettings(registry, ONE)).toEqual([]);
    expect(quickSettings(registry, MINE)).toEqual([]);
  });
});

describe('the window by a player’s arrangement', () => {
  const actions = {} as ConfigActions;
  const model = (layout: MenuLayout, more: Partial<ConfigModel> = {}): ConfigModel => ({ services: { list: [], open: null, friend: null }, layout, section: '', settings: SETTINGS, editing: null, problem: '', note: '', query: '', ...more });

  it('has their tabs, shows the first until one is chosen, and one that is gone falls back to it', () => {
    const content = configContent(model(MINE), actions);
    expect(content.chips!.map((c) => [c.label, c.on])).toEqual([['Home', true], ['Often', false], ['Screens', false], ['More', false]]);
    expect(configContent(model(MINE, { section: 'tab1' }), actions).chips!.find((c) => c.on)!.label).toBe('Screens');
    expect(configContent(model(SPLIT, { section: 'tab1' }), actions).chips!.find((c) => c.on)!.label).toBe('Sound');
  });

  it('says where a found setting is in their tabs, and is drawn again when the arrangement changes', () => {
    expect(found(model(MINE, { query: 'microphone' }))[0]).toMatchObject({ where: 'Often › Hear' });
    expect(found(model(SPLIT, { query: 'microphone' }))[0]).toMatchObject({ where: 'Sound › Your voice' });
    expect(found(model(MINE, { query: 'height' }))[0]).toMatchObject({ where: 'More › Moving: Where you are' });
    expect(configKey(model(MINE))).not.toBe(configKey(model(ONE)));
    expect(configKey(model(ONE))).not.toBe(configKey(model(SPLIT)));
  });

  it('tells which sections are on show, whatever the tab is called', () => {
    expect(sectionsShown(model(ONE))).toEqual(['games', 'screens']);
    expect(sectionsShown(model(SPLIT))).toEqual(['sound']);
    expect(sectionsShown(model(SPLIT, { query: 'mic' }))).toEqual([]);
  });
});

describe('keeping one’s arrangement in the browser', () => {
  const registry = createRegistry([menuSettings]);
  const options = (): string[] => {
    const setting = registry.find('menu.arrangement')!;
    return setting.kind === 'choice' ? setting.options().map((o) => o.value) : [];
  };

  it('starts as the room has it, and is changed like any setting', () => {
    expect(arrangement()).toBe('split');
    expect(menuLayout()).toEqual(SPLIT);
    expect(options()).toEqual(['split', 'one']);
    expect(registry.write('menu.arrangement', 'one')).toBeNull();
    expect(menuLayout()).toEqual(ONE);
    expect(registry.write('menu.arrangement', 'mine')).toContain('not one of its options');
  });

  it('takes a document only if it is one, arranges by it at once, and gives it up again', () => {
    expect(registry.write('menu.document', '{"version":1}')).toContain('"wrist"');
    expect(layoutDocument()).toBe('');
    expect(registry.write('menu.document', JSON.stringify(MINE))).toBeNull();
    expect(arrangement()).toBe('mine');
    expect(menuLayout()).toEqual(MINE);
    expect(options()).toEqual(['split', 'one', 'mine']);
    expect(registry.write('menu.arrangement', 'split')).toBeNull();
    expect(menuLayout()).toEqual(SPLIT);
    expect(registry.write('menu.arrangement', 'mine')).toBeNull();
    expect(registry.write('menu.document', '')).toBeNull();
    expect(arrangement()).toBe('split');
    expect(options()).toEqual(['split', 'one']);
  });

  it('falls back to the room’s own where what is kept cannot be read', () => {
    setLayoutDocument('{"version":1,"wrist":"all"}');
    localStorage.setItem('vr-lobby.menu.document', 'broken');
    expect(arrangement()).toBe('split');
    expect(menuLayout()).toEqual(SPLIT);
    setArrangement('one');
    expect(menuLayout()).toEqual(ONE);
  });

  it('is for agents to write and not a row of the menu', () => {
    expect(registry.find('menu.document')).toMatchObject({ hidden: true, kind: 'text' });
    expect(registry.find('menu.arrangement')).toMatchObject({ section: 'room', group: 'Your menu' });
  });
});
