import { describe, expect, it } from 'vitest';
import type { ConfigModel } from './menuModel.ts';
import type { MenuLayout } from './menuLayout.ts';
import { SECTIONS, type Setting } from './registry.ts';
import { SEARCH } from './search.ts';
import { wristSettings } from './wristSettings.ts';

const state = { height: 170, name: 'Alex' };
const SETTINGS: Setting[] = [
  { key: 'sound.microphone', section: 'sound', group: 'Your voice', label: 'Your microphone', quick: true, kind: 'toggle', get: () => true, set: () => {} },
  { key: 'sound.friend_volume', section: 'sound', group: 'What you hear', label: 'Your friend’s volume', kind: 'choice', options: () => [{ value: '50', name: '50%' }, { value: '100', name: '100%' }], get: () => '100', set: () => {} },
  { key: 'comfort.height_cm', section: 'moving', group: 'Where you are', label: 'Your height', kind: 'number', min: 100, max: 171, step: 1, unit: 'cm', get: () => state.height, set: () => {} },
  { key: 'profile.name', section: 'room', group: 'You', label: 'Your name', kind: 'text', max: 32, get: () => state.name, set: () => {} },
  { key: 'pc.helper_token', section: 'setup', group: 'Advanced', label: 'Helper token', kind: 'text', max: 99, secret: true, get: () => 'abc', set: () => {} },
  { key: 'games.saved.a', section: 'games', group: 'Games your personas made', label: 'Pong', kind: 'toggle', get: () => false, set: () => {} },
  { key: 'games.delete.a', section: 'games', group: 'Games your personas made', label: 'Delete Pong', beside: 'games.saved.a', kind: 'action', button: () => 'Delete', run: () => {} },
  { key: 'pc.bridge', section: 'setup', group: 'Bridge', label: 'Bridge status', kind: 'info', get: () => 'Connected' },
  { key: 'speech.stt', section: 'setup', group: 'In use', label: 'Speech to text', hidden: true, kind: 'toggle', get: () => true, set: () => {} },
  { key: 'services.mine.stt.a.share', section: 'setup', group: 'Sharing', label: 'Share Whisper', service: 'mine.stt.a', kind: 'toggle', get: () => false, set: () => {} },
];
const ONE: MenuLayout = { version: 1, wrist: 'all' };
const model = (more: Partial<ConfigModel> = {}): ConfigModel => ({
  services: { list: [{ ref: 'mine.stt.a', name: 'Whisper' }] as unknown as ConfigModel['services']['list'], open: null, friend: null },
  layout: ONE,
  section: '',
  settings: SETTINGS,
  editing: null,
  problem: '',
  note: '',
  query: '',
  ...more,
});

describe('the settings as the wrist menu has them', () => {
  it('begin with the tabs and the settings at hand', () => {
    const menu = wristSettings(model(), null);
    expect(menu.tab).toBeNull();
    expect(menu.tabs.map((t) => t.label)).toEqual(SECTIONS.map((s) => s.label));
    expect(menu.rows).toEqual([{ kind: 'toggle', key: 'sound.microphone', label: 'Your microphone', on: true }]);
  });

  it('have a tab’s settings under their groups, every kind of them', () => {
    const sound = wristSettings(model(), 'sound');
    expect(sound.tab).toEqual({ id: 'sound', label: 'Sound' });
    expect(sound.rows.map((r) => (r.kind === 'heading' ? r.text : r.kind === 'info' ? r.label : r.key))).toEqual(['Your voice', 'sound.microphone', 'What you hear', 'sound.friend_volume']);
    expect(sound.rows[3]).toMatchObject({ kind: 'choice', value: '100', options: [{ value: '50', name: '50%' }, { value: '100', name: '100%' }] });
    // A number says what a step either way makes of it, and nothing where it ends.
    expect(wristSettings(model(), 'moving').rows[1]).toEqual({ kind: 'number', key: 'comfort.height_cm', label: 'Your height', shown: '170 cm', down: '169', up: '171' });
    state.height = 171;
    expect(wristSettings(model(), 'moving').rows[1]).toMatchObject({ down: '170', up: null });
    state.height = 170;
  });

  it('give what stands beside a setting in the window a row of its own', () => {
    expect(wristSettings(model(), 'games').rows.slice(1)).toEqual([
      { kind: 'toggle', key: 'games.saved.a', label: 'Pong', on: false },
      { kind: 'action', key: 'games.delete.a', label: 'Delete Pong', button: 'Delete' },
    ]);
  });

  it('have the services on the page of their tab, under their names, and never what is for agents only', () => {
    const rows = wristSettings(model(), 'setup').rows;
    expect(rows.map((r) => (r.kind === 'heading' ? r.text : r.kind === 'info' ? r.label : r.key))).toEqual(['Bridge', 'Bridge status', 'Advanced', 'pc.helper_token', 'Whisper', 'services.mine.stt.a.share']);
    expect(rows[1]).toEqual({ kind: 'info', label: 'Bridge status', value: 'Connected' });
    // A secret says only that there is one.
    expect(rows[3]).toMatchObject({ kind: 'text', value: '(set)', typing: false });
  });

  it('show a text as it is typed, a secret in dots', () => {
    const name = wristSettings(model({ editing: { key: 'profile.name', value: 'Al', selection: [2, 2] } }), 'room').rows[1];
    expect(name).toMatchObject({ kind: 'text', value: 'Al', typing: true });
    const token = wristSettings(model({ editing: { key: 'pc.helper_token', value: 'xyz', selection: [3, 3] } }), 'setup').rows[3];
    expect(token).toMatchObject({ kind: 'text', value: '•••', typing: true });
  });

  it('show what a search found instead, each with where it is, whatever tab was open', () => {
    const found = wristSettings(model({ query: 'my friend is too quiet' }), 'games');
    expect(found.tab).toBeNull();
    expect(found.rows[0]).toMatchObject({ key: 'sound.friend_volume', note: 'Sound › What you hear' });
    const listening = wristSettings(model({ editing: { key: SEARCH, value: '', selection: [0, 0] } }), null);
    expect(listening).toMatchObject({ searching: true, rows: [] });
    expect(wristSettings(model({ query: 'xyzzy' }), null).rows).toEqual([]);
  });

  it('say why a change was not made', () => {
    expect(wristSettings(model({ problem: 'Not changed: why' }), null).problem).toBe('Not changed: why');
    expect(wristSettings(model({ note: 'Waiting.' }), null).problem).toBe('Waiting.');
  });

  it('shows a tab that has sub-tabs one of them at a time, with what is on all of them after it', () => {
    const at = { section: 'games' as const, kind: 'toggle' as const, get: () => false, set: () => {} };
    const settings: Setting[] = [
      { ...at, key: 'games.saved.golf', group: 'Games', sub: 'Games', label: 'Run Golf' },
      { ...at, key: 'room.game_table', group: 'Table and shelf', sub: 'Games', label: 'Game table' },
      { ...at, key: 'games.saved.sunset', group: 'Art', sub: 'Art', label: 'Show Sunset Drive' },
      { ...at, key: 'games.new_folder', group: 'Folders', label: 'Add a folder' },
    ];
    const first = wristSettings(model({ settings }), 'games');
    expect([first.subs, first.sub]).toEqual([['Games', 'Art'], 'Games']);
    // The sub-tab's own name is no heading under it.
    expect(first.rows.map((r) => (r.kind === 'heading' ? `# ${r.text}` : r.label))).toEqual(['Run Golf', '# Table and shelf', 'Game table', '# Folders', 'Add a folder']);
    const art = wristSettings(model({ settings, sub: 'Art' }), 'games');
    expect(art.sub).toBe('Art');
    expect(art.rows.map((r) => (r.kind === 'heading' ? `# ${r.text}` : r.label))).toEqual(['Show Sunset Drive', '# Folders', 'Add a folder']);
    // One that is gone shows the first; a tab without them has none.
    expect(wristSettings(model({ settings, sub: 'Gone' }), 'games').sub).toBe('Games');
    expect(wristSettings(model(), 'sound').subs).toBeUndefined();
  });

  it('has the buttons beside a line that is only read at its right, and not as rows', () => {
    const settings: Setting[] = [
      { key: 'layout.item.0', section: 'layout', group: 'On this page', label: '1. All of Sound', kind: 'info', get: () => '9 settings' },
      { key: 'layout.up.0', section: 'layout', group: 'On this page', label: 'Up', beside: 'layout.item.0', kind: 'action', button: () => '▲', run: () => {} },
      { key: 'layout.off.0', section: 'layout', group: 'On this page', label: 'Off', beside: 'layout.item.0', kind: 'action', button: () => '×', run: () => {} },
    ];
    expect(wristSettings(model({ settings }), 'layout').rows).toEqual([
      { kind: 'heading', text: 'On this page' },
      { kind: 'info', label: '1. All of Sound', value: '9 settings', side: [{ key: 'layout.up.0', label: '▲' }, { key: 'layout.off.0', label: '×' }] },
    ]);
  });
});
