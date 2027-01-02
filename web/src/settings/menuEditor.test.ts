import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EDITOR_H, EDITOR_W, type EditorLayout } from '../xr/menu/editorPage.ts';
import { fullMenuState } from '../xr/menu/menuState.testhelper.ts';
import type { MenuTarget } from '../xr/menu/types.ts';
import type { Widget } from '../xr/menu/widgets.ts';
import { DEFAULT_PROFILE } from './menuDocument.ts';
import { createMenuEditor } from './menuEditor.ts';
import type { ConfigModel } from './menuModel.ts';
import { chooseProfile, chosenProfile, currentProfile, profiles } from './menuProfiles.ts';
import type { Setting } from './registry.ts';

const toggle = (key: string, section: Setting['section'], group: string, label: string): Setting => ({ key, section, group, label, kind: 'toggle', get: () => false, set: () => {} });
const SETTINGS: Setting[] = [
  toggle('sound.microphone', 'sound', 'Your voice', 'Your microphone'),
  { key: 'sound.friend_volume', section: 'sound', group: 'What you hear', label: 'Your friend’s volume', kind: 'number', min: 0, max: 200, step: 10, unit: '%', get: () => 100, set: () => {} },
  toggle('room.game_table', 'games', 'Table and shelf', 'Game table'),
  toggle('sound.persona_voices', 'sound', 'What you hear', 'Persona voices'),
  toggle('screens.mouse_control', 'screens', 'Use them', 'PC mouse control'),
  toggle('screens.show.s0', 'screens', 'Show in the room', 'Show Work PC'),
  { key: 'comfort.recentre', section: 'moving', group: 'Where you are', label: 'Recentre', kind: 'action', button: () => 'Recentre', run: () => {} },
];
const model = (): ConfigModel => ({ services: { list: [], open: null, friend: null }, layout: { wrist: 'quick' }, section: '', settings: SETTINGS, editing: null, problem: '', note: '', query: '' });

const kept = new Map<string, string>();
/** A menu with something of each kind, for the tests to change. */
const MINE = {
  id: 'mine',
  name: 'My menu 1',
  tabs: [
    { name: 'Home', items: ['part:settings', 'part:find', 'sound.friend_volume', 'room.game_table', 'sound.persona_voices', 'screens.mouse_control', 'comfort.recentre', 'screens.show.*'].map((use, i) => ({ use, width: i === 2 || i === 7 ? 'full' : 'half' })) },
    { name: 'Personas', items: ['part:agent'] },
    { name: 'Clipboard', items: ['part:clipboard'] },
  ],
  dock: [{ use: 'part:mic', width: 'half' }, 'part:talk'],
};
const fields: Array<{ value: string; oninput?: () => void; onkeydown?: (ev: unknown) => void }> = [];

beforeEach(() => {
  kept.clear();
  kept.set('vr-lobby.menu.profiles', JSON.stringify({ version: 1, profiles: [MINE] }));
  fields.length = 0;
  vi.stubGlobal('window', { localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } });
  const ctx = new Proxy({}, { get: (_, key) => (key === 'createLinearGradient' ? () => ({ addColorStop: () => {} }) : key === 'measureText' ? () => ({ width: 10 }) : () => {}), set: () => true });
  vi.stubGlobal('document', {
    body: { append: () => {} },
    activeElement: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: (tag: string) => {
      if (tag === 'canvas') return { width: 0, height: 0, getContext: () => ctx };
      const el = { value: '', selectionStart: 0, selectionEnd: 0, setAttribute: () => {}, setSelectionRange: () => {}, focus: () => {}, remove: () => {} };
      fields.push(el);
      return el;
    },
  });
});
afterEach(() => void vi.unstubAllGlobals());

function open(on: string | null = profiles()[0]!.id) {
  let clock = 0;
  const close = vi.fn();
  const changed = vi.fn();
  const editor = createMenuEditor({ settings: model, state: () => fullMenuState(), changed, close, now: () => clock });
  editor.open(on === null ? null : { edit: on });
  const draw = (): boolean => {
    clock += 1000;
    return editor.source.render();
  };
  draw();
  const at = (target: string): { u: number; v: number } => {
    const spot = editor.at(target as MenuTarget);
    if (!spot) throw new Error(`${target} is not there`);
    return spot;
  };
  const press = (target: string): void => {
    editor.source.point(at(target));
    editor.source.down();
    editor.source.up();
    draw();
  };
  /** Takes hold of `target` and lets go at a place of the canvas. */
  const drag = (target: string, to: { u: number; v: number }): void => {
    editor.source.point(at(target));
    editor.source.down();
    editor.source.point({ u: 0.45, v: 0.9 });
    editor.source.point(to);
    editor.source.render();
    editor.source.up();
    draw();
  };
  const type = (text: string): void => {
    const el = fields.at(-1)!;
    el.value = text;
    el.oninput?.();
    draw();
  };
  return { editor, press, drag, at, type, draw, close, changed, there: (target: string) => editor.at(target as MenuTarget) !== null };
}

/** The sub tabs of the `i`th tab, and what is on each. */
const subs = (i: number): Array<[string, string[]]> => (currentProfile()!.tabs[i]!.tabs ?? []).map((s) => [s.name, s.items.map((it) => it.use)]);
const tabs = (): string[][] => currentProfile()!.tabs.map((t) => t.items.map((i) => i.use));
const idOf = (use: string): string => [...currentProfile()!.tabs.flatMap((t) => t.items), ...currentProfile()!.dock].find((i) => i.use === use)!.id;
const px = (x: number, y: number) => ({ u: x / EDITOR_W, v: y / EDITOR_H });

describe('the menu editor', () => {
  it('adds what is pressed in the list to the open tab, and shows one that is on it', () => {
    const { press, there } = open();
    press('ed:section:sound');
    press('ed:add:sound.microphone');
    expect(tabs()[0]!.at(-1)).toBe('sound.microphone');
    press('ed:add:sound.friend_volume');
    // It was there: it is chosen, and not added again.
    expect(tabs()[0]!.filter((u) => u === 'sound.friend_volume')).toHaveLength(1);
    expect(there('ed:width:half')).toBe(true);
    press('ed:undo');
    expect(tabs()[0]).not.toContain('sound.microphone');
    press('ed:redo');
    expect(tabs()[0]).toContain('sound.microphone');
  });

  it('moves a thing by its handle: before another, onto a tab, into the bar, and off', () => {
    const { drag, at } = open();
    const first = at(`ed:grab:${idOf('part:settings')}`);
    drag(`ed:grab:${idOf('comfort.recentre')}`, first);
    expect(tabs()[0]![0]).toBe('comfort.recentre');
    drag(`ed:grab:${idOf('room.game_table')}`, at('ed:tab:1'));
    expect(tabs()[1]).toEqual(['part:agent', 'room.game_table']);
    // The tab it went to is open: back to the first.
    drag(`ed:grab:${idOf('room.game_table')}`, px(20, 1200));
    expect(currentProfile()!.dock[0]!.use).toBe('room.game_table');
    drag(`ed:grab:${idOf('room.game_table')}`, px(1400, 600));
    expect(currentProfile()!.dock.map((i) => i.use)).toEqual(['part:mic', 'part:talk']);
  });

  it('takes a thing out of the list by its handle to where it is let go', () => {
    const { press, drag, at } = open();
    press('ed:section:sound');
    drag('ed:take:sound.microphone', at(`ed:grab:${idOf('part:settings')}`));
    expect(tabs()[0]![0]).toBe('sound.microphone');
    expect(currentProfile()!.tabs[0]!.items[0]!.width).toBe('half');
  });

  it('moves tabs by their handles, and goes into one that is pressed', () => {
    const { press, drag, at, there } = open();
    const [home, personas] = currentProfile()!.tabs.map((t) => t.id);
    drag(`ed:grab:${personas}`, at(`ed:grab:${home}`));
    expect(currentProfile()!.tabs.map((t) => t.name)).toEqual(['Personas', 'Home', 'Clipboard']);
    press('ed:tab:2');
    expect(there(`ed:grab:${idOf('part:clipboard')}`)).toBe(true);
    press('ed:add_tab');
    expect(currentProfile()!.tabs.map((t) => t.name)).toEqual(['Personas', 'Home', 'Clipboard', 'Tab 4']);
    press('ed:remove');
    expect(currentProfile()!.tabs).toHaveLength(3);
  });

  it('makes sub tabs in a tab, keeps what was on it, and puts and moves things on them', () => {
    const { press, drag, at, there, type } = open();
    const before = tabs()[0]!;
    press('ed:add_sub');
    expect(subs(0)).toEqual([['Sub 1', before], ['Sub 2', []]]);
    // The new one is open and chosen, to be named.
    press('ed:rename');
    type('Loud');
    press('ed:unselect');
    press('ed:section:sound');
    press('ed:add:sound.microphone');
    expect(subs(0)[1]).toEqual(['Loud', ['sound.microphone']]);
    // By its handle onto the other sub tab, which opens.
    drag(`ed:grab:${currentProfile()!.tabs[0]!.tabs![1]!.items[0]!.id}`, at('ed:sub:0'));
    expect(subs(0)[1]![1]).toEqual([]);
    expect(subs(0)[0]![1].at(-1)).toBe('sound.microphone');
    expect(there('ed:add_sub')).toBe(true);
    press('ed:undo');
    press('ed:undo');
    press('ed:undo');
    press('ed:undo');
    expect(tabs()[0]).toEqual(before);
    expect(subs(0)).toEqual([]);
  });

  it('moves sub tabs by their handles and from tab to tab, and keeps what was on the last one', () => {
    const { press, drag, at } = open();
    press('ed:add_sub');
    const [one, two] = currentProfile()!.tabs[0]!.tabs!.map((s) => s.id);
    drag(`ed:grab:${two}`, at(`ed:grab:${one}`));
    expect(subs(0).map(([name]) => name)).toEqual(['Sub 2', 'Sub 1']);
    // Onto the tab Personas: what was there is its first sub tab.
    drag(`ed:grab:${two}`, at('ed:tab:1'));
    expect(subs(1)).toEqual([['Sub 1', ['part:agent']], ['Sub 2', []]]);
    // It is still chosen.
    press('ed:lift');
    expect(currentProfile()!.tabs.map((t) => t.name)).toEqual(['Home', 'Personas', 'Sub 2', 'Clipboard']);
    press('ed:tab:3');
    press('ed:tab:3');
    press(`ed:into:${currentProfile()!.tabs[1]!.id}`);
    expect(subs(1).at(-1)).toEqual(['Clipboard', ['part:clipboard']]);
    press('ed:tab:0');
    press('ed:sub:0');
    press('ed:remove');
    expect(subs(0)).toEqual([]);
    expect(tabs()[0]).toContain('part:settings');
  });

  it('renames what is chosen, by typing or dictating, and sets its width and place', () => {
    const { press, type, editor } = open();
    press(`ed:pick:${idOf('comfort.recentre')}`);
    press('ed:rename');
    expect(editor.typing()).not.toBeNull();
    type('Sit straight');
    press('ed:done');
    press('ed:width:third');
    const at = currentProfile()!.tabs[0]!.items.find((i) => i.use === 'comfort.recentre');
    expect(at).toMatchObject({ name: 'Sit straight', width: 'third' });
    expect(editor.typing()).toBeNull();
    press('ed:zone:dock');
    expect(currentProfile()!.dock.map((i) => i.use)).toContain('comfort.recentre');
  });

  it('finds what is typed', () => {
    const { press, type, there } = open();
    press('ed:search');
    type('game table');
    expect(there('ed:add:room.game_table')).toBe(true);
    press('ed:clear');
    expect(there('ed:add:part:talk')).toBe(true);
  });

  it('never changes Default, and has no handle on it', () => {
    const { press, there } = open(DEFAULT_PROFILE);
    expect(currentProfile()).toBeNull();
    expect(there('ed:undo')).toBe(false);
    expect(there(`ed:ask:${DEFAULT_PROFILE}`)).toBe(false);
    press('ed:tab:1');
    press('ed:new:default');
    expect(currentProfile()?.name).toBe('My menu 2');
    expect(there('ed:ask:' + currentProfile()!.id)).toBe(true);
  });

  it('switches at the bottom, adds with the plus from a copy or from nothing, and deletes with the cross once asked', () => {
    const { press, there } = open();
    press(`ed:menu:${DEFAULT_PROFILE}`);
    expect(chosenProfile()).toBe(DEFAULT_PROFILE);
    press('ed:new');
    expect(there(`ed:new:${profiles()[0]!.id}`)).toBe(true);
    press('ed:new:blank');
    expect(tabs()).toEqual([[]]);
    const { id } = currentProfile()!;
    press(`ed:ask:${id}`);
    expect(profiles()).toHaveLength(2);
    press(`ed:delete:${id}`);
    expect(profiles()).toHaveLength(1);
    expect(chosenProfile()).toBe(DEFAULT_PROFILE);
  });

  it('shows the menu that is put on the wrist elsewhere, and paints nothing while nothing changes', () => {
    const { draw, there, press, close } = open();
    expect(draw()).toBe(false);
    chooseProfile(DEFAULT_PROFILE);
    expect(draw()).toBe(true);
    expect(there('ed:add_tab')).toBe(false);
    press('ed:close');
    expect(close).toHaveBeenCalledOnce();
  });
});

const outside = ({ rect: r }: Widget): boolean => r.x < 0 || r.y < 0 || r.x + r.w > EDITOR_W + 0.01 || r.y + r.h > EDITOR_H + 0.01;
const apart = (a: Widget['rect'], b: Widget['rect']): boolean => a.x + a.w <= b.x + 0.01 || b.x + b.w <= a.x + 0.01 || a.y + a.h <= b.y + 0.01 || b.y + b.h <= a.y + 0.01;
/** The pairs that lie on each other, but for a cross in the corner of its menu's name. */
const overlaps = (widgets: readonly Widget[]): string[] =>
  widgets.flatMap((a, i) => widgets.slice(i + 1).flatMap((b) => (apart(a.rect, b.rect) || a.target === b.target?.replace('ed:ask:', 'ed:menu:') ? [] : [`${a.target} over ${b.target}`])));

describe('where its controls are', () => {
  it('keeps every control on its half and off the others, for as many menus and tabs as there can be', async () => {
    const { editorLayout } = await import('../xr/menu/editorPage.ts');
    const { profileView } = await import('./profileView.ts');
    const { copyOfDefault } = await import('./menuDocument.ts');
    const profile = { ...copyOfDefault('M'), tabs: Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, name: `Tab ${i}`, items: [], ...(i === 0 ? { tabs: Array.from({ length: 6 }, (_s, n) => ({ id: `s${n}`, name: `Sub ${n}`, items: copyOfDefault('M').tabs[0]!.items.map((it) => ({ ...it, id: `${n}${it.id}` })) })) } : {}) })) };
    const own = profileView(profile, model());
    const zones = [...profile.tabs.map((t) => ({ id: t.id, label: t.name, on: false })), { id: 'dock', label: 'Bottom bar', on: true }];
    const base = { state: fullMenuState(), own, locked: false, at: { tab: 0, sub: 1 }, page: 0, selected: null, canAddMenu: true, canAddTab: true, canAddSub: true, canUndo: true, canRedo: true, said: '' };
    const panes = [
      { kind: 'item' as const, name: 'X', typing: null, width: 'half' as const, tall: false, zones, subs: zones.slice(0, 6), note: 'What it does' },
      { kind: 'tab' as const, name: 'X', typing: null, removable: true, sub: true, into: zones.slice(1, 10), canLift: true, note: 'Why' },
      { kind: 'new' as const, from: Array.from({ length: 9 }, (_, i) => ({ id: `m${i}`, name: `Menu ${i}` })) },
      { kind: 'list' as const, query: '', searching: false, sections: Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, label: `Section ${i}` })), section: 's0', rows: Array.from({ length: 30 }, (_, i) => ({ use: `a.b${i}`, name: `Thing ${i}`, on: false })), page: 1 },
    ];
    for (const pane of panes) {
      for (const count of [1, 2, 10]) {
        const menus = Array.from({ length: count }, (_, i) => ({ id: `m${i}`, name: `Menu ${i}`, locked: i === 0, chosen: i === 1 }));
        const layout: EditorLayout = editorLayout({ ...base, menus, pane });
        const pressed = layout.widgets.filter((w) => w.target);
        expect(pressed.filter(outside).map((w) => w.target)).toEqual([]);
        expect(overlaps(pressed), pane.kind).toEqual([]);
      }
    }
  });
});
