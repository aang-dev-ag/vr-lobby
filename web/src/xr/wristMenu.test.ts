import { Euler, Quaternion, Vector3, NoColorSpace, type ShaderMaterial, type Vector4 } from 'three';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EMPTY_VIEW } from '../diag/diagnostics.ts';
import { BACKDROPS, DEFAULT_BACKDROP_ID, findBackdrop } from '../scene/backdrops.ts';
import { isControlMessage } from '../protocol/controlMessages.ts';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import type { HandPose } from './hands.ts';
import { fullMenuState, menuState, settingsMenu } from './menu/menuState.testhelper.ts';
import { fetchBook } from './menu/book.ts';
import { INITIAL_UI, viewRect, widgetAt, type MenuUi } from './menu/menuUi.ts';
import { MENU_H, MENU_W, layoutMenu } from './menu/pages.ts';
import { TAB_PAGES, type OwnMenu, type OwnPart, type OwnPlace, type MenuState, type MenuTarget, type MenuView } from './menu/types.ts';
import { widgetKey, type Widget } from './menu/widgets.ts';
import { menuPanel, migratePinnedViews, pressMenu, type MenuActions } from './menu/wiring.ts';
import { WristMenu, backTurnedToFace } from './wristMenu.ts';

beforeAll(fetchBook);

const VIEWS: readonly MenuView[] = ['menu', ...TAB_PAGES, 'status'];

const layout = (view: MenuView, state: MenuState = menuState(), ui: Partial<MenuUi> = {}, worn = true): Widget[] =>
  layoutMenu(view, { ...INITIAL_UI, ...ui }, state, { worn, diagReady: true });
const targets = (widgets: readonly Widget[]): MenuTarget[] => widgets.flatMap((w) => (w.target ? [w.target] : []));

describe('backdrops', () => {
  it('have unique ids that are valid on the wire', () => {
    expect(new Set(BACKDROPS.map((b) => b.id)).size).toBe(BACKDROPS.length);
    expect(findBackdrop(DEFAULT_BACKDROP_ID)).not.toBeNull();
    for (const b of BACKDROPS) expect(isControlMessage({ type: 'backdrop_change', backdrop: b.id })).toBe(true);
  });
});

/** The menu of a player who has every setting in it, on each kind of its Settings page. */
const SETTINGS_STATES = (['first', 'tab', 'found', 'searching', 'nothing'] as const).map((where) => menuState({ settings: settingsMenu(where) }));

const SUBS: readonly OwnPlace[] = [
  { id: 's0', label: 'Find', parts: [{ id: 'sf', width: 'full', kind: 'find', label: 'Find' }] },
  { id: 's1', label: 'Clips', parts: [{ id: 'sc', width: 'full', kind: 'page', page: 'clipboard', label: 'Clipboard' }] },
  ...Array.from({ length: 4 }, (_, i) => ({ id: `s${i + 2}`, label: `Sub ${i}`, parts: [] })),
];

/** A menu of the player's own with every kind of thing on it, in every width, and one that is not there. */
const OWN: OwnMenu = {
  tabs: [
    {
      id: 't0',
      label: 'All',
      parts: [
        { id: 'p0', width: 'half', kind: 'settings', label: 'All settings' },
        { id: 'p1', width: 'half', kind: 'find', label: 'Find' },
        { id: 'p2', width: 'full', kind: 'heading', text: 'Hear' },
        ...settingsMenu('tab').rows.flatMap((row, i): OwnPart[] => (row.kind === 'heading' ? [] : (row.kind === 'text' ? (['full'] as const) : (['full', 'half', 'third'] as const)).map((width) => ({ id: `r${i}${width}`, width, kind: 'setting' as const, row: 'key' in row ? { ...row, key: `${width}.${row.key}` } : row })))),
        { id: 'o1', width: 'full', tall: true, kind: 'open', section: 'setup', label: 'Setup', about: '1 thing to do', calls: true },
        { id: 'o2', width: 'half', kind: 'open', section: 'sound', label: 'Sound', about: '', calls: false },
        { id: 'o3', width: 'half', kind: 'page', page: 'status', label: 'Connection', about: 'Frame rate' },
        { id: 'p3', width: 'third', kind: 'space' },
        { id: 'p4', width: 'third', kind: 'missing', label: 'Gone' },
        { id: 'p5', width: 'full', kind: 'list', label: 'Games', rows: Array.from({ length: 7 }, (_, i) => ({ kind: 'toggle' as const, key: `games.saved.g${i}`, label: `Game ${i}`, on: false })) },
      ],
    },
    { id: 't1', label: 'Clipboard', parts: [{ id: 'c', width: 'full', kind: 'page', page: 'clipboard', label: 'Clipboard' }] },
    ...Array.from({ length: 5 }, (_, i) => ({ id: `e${i}`, label: `Empty ${i}`, parts: [], ...(i === 1 ? { tabs: SUBS } : {}) })),
  ],
  dock: [
    { id: 'd0', width: 'half', kind: 'mic' },
    { id: 'd1', width: 'full', kind: 'talk' },
    { id: 'd2', width: 'half', kind: 'page', page: 'agent', label: 'Personas' },
  ],
  problem: '',
};

const PERSONAS_TAB: OwnMenu['tabs'][number] = { id: 'p', label: 'Personas', parts: [{ id: 'a', width: 'full', kind: 'page', page: 'agent', label: 'Personas' }] };

/** Every page in every one of its states, with all that can be on it. */
function everyLayout(): Array<{ name: string; view: MenuView; widgets: Widget[] }> {
  const out: Array<{ name: string; view: MenuView; widgets: Widget[] }> = [];
  const insides: Array<Partial<MenuUi>> = [
    {},
    { roster: { ...INITIAL_UI.roster, page: 1 } },
    { roster: { ...INITIAL_UI.roster, at: 'library' } },
    { roster: { ...INITIAL_UI.roster, at: 'instance', of: 'c1' } },
    { roster: { ...INITIAL_UI.roster, at: 'persona', of: 'scout' } },
    { roster: { ...INITIAL_UI.roster, at: 'persona', of: 'scout', asked: ['scout'] } },
    { roster: { ...INITIAL_UI.roster, at: 'copies', of: 'scout' } },
    { roster: { ...INITIAL_UI.roster, at: 'copies', page: 1 } },
    { roster: { ...INITIAL_UI.roster, at: 'copies', picked: ['c1', 'c5'] } },
    { roster: { ...INITIAL_UI.roster, at: 'copies', asked: ['c1'] } },
    { roster: { ...INITIAL_UI.roster, at: 'new' } },
    { roster: { ...INITIAL_UI.roster, at: 'more' } },
    { clipboardPage: 1 },
    { clipboardView: 'h0' },
    { clipboardTab: 'pictures' },
    { clipboardTab: 'pictures', picturePage: 1 },
    { clipboardTab: 'pictures', pictureView: 's0' },
    { diagTab: 'fix' },
    { settingsPage: 1 },
    { settingsPage: 2 },
    { settingsPage: 3 },
    { ownTab: 1 },
    { ownTab: 2 },
    { ownTab: 3 },
    { ownTab: 3, ownSubs: { 3: 1 } },
    { ownSettings: true },
    { choosing: 'half.speech.tts.voice' },
    { armed: 'room.leave_vr' },
  ];
  for (const inside of insides) {
    for (const view of VIEWS) {
      for (const page of view === 'menu' ? [...TAB_PAGES, 'status' as const] : [view]) {
        for (const state of [menuState(), fullMenuState(), ...SETTINGS_STATES, menuState({ own: OWN }), { ...fullMenuState(), own: OWN, settings: settingsMenu('tab') }]) {
          out.push({ name: `${view}/${page} ${JSON.stringify(inside)}`, view, widgets: layout(view, state, { ...inside, page }) });
        }
      }
    }
  }
  return out;
}

describe('wrist menu layout', () => {
  it('keeps everything inside its view, and nothing on top of anything else', () => {
    for (const { name, view, widgets } of everyLayout()) {
      const area = viewRect(view);
      for (const [i, { rect: r }] of widgets.entries()) {
        expect(r.x >= area.x && r.x + r.w <= area.x + area.w, `${name}: ${widgetKey(widgets[i]!)}`).toBe(true);
        expect(r.y >= area.y && r.y + r.h <= area.y + area.h, `${name}: ${widgetKey(widgets[i]!)}`).toBe(true);
        for (const other of widgets.slice(i + 1)) {
          const o = other.rect;
          const apart = r.x + r.w <= o.x || o.x + o.w <= r.x || r.y + r.h <= o.y || o.y + o.h <= r.y;
          expect(apart, `${name}: ${widgetKey(widgets[i]!)} over ${widgetKey(other)}`).toBe(true);
        }
      }
    }
  });

  it('can press each target where it is drawn, and each has one place', () => {
    for (const { name, widgets } of everyLayout()) {
      const all = targets(widgets);
      expect(new Set(all).size, name).toBe(all.length);
      for (const w of widgets) {
        if (!w.target) continue;
        const u = (w.rect.x + w.rect.w / 2) / MENU_W;
        const v = (w.rect.y + w.rect.h / 2) / MENU_H;
        expect(widgetAt(widgets, u, v)?.target, name).toBe(w.target);
      }
    }
  });

  it('has the tabs, the status line, the mic and the talk button on every page', () => {
    for (const page of [...TAB_PAGES, 'status'] as const) {
      const found = targets(layout('menu', menuState(), { page }));
      for (const target of ['tab:quick', 'tab:agent', 'tab:clipboard', 'tab:status', 'mic', 'talk_to_agent', 'pull:menu', `pull:${page}`] as const) {
        expect(found, page).toContain(target);
      }
    }
  });

  it('has each thing on one page only', () => {
    const seen = new Map<MenuTarget, string>();
    for (const page of [...TAB_PAGES, 'status'] as const) {
      for (const target of targets(layout(page, fullMenuState()))) {
        expect(seen.get(target), target).toBeUndefined();
        seen.set(target, page);
      }
    }
    expect(seen.get('config')).toBe('quick');
    expect(seen.get('config_search')).toBe('quick');
    expect(seen.get('set:comfort.recentre=run')).toBe('quick');
    expect(seen.get('set:sound.friend_volume=150')).toBe('quick');
    expect(seen.get('diag_tab:fix')).toBe('status');
  });

  it('offers the big menu first, and each quick setting as a press that changes it', () => {
    const found = targets(layout('quick', fullMenuState()));
    expect(found).toContain('config');
    expect(found).toContain('set:sound.friend_volume=50');
    // A switch is pressed to the other side of where it stands.
    expect(found).toContain('set:screens.show.s0=on');
    expect(found).toContain('set:screens.show.s1=off');
    // What does not fit is left to the big menu, and said so.
    expect(found).not.toContain('set:screens.show.s6=on');
    expect(layout('quick', fullMenuState()).some((w) => w.kind === 'text' && w.text === '3 more under All settings')).toBe(true);
  });

  it('is the whole of the settings for a player who has them in one place: its first page, in pages of its own', () => {
    const state = menuState({ settings: settingsMenu('first') });
    const first = layout('menu', state);
    expect(first.find((w) => w.kind === 'tab')).toMatchObject({ target: 'tab:quick', label: 'Settings', active: true });
    expect(first.find((w) => w.kind === 'grip' && w.target === 'pull:quick')).toMatchObject({ label: 'Settings' });
    const found = targets(first);
    // No way to another window: what there is to find and to open is here.
    expect(found).not.toContain('config');
    expect(found).toContain('config_search');
    for (const tab of ['sound', 'setup', 'network']) expect(found).toContain(`cfg:tab:${tab}`);
    expect(first.some((w) => w.kind === 'text' && w.text === 'Not changed: it is a number from 100 to 220')).toBe(true);
    expect(first.some((w) => w.kind === 'text' && w.text === 'At hand')).toBe(true);
    // A player who has not chosen so has the Home page as it was.
    expect(layout('menu', fullMenuState()).find((w) => w.kind === 'tab')).toMatchObject({ target: 'tab:quick', label: 'Home' });
    expect(targets(layout('menu', fullMenuState()))).toContain('config');
  });

  it('has every kind of setting on a tab’s page, each pressed to what it becomes', () => {
    const state = menuState({ settings: settingsMenu('tab') });
    const all = new Set<MenuTarget>();
    let pages = 0;
    for (let page = 0; page < 20; page++) {
      const found = targets(layout('menu', state, { settingsPage: page }));
      found.forEach((t) => all.add(t));
      pages = page + 1;
      if (!found.includes('cfg_page:next')) break;
    }
    expect(pages).toBeGreaterThan(2);
    for (const target of [
      'cfg:back',
      'set:sound.microphone=off',
      'set:speech.stt.language=de',
      'set:sound.friend_volume=150',
      'set:comfort.height_cm=169',
      'cfg:edit:profile.name',
      // The one being typed into is pressed to keep what was typed.
      'cfg:done',
      'set:sound.restart=run',
      'set:speech.tts.voice=v0',
      'set:speech.tts.voice=v22',
      'set:screens.show.s8=on',
    ] as const) {
      expect(all, target).toContain(target);
    }
    // Where a number ends there is nothing to press.
    expect([...all].some((t) => t.startsWith('set:comfort.height_cm=') && t !== 'set:comfort.height_cm=169')).toBe(false);
    expect(all).not.toContain('cfg:edit:pc.helper_address');
    // A page past the last shows the last.
    expect(targets(layout('menu', state, { settingsPage: 99 }))).toContain('cfg_page:prev');
  });

  it('never leaves a heading at the foot of a page, apart from what it stands over', () => {
    const state = menuState({ settings: settingsMenu('tab') });
    for (let page = 0; page < 20; page++) {
      const widgets = layout('menu', state, { settingsPage: page });
      const body = widgets.filter((w) => w.rect.y >= 356 && w.rect.y < 960 && !(w.target ?? '').startsWith('cfg_page'));
      const last = body.reduce((low, w) => (w.rect.y > low.rect.y ? w : low), body[0]!);
      if (targets(widgets).includes('cfg_page:next')) expect(last.kind === 'text' && last.style === 'heading', `page ${page}`).toBe(false);
      else break;
    }
  });

  it('shows what a search found on the same page, with where each is, and the way back', () => {
    const found = layout('menu', menuState({ settings: settingsMenu('found') }));
    expect(targets(found)).toContain('cfg:back');
    expect(found.find((w) => w.target === 'config_search')).toMatchObject({ label: 'my friend is too quiet' });
    expect(found.find((w) => w.target === 'set:sound.microphone=off')).toMatchObject({ status: 'Sound › What you hear' });
    expect(targets(found).some((t) => t.startsWith('cfg:tab:'))).toBe(false);
    const listening = layout('menu', menuState({ settings: settingsMenu('searching') }));
    expect(listening.find((w) => w.target === 'config_search')).toMatchObject({ tone: 'on' });
    const nothing = layout('menu', menuState({ settings: settingsMenu('nothing') }));
    expect(nothing.some((w) => w.kind === 'text' && w.text.startsWith('Nothing found for “xyzzy”'))).toBe(true);
  });

  it('says nothing of agents', () => {
    // As the app words them (agents/talk/talkControl.ts), over the helper's made-up entries.
    const full = fullMenuState();
    const states: MenuState[] = [{ ...full, clipboard: { ...full.clipboard, items: full.clipboard.items.map((i) => ({ ...i, where: 'Sent' })) } }, menuState({ pictures: [] })];
    for (const paired of [false, true]) {
      for (const link of ['off', 'connected', 'unreachable', 'unauthorized'] as const) states.push(menuState({ agent: { on: paired, paired, link, count: 2 } }));
    }
    const inside: Array<Partial<MenuUi>> = [{}, { clipboardTab: 'pictures' }];
    for (const ui of inside) {
      for (const page of [...TAB_PAGES, 'status'] as const) {
        for (const state of states) {
          const words = layout('menu', state, { ...ui, page }).flatMap((w) => Object.entries(w).filter(([k]) => ['label', 'status', 'text', 'title', 'hint'].includes(k)).map(([, v]) => String(v)));
          expect(words.filter((word) => /agent/i.test(word)), `${page} ${JSON.stringify(ui)}`).toEqual([]);
        }
      }
    }
  });

  it('has Undo and Clear beside the talk button once something was dictated', () => {
    expect(targets(layout('menu'))).not.toContain('dictation_undo');
    const row = layout('menu', fullMenuState()).filter((w) => ['mic', 'talk_to_agent', 'dictation_undo', 'dictation_clear'].includes(w.target ?? ''));
    expect(row.map((w) => w.target)).toEqual(['mic', 'talk_to_agent', 'dictation_undo', 'dictation_clear']);
    expect(new Set(row.map((w) => w.rect.y)).size).toBe(1);
  });

  const roster = (more: Partial<MenuUi['roster']>, state = fullMenuState(), view: MenuView = 'menu') => targets(layout(view, state, { page: 'agent', roster: { ...INITIAL_UI.roster, ...more } }));

  it('lists standing instances in the room and persona recipes under All with explicit actions', () => {
    expect(roster({})).toEqual(expect.arrayContaining(['roster_ui:room', 'roster_ui:library', 'roster_ui:instance:c1', 'roster:studio', 'roster_ui:more']));
    const library = roster({ at: 'library' });
    expect(library).toEqual(expect.arrayContaining(['roster_ui:persona:scout', 'roster_ui:copies:scout', 'roster_ui:new', 'roster_ui:more']));
    const nobody = { ...fullMenuState(), roster: { ...fullMenuState().roster!, instances: [] } };
    expect(roster({}, nobody)).toContain('roster:add:scout');
    expect(roster({ at: 'more' })).toEqual(expect.arrayContaining(['roster:studio', 'roster:activity', 'roster:cleanup', 'roster_ui:copies:', 'open:personas', 'agent_picture']));
    // On a menu with no tab for the clipboard, it leads there. By itself in the room it cannot.
    const own = { ...fullMenuState(), own: { ...OWN, tabs: [PERSONAS_TAB] } };
    expect(targets(layout('menu', own))).toContain('tab:clipboard');
    expect(targets(layout('agent', own))).not.toContain('tab:clipboard');
  });

  it('offers to bring one that stayed in another room into this one', () => {
    const state = fullMenuState();
    const instances = state.roster!.instances.map((i) => (i.of === 'scout' && i.state === 'room' ? { ...i, talk: 'c1', elsewhere: true as const } : i));
    const there = { ...state, roster: { ...state.roster!, instances } };
    expect(roster({ at: 'library' }, there)).toContain('roster:come:c1');
    expect(roster({ at: 'instance', of: 'c1' }, there)).toContain('roster:come:c1');
  });

  it('shows quick actions on the instance card and instances first on the persona card', () => {
    const inst = roster({ at: 'instance', of: 'c1' });
    expect(inst).toEqual(expect.arrayContaining(['roster:chat:c1', 'roster:call:c1', 'roster:refresh:c1', 'roster:pause:c1', 'roster:edit:scout', 'roster:away:c1']));
    const page = roster({ at: 'persona', of: 'scout' });
    expect(page).toEqual(expect.arrayContaining(['roster_ui:instance:c1', 'roster:edit:scout', 'roster_ui:ask:scout', 'roster:add:scout']));
    // Deleted meanwhile, the list is back.
    expect(roster({ at: 'persona', of: 'gone' })).toContain('roster_ui:instance:c1');
  });

  it('lists the copies, those in the room first, to inspect, send away and bring back', () => {
    const first = roster({ at: 'copies', of: 'scout' });
    expect(first).toEqual(expect.arrayContaining(['roster_ui:instance:c1', 'roster_ui:select', 'roster:add:scout']));
    expect(first).not.toContain('roster:back:c1');
    expect(roster({ at: 'copies', of: 'scout', page: 1 })).toContain('roster_ui:instance:c7');
  });

  it('asks before it deletes', () => {
    const copies = roster({ at: 'copies', asked: ['c1', 'c5'] });
    expect(copies).toEqual(expect.arrayContaining(['roster:delete:c1,c5', 'roster_ui:keep']));
    expect(copies).not.toContain('roster:open:c1');
    expect(roster({ at: 'persona', of: 'scout', asked: ['scout'] })).toContain('roster:drop:scout');
  });

  it('says on the tab that leads to them that there are new pictures', () => {
    const state = { ...fullMenuState(), own: { ...OWN, tabs: [PERSONAS_TAB] } };
    state.pictures = [{ ...state.pictures[0]!, unseen: true }];
    expect(layout('menu', state).some((w) => w.kind === 'choice' && w.label === 'Personas (1 new)')).toBe(true);
  });

  it('gives a page that stands by itself no grip, and no tabs', () => {
    const found = targets(layout('quick', fullMenuState(), {}, false));
    expect(found.some((t) => t.startsWith('pull:') || t.startsWith('tab:'))).toBe(false);
    expect(found).toContain('config');
  });

  it('pages through clipboard history and falls back to the list if the viewed item is deleted', () => {
    const state = fullMenuState();
    const first = targets(layout('clipboard', state));
    expect(first).toContain('clipboard_view:h0');
    expect(first).toContain('clipboard_tab:pictures');
    expect(first).toContain('clipboard_paste:h0');
    expect(first).toContain('clipboard_delete:h0');
    expect(first).toContain('clipboard_clear');
    expect(first).toContain('clipboard_page:next');
    expect(first).not.toContain('clipboard_view:h4');
    expect(first).not.toContain('clipboard_page:prev');

    const second = targets(layout('clipboard', state, { clipboardPage: 1 }));
    expect(second).toContain('clipboard_view:h4');
    expect(second).toContain('clipboard_page:prev');
    expect(second).not.toContain('clipboard_page:next');

    const detail = targets(layout('clipboard', state, { clipboardView: 'h0' }));
    expect(detail).toEqual(['pull:clipboard', 'clipboard_back', 'clipboard_paste:h0', 'clipboard_delete:h0']);

    const withoutH0 = { ...state, clipboard: { ...state.clipboard, items: state.clipboard.items.slice(1) } };
    expect(targets(layout('clipboard', withoutH0, { clipboardView: 'h0' }))).toContain('clipboard_view:h1');
  });
});

describe('a menu of the player’s own', () => {
  const state = menuState({ own: OWN });

  it('has their tabs and their bar in place of the room’s, and says nothing of what is gone', () => {
    const found = layout('menu', state);
    expect(targets(found).filter((t) => t.startsWith('own_tab:'))).toHaveLength(7);
    // The status line, and the page that stands in the bar.
    expect(targets(found).filter((t) => t.startsWith('tab:'))).toEqual(['tab:status', 'tab:agent']);
    expect(targets(found)).toEqual(expect.arrayContaining(['pull:menu', 'mic', 'talk_to_agent', 'config', 'config_search']));
    for (let page = 0; page < 12; page++) expect(layout('menu', state, { settingsPage: page }).some((w) => w.kind === 'button' && w.label === 'Gone')).toBe(false);
  });

  it('puts halves and thirds side by side', () => {
    const [all, find] = (['config', 'config_search'] as const).map((t) => layout('menu', state).find((w) => w.target === t)!.rect);
    expect(all!.y).toBe(find!.y);
    expect(all!.x).toBeLessThan(find!.x);
  });

  it('shows a page whole where it is alone on a tab, and opens one over the tabs with a way back', () => {
    expect(targets(layout('menu', state, { ownTab: 1 }))).toContain('clipboard_tab:pictures');
    const opened = targets(layout('menu', state, { page: 'status' }));
    expect(opened).toContain('tab:quick');
    expect(opened).toContain('diag_tab:fix');
    const settings = targets(layout('menu', { ...state, settings: settingsMenu('first') }, { ownSettings: true }));
    expect(settings).toContain('tab:quick');
    expect(settings).toContain('cfg:tab:sound');
  });
});

describe('a tab with sub tabs', () => {
  it('has them in a line under the tabs, and what is on the open one under that', () => {
    const own = menuState({ own: OWN });
    const first = layout('menu', own, { ownTab: 3 });
    expect(targets(first).filter((t) => t.startsWith('own_sub:'))).toHaveLength(6);
    expect(targets(first)).toContain('config_search');
    expect(first.find((w) => w.target === 'config_search')!.rect.y).toBeGreaterThan(first.find((w) => w.target === 'own_sub:0')!.rect.y);
    // A page of the room's menu is whole on a sub tab as on a tab.
    expect(targets(layout('menu', own, { ownTab: 3, ownSubs: { 3: 1 } }))).toContain('clipboard_tab:pictures');
    expect(targets(layout('menu', own)).some((t) => t.startsWith('own_sub:'))).toBe(false);
  });
});

describe('what a press on the menu does', () => {
  it('goes to the app by its kind', () => {
    const calls: string[] = [];
    const actions = new Proxy({}, { get: (_, key) => (value?: string) => calls.push(`${String(key)} ${value ?? ''}`.trim()) }) as MenuActions;
    for (const target of ['mic', 'config', 'set:games.saved.a:b=on', 'pull:quick'] as const) pressMenu(target, actions);
    expect(calls).toEqual(['mic', 'config', 'set games.saved.a:b=on', 'pull quick']);
  });

  it('knows the panels an older build left standing by their new names', () => {
    expect(JSON.parse(migratePinnedViews('["menu","games","try","backgrounds","screen","diagnostics","settings","agent","hosted"]'))).toEqual(
      ['menu', 'quick', 'status', 'agent', 'hosted'],
    );
    for (const odd of ['', 'x', '{}']) expect(migratePinnedViews(odd)).toBe(odd);
  });

  it('has no panel for a name it does not know', () => {
    const deps = { state: () => null, press: () => {} };
    expect(menuPanel('games', deps)).toBeNull();
    expect(menuPanel('constructor', deps)).toBeNull();
  });
});

describe('wrist menu gesture', () => {
  const head = new Vector3(0, 1.6, 0);
  const pose = (euler: Euler, joints: boolean, wristPos: Vec3Tuple = [0, 1.25, -0.35]): HandPose => ({
    wristPos,
    wristQuat: new Quaternion().setFromEuler(euler).toArray() as QuatTuple,
    joints: joints ? new Float32Array(72) : null,
  });

  const tilt = Math.PI / 4;

  it('opens for the back of a tracked hand, but not the palm', () => {
    expect(backTurnedToFace('left', pose(new Euler(tilt, 0, 0), true), head)).toBe(true);
    expect(backTurnedToFace('left', pose(new Euler(0, 0, Math.PI), true), head)).toBe(false);
  });

  it('works with the hand off to the side', () => {
    // Back of the hand up and inwards, towards the face.
    const hand = pose(new Euler(0, 0, -tilt), true, [-0.4, 1.2, 0]);
    expect(backTurnedToFace('left', hand, head)).toBe(true);
  });

  it('stays closed for a flat hand pointing ahead or resting on the lap', () => {
    const flat = new Euler(0, 0, 0);
    const lap: Vec3Tuple = [-0.1, 0.95, -0.2];
    expect(backTurnedToFace('left', pose(flat, true), head)).toBe(false);
    expect(backTurnedToFace('left', pose(flat, true, lap), head)).toBe(false);
    // Laying the hand down also closes an open menu.
    expect(backTurnedToFace('left', pose(flat, true, lap), head, true)).toBe(false);
  });

  it('tolerates more drift once open, but closes when the hand turns away', () => {
    const drifted = pose(new Euler(tilt + 0.75, 0, 0), true);
    expect(backTurnedToFace('left', drifted, head)).toBe(false);
    expect(backTurnedToFace('left', drifted, head, true)).toBe(true);
    expect(backTurnedToFace('left', pose(new Euler(tilt + 1.2, 0, 0), true), head, true)).toBe(false);
  });

  it('mirrors the controller grip for left and right', () => {
    expect(backTurnedToFace('left', pose(new Euler(tilt, 0, -Math.PI / 2), false), head)).toBe(true);
    expect(backTurnedToFace('right', pose(new Euler(tilt, 0, Math.PI / 2), false), head)).toBe(true);
    // Palm towards the face, or held normally: closed.
    expect(backTurnedToFace('left', pose(new Euler(tilt, 0, Math.PI / 2), false), head)).toBe(false);
    expect(backTurnedToFace('left', pose(new Euler(0, 0, 0), false), head)).toBe(false);
  });
});

function stubCanvas() {
  const clearRect = vi.fn();
  const noop = () => {};
  const grad = { addColorStop: noop };
  const ctx = {
    clearRect,
    fillRect: noop,
    beginPath: noop,
    roundRect: noop,
    rect: noop,
    arc: noop,
    moveTo: noop,
    lineTo: noop,
    clip: noop,
    save: noop,
    restore: noop,
    fill: noop,
    stroke: noop,
    fillText: noop,
    drawImage: noop,
    createLinearGradient: () => grad,
  };
  vi.stubGlobal('document', {
    createElement: () => ({ width: 0, height: 0, getContext: () => ctx }),
  });
  return { clearRect };
}

describe('wrist menu in use', () => {
  afterEach(() => void vi.unstubAllGlobals());

  const head = new Vector3(0, 1.6, 0);
  const hand: HandPose = {
    wristPos: [0, 1.25, -0.35],
    wristQuat: new Quaternion().setFromEuler(new Euler(Math.PI / 4, 0, 0)).toArray() as QuatTuple,
    joints: new Float32Array(72),
  };
  const hands = { left: hand, right: null };
  const idle = { left: false, right: false };

  function open(state: MenuState, pressed: MenuTarget[] = []) {
    const { clearRect } = stubCanvas();
    const menu = new WristMenu((t) => pressed.push(t));
    menu.setState(state);
    menu.update(0.25, hands, head, idle);
    const aimAt = (target: MenuTarget): number | null => {
      const p = menu.targetPosition(target);
      if (!p) return null;
      return menu.aim('right', new Vector3(p[0], p[1], p[2]! + 0.5), new Vector3(0, 0, -1));
    };
    const press = (target: MenuTarget) => {
      expect(aimAt(target), target).not.toBeNull();
      menu.press();
      menu.release('right');
      menu.update(0.016, hands, head, idle);
    };
    const face = menu.object.children[0]!.children[0] as unknown as { material: ShaderMaterial };
    return { menu, clearRect, aimAt, press, mat: face.material };
  }

  it('changes its page by itself, and passes everything else on', () => {
    const pressed: MenuTarget[] = [];
    const { menu, press } = open(fullMenuState(), pressed);
    expect(menu.side).toBe('left');
    expect(menu.page).toBe('quick');
    press('config');
    press('set:screens.show.s0=on');
    press('tab:agent');
    // What only changes the page stays with the menu.
    press('roster_ui:instance:c1');
    press('roster:chat:c1');
    press('roster_ui:room');
    press('roster_ui:library');
    press('roster_ui:persona:scout');
    press('roster_ui:copies:scout');
    press('roster_ui:select');
    press('roster_ui:tick:c1');
    press('roster_ui:tick:c2');
    press('roster_ui:ask:c1,c2');
    press('roster:delete:c1,c2');
    expect(menu.targetPosition('roster_ui:instance:c1')).not.toBeNull();
    press('mic');
    press('pull:agent');
    expect(pressed).toEqual(['config', 'set:screens.show.s0=on', 'roster:chat:c1', 'roster:delete:c1,c2', 'mic', 'pull:agent']);
    menu.dispose();
  });

  it('navigates clipboard history and emits paste, delete, and clear actions', () => {
    const pressed: MenuTarget[] = [];
    const { menu, press } = open(fullMenuState(), pressed);
    press('tab:clipboard');
    expect(menu.page).toBe('clipboard');
    press('clipboard_page:next');
    expect(menu.targetPosition('clipboard_view:h4')).not.toBeNull();
    press('clipboard_page:prev');
    press('clipboard_view:h0');
    expect(menu.targetPosition('clipboard_back')).not.toBeNull();
    press('clipboard_paste:h0');
    press('clipboard_delete:h0');
    press('clipboard_back');
    press('clipboard_clear');
    expect(pressed).toEqual(['clipboard_paste:h0', 'clipboard_delete:h0', 'clipboard_clear']);
    menu.dispose();
  });

  it('shows the pictures on the clipboard page, to attach or delete', () => {
    const pressed: MenuTarget[] = [];
    const { menu, press } = open(fullMenuState(), pressed);
    press('tab:clipboard');
    press('clipboard_tab:pictures');
    press('picture_page:next');
    expect(menu.targetPosition('picture_view:s4')).not.toBeNull();
    press('picture_page:prev');
    press('picture_attach:s1');
    press('picture_view:s0');
    press('picture_delete:s0');
    press('picture_back');
    press('picture_clear');
    expect(pressed).toEqual(['picture_attach:s1', 'picture_delete:s0', 'picture_clear']);
    menu.dispose();
  });

  it('runs the clipboard page standalone when pulled off the wrist', () => {
    stubCanvas();
    const pressed: MenuTarget[] = [];
    const menu = new WristMenu((t) => pressed.push(t), false);
    menu.setState(fullMenuState());
    menu.renderView('clipboard');
    const found = layout('clipboard', fullMenuState(), {}, false);
    expect(found.some((w) => w.target?.startsWith('pull:') || w.target?.startsWith('tab:'))).toBe(false);
    const paste = found.find((w) => w.target === 'clipboard_paste:h0')!;
    const area = viewRect('clipboard');
    menu.pointAtView('clipboard', {
      u: (paste.rect.x + paste.rect.w / 2 - area.x) / area.w,
      v: (paste.rect.y + paste.rect.h / 2 - area.y) / area.h,
    });
    menu.press();
    menu.release();
    expect(pressed).toEqual(['clipboard_paste:h0']);
    menu.dispose();
  });

  it('has sliders that follow the pointer a step at a time, and tabs of its own', () => {
    const pressed: MenuTarget[] = [];
    const volume = { kind: 'number' as const, key: 'sound.v', label: 'Volume', shown: '50 %', down: '40', up: '60', range: { value: 50, min: 0, max: 100, step: 10 } };
    const own: OwnMenu = { tabs: [{ id: 'a', label: 'A', parts: [{ id: 'v', width: 'full', kind: 'setting', row: volume }] }, { id: 'b', label: 'B', parts: [] }], dock: [], problem: '' };
    const { menu, press } = open(menuState({ own }), pressed);
    const { rect } = layout('menu', menuState({ own })).find((w) => w.target === 'slide:sound.v')!;
    const at = (frac: number): void => menu.pointAtView('menu', { u: (rect.x + rect.w * frac) / MENU_W, v: (rect.y + rect.h / 2) / MENU_H });
    at(0.5);
    menu.press();
    at(0.52);
    expect(pressed).toEqual([]);
    at(1);
    menu.release();
    expect(pressed).toEqual(['set:sound.v=100']);
    press('own_tab:1');
    expect(menu.targetPosition('slide:sound.v')).toBeNull();
    expect(pressed).toHaveLength(1);
    menu.dispose();
  });

  it('opens a tab of the settings, and a long choice on a page of its own with the way back', () => {
    const pressed: MenuTarget[] = [];
    const voices = { kind: 'choice' as const, key: 'room.background', label: 'Background', value: 'v1', options: Array.from({ length: 30 }, (_, i) => ({ value: `v${i}`, name: `Sky ${i}` })) };
    const own: OwnMenu = { tabs: [{ id: 'a', label: 'A', parts: [{ id: 'v', width: 'half', kind: 'setting', row: voices }, { id: 's', width: 'half', kind: 'open', section: 'sound', label: 'Sound', about: '', calls: false }] }], dock: [], problem: '' };
    const { menu, press } = open(menuState({ own }), pressed);
    press('open:sound');
    press('own_choose:room.background');
    press('cfg_page:next');
    press('set:room.background=v29');
    press('own_choose:');
    expect(menu.targetPosition('open:sound')).not.toBeNull();
    expect(pressed).toEqual(['open:sound', 'set:room.background=v29']);
    menu.dispose();
  });

  it('takes an action that ends something only at the second press in a row', () => {
    const pressed: MenuTarget[] = [];
    const leave: OwnPart = { id: 'l', width: 'third', kind: 'setting', row: { kind: 'action', key: 'room.leave_vr', label: 'Leave VR', button: 'Leave', twice: true } };
    const own: OwnMenu = { tabs: [{ id: 'a', label: 'A', parts: [] }], dock: [{ id: 'm', width: 'third', kind: 'mic' }, leave], problem: '' };
    const { menu, press } = open(menuState({ own }), pressed);
    press('arm:room.leave_vr');
    press('mic');
    // Something else was pressed: it starts over.
    expect(menu.targetPosition('set:room.leave_vr=run')).toBeNull();
    press('arm:room.leave_vr');
    press('set:room.leave_vr=run');
    expect(pressed).toEqual(['mic', 'set:room.leave_vr=run']);
    menu.dispose();
  });

  it('comes back to the sub tab a tab was left on', () => {
    const { menu, press } = open(menuState({ own: OWN }));
    press('own_tab:3');
    press('own_sub:1');
    press('own_tab:0');
    press('own_tab:3');
    expect(menu.targetPosition('clipboard_tab:pictures')).not.toBeNull();
    menu.dispose();
  });

  it('opens again on the page it was on', () => {
    const { menu, press } = open(menuState());
    press('tab:clipboard');
    menu.hide();
    expect(menu.side).toBeNull();
    expect(menu.targetPosition('clipboard_tab:text')).toBeNull();
    menu.update(0.25, hands, head, idle);
    expect(menu.page).toBe('clipboard');
    expect(menu.targetPosition('clipboard_tab:text')).not.toBeNull();
    menu.dispose();
  });

  it('lights what is pointed at without repainting, and repaints only for what it shows', () => {
    const { menu, clearRect, aimAt, mat } = open(menuState());
    expect(clearRect).toHaveBeenCalledTimes(1);
    expect((mat.uniforms.uMap!.value as { colorSpace: string }).colorSpace).toBe(NoColorSpace);
    const hoverRect = mat.uniforms.uHoverRect!.value as Vector4;
    for (const target of ['config', 'mic', 'tab:clipboard'] as const) {
      expect(aimAt(target)).not.toBeNull();
      expect(hoverRect.z).toBeGreaterThan(0);
      menu.update(0.016, hands, head, idle);
    }
    menu.clearAim('right');
    expect(hoverRect.z).toBe(0);
    expect(clearRect).toHaveBeenCalledTimes(1);

    // What only the status page shows changes every second; on another page that paints nothing.
    menu.setState(menuState({ diagnostics: { ...EMPTY_VIEW, revision: 7 } }));
    menu.update(0.016, hands, head, idle);
    expect(clearRect).toHaveBeenCalledTimes(1);
    menu.setState(menuState({ mic: { muted: true, paused: false } }));
    menu.update(0.016, hands, head, idle);
    expect(clearRect).toHaveBeenCalledTimes(2);
    // The line of numbers at the top is on every page, so it does repaint.
    menu.setState(menuState({ mic: { muted: true, paused: false }, diagnostics: { ...EMPTY_VIEW, summary: '72 fps · all good' } }));
    menu.update(0.016, hands, head, idle);
    expect(clearRect).toHaveBeenCalledTimes(3);
    // Only the chip that has the numbers is drawn again.
    const chip = layout('menu').find((w) => w.kind === 'chip')!.rect;
    expect(clearRect).toHaveBeenLastCalledWith(chip.x, chip.y, chip.w, chip.h);
    menu.dispose();
  });

  it('presses on release over the same thing, but takes a panel off as the trigger goes down', () => {
    const pressed: MenuTarget[] = [];
    const { menu, aimAt } = open(menuState(), pressed);
    aimAt('mic');
    menu.press();
    expect(pressed).toEqual([]);
    // Let go by the hand that wears the menu, or away from the button, nothing happens.
    menu.release('left');
    aimAt('config');
    menu.release('right');
    expect(pressed).toEqual([]);
    aimAt('mic');
    menu.press();
    menu.release('right');
    expect(pressed).toEqual(['mic']);
    aimAt('pull:menu');
    menu.press();
    expect(pressed).toEqual(['mic', 'pull:menu']);
    menu.release('right');
    aimAt('mic');
    menu.press();
    menu.hide();
    menu.release('right');
    expect(pressed).toEqual(['mic', 'pull:menu']);
    menu.dispose();
  });

  it('repaints a page that stands in the room only when that page changes', () => {
    const { clearRect } = stubCanvas();
    for (const view of TAB_PAGES) {
      clearRect.mockClear();
      const menu = new WristMenu(() => {}, false);
      menu.setState(menuState());
      expect(menu.renderView(view)).toBe(true);
      expect(clearRect).toHaveBeenCalledTimes(1);
      menu.setState(menuState({ mic: { muted: true, paused: false }, diagnostics: { ...EMPTY_VIEW, revision: 2 } }));
      expect(menu.renderView(view), view).toBe(false);
      menu.dispose();
    }
    const status = new WristMenu(() => {}, false);
    status.setState(menuState());
    expect(status.renderView('status')).toBe(true);
    status.setState(menuState({ diagnostics: { ...EMPTY_VIEW, revision: 2 } }));
    expect(status.renderView('status')).toBe(true);
    status.dispose();
  });

  it('is worked inside a panel that stands in the room, which is not pulled from there', () => {
    stubCanvas();
    const pressed: MenuTarget[] = [];
    const menu = new WristMenu((t) => pressed.push(t), false);
    menu.setState(menuState());
    menu.renderView('menu');
    const press = (target: MenuTarget) => {
      const w = layout('menu', menuState(), { page: menu.page, clipboardTab: 'text' }, false).find((x) => x.target === target)!;
      menu.pointAtView('menu', { u: (w.rect.x + w.rect.w / 2) / MENU_W, v: (w.rect.y + w.rect.h / 2) / MENU_H });
      menu.press();
      menu.release();
    };
    press('tab:clipboard');
    expect(menu.page).toBe('clipboard');
    expect(menu.renderView('menu')).toBe(true);
    press('clipboard_tab:pictures');
    press('tab:quick');
    press('config');
    expect(pressed).toEqual(['config']);
    menu.dispose();
  });

  it('has the sub-tabs of a tab in a row under its name, the one on show lit', () => {
    const settings = { ...settingsMenu('tab'), subs: ['Games', 'Art', 'Experiments', 'Sculptures', 'Clay'], sub: 'Art' };
    const widgets = layout('menu', menuState({ settings }));
    const subs = widgets.filter((w) => (w.target ?? '').startsWith('cfg:sub:'));
    expect(subs.map((w) => [w.target, w.kind === 'choice' && w.selected])).toEqual([
      ['cfg:sub:Games', false],
      ['cfg:sub:Art', true],
      ['cfg:sub:Experiments', false],
      ['cfg:sub:Sculptures', false],
      ['cfg:sub:Clay', false],
    ]);
    // Four in a line, the fifth under them, and the rows start below.
    expect(new Set(subs.map((w) => w.rect.y)).size).toBe(2);
    const below = Math.max(...subs.map((w) => w.rect.y + w.rect.h));
    const rows = widgets.filter((w) => (w.target ?? '').startsWith('set:'));
    expect(Math.min(...rows.map((w) => w.rect.y))).toBeGreaterThan(below);
    expect(targets(layout('menu', menuState({ settings: settingsMenu('tab') }))).some((t) => t.startsWith('cfg:sub:'))).toBe(false);
  });

  it('has short buttons at the right of a line that is only read, each pressed by its key', () => {
    const rows = [{ kind: 'info' as const, label: '1. All of Sound', value: '9 settings', side: [{ key: 'layout.up.0', label: '▲' }, { key: 'layout.down.0', label: '▼' }, { key: 'layout.off.0', label: '×' }] }];
    const widgets = layout('menu', menuState({ settings: { ...settingsMenu('tab'), rows } }));
    const side = widgets.filter((w) => (w.target ?? '').startsWith('set:layout.'));
    expect(side.map((w) => w.target)).toEqual(['set:layout.up.0=run', 'set:layout.down.0=run', 'set:layout.off.0=run']);
    const line = widgets.find((w) => w.kind === 'button' && w.label === '1. All of Sound')!;
    expect(new Set(side.map((w) => w.rect.y))).toEqual(new Set([line.rect.y]));
    // Side by side, within the menu, and the line ends where they begin.
    expect(side[0]!.rect.x).toBeGreaterThanOrEqual(line.rect.x + line.rect.w);
    expect(side[2]!.rect.x + side[2]!.rect.w).toBeLessThanOrEqual(960);
  });
});
