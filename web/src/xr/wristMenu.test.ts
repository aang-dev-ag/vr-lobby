import { Euler, Quaternion, Vector3, NoColorSpace, type ShaderMaterial, type Vector4 } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_VIEW } from '../diag/diagnostics.ts';
import { BACKDROPS, DEFAULT_BACKDROP_ID, findBackdrop } from '../scene/backdrops.ts';
import { isControlMessage, type QuatTuple, type Vec3Tuple } from '../protocol/packets.ts';
import type { HandPose } from './hands.ts';
import { fullMenuState, menuState } from './menu/menuState.testhelper.ts';
import { INITIAL_UI, MENU_H, MENU_W, layoutMenu, viewRect, widgetAt, type MenuUi } from './menu/pages.ts';
import { bridgeMenu } from '../world/bridgeSettings.ts';
import { TAB_PAGES, type MenuState, type MenuTarget, type MenuView } from './menu/types.ts';
import { widgetKey, type Widget } from './menu/widgets.ts';
import { menuPanel, migratePinnedViews, pressMenu, type MenuActions } from './menu/wiring.ts';
import { WristMenu, backTurnedToFace } from './wristMenu.ts';

const VIEWS: readonly MenuView[] = ['menu', ...TAB_PAGES, 'status'];

const layout = (view: MenuView, state: MenuState = menuState(), ui: Partial<MenuUi> = {}, worn = true): Widget[] =>
  layoutMenu(view, { ...INITIAL_UI, ...ui }, state, DEFAULT_BACKDROP_ID, { worn, diagReady: true });
const targets = (widgets: readonly Widget[]): MenuTarget[] => widgets.flatMap((w) => (w.target ? [w.target] : []));

describe('backdrops', () => {
  it('have unique ids that are valid on the wire', () => {
    expect(new Set(BACKDROPS.map((b) => b.id)).size).toBe(BACKDROPS.length);
    expect(findBackdrop(DEFAULT_BACKDROP_ID)).not.toBeNull();
    for (const b of BACKDROPS) expect(isControlMessage({ type: 'backdrop_change', backdrop: b.id })).toBe(true);
  });
});

/** Every page in every one of its states, with all that can be on it. */
function everyLayout(): Array<{ name: string; view: MenuView; widgets: Widget[] }> {
  const out: Array<{ name: string; view: MenuView; widgets: Widget[] }> = [];
  const insides: Array<Partial<MenuUi>> = [
    {},
    { roster: { ...INITIAL_UI.roster, page: 1 } },
    { roster: { ...INITIAL_UI.roster, picked: ['c1', 'c5'] } },
    { roster: { ...INITIAL_UI.roster, asked: ['c1'] } },
    { roster: { ...INITIAL_UI.roster, tab: 'personas' } },
    { roster: { ...INITIAL_UI.roster, tab: 'personas', picked: [] } },
    { roster: { ...INITIAL_UI.roster, tab: 'new' } },
    { screenPage: 1 },
    { clipboardPage: 1 },
    { clipboardView: 'h0' },
    { clipboardTab: 'pictures' },
    { clipboardTab: 'pictures', picturePage: 1 },
    { clipboardTab: 'pictures', pictureView: 's0' },
    { settingsTab: 'comfort' },
    { settingsTab: 'sound' },
    { bridgeTab: 'configure' },
    { bridgeTab: 'configure', bridgePage: 1 },
    { bridgeTab: 'configure', bridgePick: 'k0' },
    { bridgePage: 1 },
    { diagTab: 'fix' },
  ];
  for (const inside of insides) {
    for (const view of VIEWS) {
      for (const page of view === 'menu' ? [...TAB_PAGES, 'status' as const] : [view]) {
        for (const state of [menuState(), fullMenuState()]) {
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
      for (const target of ['tab:play', 'tab:screens', 'tab:room', 'tab:agent', 'tab:clipboard', 'tab:bridge', 'tab:settings', 'tab:status', 'mic', 'talk_to_agent', 'pull:menu', `pull:${page}`] as const) {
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
    expect(seen.get('game_table')).toBe('play');
    expect(seen.get('mouse_control')).toBe('screens');
    expect(seen.get('comfort_recenter')).toBe('room');
    expect(seen.get('setting:voice:150')).toBe('room');
    expect(seen.get('layout:conversational')).toBe('room');
    expect(seen.get('agent_power')).toBe('bridge');
    expect(seen.get('agent_voices')).toBe('room');
    expect(seen.get('agent_picture')).toBe('agent');
    expect(seen.get('diag_tab:fix')).toBe('status');
  });

  it('shows the games the agent saved, and says so when there are none', () => {
    expect(targets(layout('play')).filter((t) => t.startsWith('saved_game:'))).toEqual([]);
    expect(layout('play').some((w) => w.kind === 'text' && w.text.includes('ask a persona'))).toBe(true);
    expect(targets(layout('play', fullMenuState())).filter((t) => t.startsWith('saved_game:'))).toHaveLength(6);
  });

  it('says nothing of agents', () => {
    // As the app words them (world/bridgeSettings.ts, world/talkControl.ts), over the helper's made-up entries.
    const full = fullMenuState();
    const states: MenuState[] = [full, menuState({ bridge: bridgeMenu(null) }), menuState({ bridge: bridgeMenu(null), savedGames: [], pictures: [] })];
    states[0] = { ...full, clipboard: { ...full.clipboard, items: full.clipboard.items.map((i) => ({ ...i, where: 'Sent' })) } };
    for (const paired of [false, true]) {
      for (const link of ['off', 'connected', 'unreachable', 'unauthorized'] as const) states.push(menuState({ bridge: bridgeMenu(null), agent: { on: paired, paired, link, count: 2 } }));
    }
    const inside: Array<Partial<MenuUi>> = [{}, { settingsTab: 'sound' }, { clipboardTab: 'pictures' }];
    for (const ui of inside) {
      for (const page of [...TAB_PAGES, 'status'] as const) {
        for (const state of states) {
          const words = layout('menu', state, { ...ui, page }).flatMap((w) => Object.entries(w).filter(([k]) => ['label', 'status', 'text', 'title', 'hint'].includes(k)).map(([, v]) => String(v)));
          expect(words.filter((word) => /agent/i.test(word)), `${page} ${JSON.stringify(ui)}`).toEqual([]);
        }
      }
    }
  });

  it('pages through the screens of the bridge', () => {
    const state = fullMenuState();
    expect(targets(layout('screens', state))).toContain('screen_source:s4');
    expect(targets(layout('screens', state))).not.toContain('screen_source:s5');
    expect(targets(layout('screens', state))).not.toContain('screen_page:prev');
    const second = targets(layout('screens', state, { screenPage: 1 }));
    expect(second).toContain('screen_source:s6');
    expect(second).toContain('screen_page:prev');
    expect(second).not.toContain('screen_page:next');
  });

  it('has Undo and Clear beside the talk button once something was dictated', () => {
    expect(targets(layout('menu'))).not.toContain('dictation_undo');
    const row = layout('menu', fullMenuState()).filter((w) => ['mic', 'talk_to_agent', 'dictation_undo', 'dictation_clear'].includes(w.target ?? ''));
    expect(row.map((w) => w.target)).toEqual(['mic', 'talk_to_agent', 'dictation_undo', 'dictation_clear']);
    expect(new Set(row.map((w) => w.rect.y)).size).toBe(1);
  });

  it('lists the instances first, those in the room before those put away, to talk to, edit and delete', () => {
    const state = fullMenuState();
    const first = targets(layout('agent', state));
    expect(first).toEqual(expect.arrayContaining(['roster:talk:c1', 'roster:away:c1', 'roster:open:c1', 'roster_ui:ask:c1', 'roster:back:c5', 'roster:activity', 'roster_ui:select', 'agent_picture']));
    expect(first).not.toContain('roster:back:c1');
    expect(first).not.toContain('roster:away:c6');
    expect(targets(layout('agent', state, { roster: { ...INITIAL_UI.roster, page: 1 } }))).toContain('roster:back:c6');
  });

  it('lists the personas as templates to add from, with one button for a new one', () => {
    const found = targets(layout('agent', fullMenuState(), { roster: { ...INITIAL_UI.roster, tab: 'personas' } }));
    expect(found).toEqual(expect.arrayContaining(['roster:add:scout', 'roster:edit:scout', 'roster_ui:ask:scout', 'roster_ui:tab:new']));
    const starting = targets(layout('agent', fullMenuState(), { roster: { ...INITIAL_UI.roster, tab: 'new' } }));
    expect(starting).toEqual(expect.arrayContaining(['roster:new:empty', 'roster:new:guppi', 'roster_ui:tab:personas']));
  });

  it('asks before it deletes', () => {
    const found = targets(layout('agent', fullMenuState(), { roster: { ...INITIAL_UI.roster, asked: ['c1', 'c5'] } }));
    expect(found).toContain('roster:delete:c1,c5');
    expect(found).toContain('roster_ui:keep');
    expect(found.some((t) => t.startsWith('roster:talk'))).toBe(false);
  });

  it('gives a page that stands by itself no grip, and no tabs', () => {
    const found = targets(layout('play', menuState(), {}, false));
    expect(found.some((t) => t.startsWith('pull:') || t.startsWith('tab:'))).toBe(false);
    expect(found).toContain('game_table');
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

describe('what a press on the menu does', () => {
  it('goes to the app by its kind', () => {
    const calls: string[] = [];
    const actions = new Proxy({}, { get: (_, key) => (value?: string) => calls.push(`${String(key)} ${value ?? ''}`.trim()) }) as MenuActions;
    for (const target of ['mic', 'saved_game:2', 'screen_source:a:b', 'setting:turn:off', 'background:void', 'pull:play'] as const) pressMenu(target, actions);
    expect(calls).toEqual(['mic', 'saved_game 2', 'screen_source a:b', 'setting setting:turn:off', 'background void', 'pull play']);
  });

  it('knows the panels an older build left standing by their new names', () => {
    expect(JSON.parse(migratePinnedViews('["menu","games","try","backgrounds","screen","diagnostics","settings","agent","hosted"]'))).toEqual(
      ['menu', 'play', 'room', 'screens', 'status', 'settings', 'agent', 'hosted'],
    );
    for (const odd of ['', 'x', '{}']) expect(migratePinnedViews(odd)).toBe(odd);
  });

  it('has no panel for a name it does not know', () => {
    const deps = { backdrop: () => 'void', thumbnails: new Map<string, HTMLCanvasElement>(), state: () => null, press: () => {} };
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
    const menu = new WristMenu(DEFAULT_BACKDROP_ID, new Map(), (t) => pressed.push(t));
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
    expect(menu.page).toBe('play');
    expect(menu.targetPosition('mouse_control')).toBeNull();
    press('tab:screens');
    expect(menu.page).toBe('screens');
    press('screen_page:next');
    press('screen_source:s6');
    press('tab:agent');
    press('roster:talk:c2');
    // What only changes the page stays with the menu.
    press('roster_ui:select');
    press('roster_ui:tick:c1');
    press('roster_ui:tick:c5');
    press('roster_ui:ask:c1,c5');
    press('roster:delete:c1,c5');
    expect(menu.targetPosition('roster:open:c1')).not.toBeNull();
    press('mic');
    press('pull:agent');
    expect(pressed).toEqual(['screen_source:s6', 'roster:talk:c2', 'roster:delete:c1,c5', 'mic', 'pull:agent']);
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
    const menu = new WristMenu(DEFAULT_BACKDROP_ID, new Map(), (t) => pressed.push(t), false);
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

  it('opens again on the page it was on', () => {
    const { menu, press } = open(menuState());
    press('tab:room');
    menu.hide();
    expect(menu.side).toBeNull();
    expect(menu.targetPosition('layout:co-watch')).toBeNull();
    menu.update(0.25, hands, head, idle);
    expect(menu.page).toBe('room');
    expect(menu.targetPosition('layout:co-watch')).not.toBeNull();
    menu.dispose();
  });

  it('lights what is pointed at without repainting, and repaints only for what it shows', () => {
    const { menu, clearRect, aimAt, mat } = open(menuState());
    expect(clearRect).toHaveBeenCalledTimes(1);
    expect((mat.uniforms.uMap!.value as { colorSpace: string }).colorSpace).toBe(NoColorSpace);
    const hoverRect = mat.uniforms.uHoverRect!.value as Vector4;
    for (const target of ['game_table', 'load_games', 'mic', 'tab:room'] as const) {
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
    aimAt('game_table');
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
      const menu = new WristMenu(DEFAULT_BACKDROP_ID, new Map(), () => {}, false);
      menu.setState(menuState());
      expect(menu.renderView(view)).toBe(true);
      expect(clearRect).toHaveBeenCalledTimes(1);
      menu.setState(menuState({ mic: { muted: true, paused: false }, diagnostics: { ...EMPTY_VIEW, revision: 2 } }));
      expect(menu.renderView(view), view).toBe(false);
      menu.dispose();
    }
    const status = new WristMenu(DEFAULT_BACKDROP_ID, new Map(), () => {}, false);
    status.setState(menuState());
    expect(status.renderView('status')).toBe(true);
    status.setState(menuState({ diagnostics: { ...EMPTY_VIEW, revision: 2 } }));
    expect(status.renderView('status')).toBe(true);
    status.dispose();
  });

  it('is worked inside a panel that stands in the room, which is not pulled from there', () => {
    stubCanvas();
    const pressed: MenuTarget[] = [];
    const menu = new WristMenu(DEFAULT_BACKDROP_ID, new Map(), (t) => pressed.push(t), false);
    menu.setState(menuState());
    menu.renderView('menu');
    const press = (target: MenuTarget) => {
      const w = layout('menu', menuState(), { page: menu.page }, false).find((x) => x.target === target)!;
      menu.pointAtView('menu', { u: (w.rect.x + w.rect.w / 2) / MENU_W, v: (w.rect.y + w.rect.h / 2) / MENU_H });
      menu.press();
      menu.release();
    };
    press('tab:room');
    expect(menu.page).toBe('room');
    expect(menu.renderView('menu')).toBe(true);
    press('layout:conversational');
    expect(pressed).toEqual(['layout:conversational']);
    menu.dispose();
  });
});
