import { Euler, Quaternion, Vector3, NoColorSpace, type ShaderMaterial, type Vector4, type Vector3 as Vec3 } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_VIEW } from '../diag/diagnostics.ts';
import { BACKDROPS, DEFAULT_BACKDROP_ID, findBackdrop } from '../scene/backdrops.ts';
import { isControlMessage, type QuatTuple, type Vec3Tuple } from '../protocol/packets.ts';
import { DEFAULT_COMFORT } from './comfort.ts';
import type { HandPose } from './hands.ts';
import { GAME_SLOTS, MENU_EDGE_U, WristMenu, backTurnedToFace, targetAt, targetCenter, type MenuState, type MenuTarget, viewRect } from './wristMenu.ts';

describe('backdrops', () => {
  it('have unique ids that are valid on the wire', () => {
    expect(new Set(BACKDROPS.map((b) => b.id)).size).toBe(BACKDROPS.length);
    expect(findBackdrop(DEFAULT_BACKDROP_ID)).not.toBeNull();
    for (const b of BACKDROPS) expect(isControlMessage({ type: 'backdrop_change', backdrop: b.id })).toBe(true);
  });
});

describe('pulling the menu off the wrist', () => {
  it('has a handle on the menu, and on whichever drawer is out', () => {
    const top = targetCenter('pull:menu')!;
    expect(top.u).toBeLessThan(MENU_EDGE_U);
    expect(targetAt(top.u, top.v)).toBe('pull:menu');
    expect(targetCenter('pull:settings')).toBeNull();
    const drawer = targetCenter('pull:settings', 'settings')!;
    expect(drawer.u).toBeGreaterThan(MENU_EDGE_U);
    expect(targetAt(drawer.u, drawer.v, 'settings')).toBe('pull:settings');
  });

  it('shows the menu without its handle, and a drawer by itself', () => {
    const menu = viewRect('menu');
    const drawer = viewRect('games');
    expect(menu.x).toBe(0);
    expect(menu.y).toBeGreaterThan(0);
    expect(drawer.x).toBeGreaterThan(menu.w);
    expect(menu.y + menu.h).toBe(drawer.h);
  });
});

describe('wrist menu layout', () => {
  const main: MenuTarget[] = ['game_table', 'load_games', 'update_helper', 'talk_to_agent', 'agent_voices', 'agent_target', 'agent_chat', 'drawer:games', 'drawer:backgrounds', 'drawer:screen', 'drawer:diagnostics', 'drawer:settings', 'drawer:try'];
  const games: MenuTarget[] = Array.from({ length: GAME_SLOTS }, (_, i) => `saved_game:${i}` as const);
  const backgrounds: MenuTarget[] = BACKDROPS.map((b) => `background:${b.id}` as const);

  it('has every control of the menu itself where it can be pressed, whatever drawer is out', () => {
    for (const drawer of [null, 'games', 'backgrounds'] as const) {
      for (const target of main) {
        const c = targetCenter(target, drawer)!;
        expect(c.u).toBeLessThan(MENU_EDGE_U);
        expect(c.v).toBeLessThan(1);
        expect(targetAt(c.u, c.v, drawer)).toBe(target);
      }
    }
  });

  it('has Undo and Clear beside the talk button once something was dictated', () => {
    const at = (target: MenuTarget) => targetCenter(target, null, false, undefined, 'provider', 0, [], 0, true);
    expect(targetCenter('dictation_undo')).toBeNull();
    const row = (['talk_to_agent', 'dictation_undo', 'dictation_clear', 'agent_voices'] as const).map((t) => at(t)!);
    expect(row.map((c) => c.u)).toEqual([...row.map((c) => c.u)].sort((a, b) => a - b));
    expect(new Set(row.map((c) => c.v)).size).toBe(1);
    for (const t of ['talk_to_agent', 'dictation_undo', 'dictation_clear', 'agent_voices'] as const) {
      const c = at(t)!;
      expect(targetAt(c.u, c.v, null, false, undefined, 'provider', 0, [], 0, true)).toBe(t);
    }
  });

  it('has the saved games and the backgrounds each in a drawer, right of the menu', () => {
    for (const [drawer, inside, other] of [['games', games, backgrounds], ['backgrounds', backgrounds, games]] as const) {
      for (const target of inside) {
        const c = targetCenter(target, drawer)!;
        expect(c.u).toBeGreaterThan(MENU_EDGE_U);
        expect(c.u).toBeLessThan(1);
        expect(c.v).toBeLessThan(1);
        expect(targetAt(c.u, c.v, drawer)).toBe(target);
        // Nothing of a drawer can be pressed while it is in.
        expect(targetAt(c.u, c.v)).toBeNull();
        expect(targetCenter(target)).toBeNull();
      }
      for (const target of other) expect(targetCenter(target, drawer)).toBeNull();
    }
  });

  it('has a button for the panel of a hosted agent only while there is one, beside those of its row', () => {
    expect(targetCenter('agent_panel')).toBeNull();
    const row = (['agent_target', 'agent_chat', 'agent_panel'] as const).map((t) => targetCenter(t, null, true)!);
    expect(row[0].u).toBeLessThan(row[1].u);
    expect(row[1].u).toBeLessThan(row[2].u);
    expect(new Set(row.map((c) => c.v)).size).toBe(1);
    // Without it that spot belongs to the conversation, as before.
    expect(targetAt(row[2].u, row[2].v)).toBe('agent_chat');
    for (const drawer of [null, 'games', 'backgrounds'] as const) {
      for (const target of [...main, 'agent_panel' as const]) {
        const c = targetCenter(target, drawer, true)!;
        expect(c.u).toBeLessThan(MENU_EDGE_U);
        expect(targetAt(c.u, c.v, drawer, true)).toBe(target);
      }
    }
  });

  it('has the tabs of the diagnostics in their drawer, and the buttons on the last one only', () => {
    const at = (target: MenuTarget, tab: 'overview' | 'fix') =>
      targetCenter(target, 'diagnostics', false, undefined, 'provider', 0, [], 0, false, tab);
    const actions: MenuTarget[] = ['diag_audio', 'diag_report', 'diag_reset'];
    for (const tab of ['overview', 'fix'] as const) {
      for (const target of ['diag_tab:overview', 'diag_tab:network', 'diag_tab:voice', 'diag_tab:history', 'diag_tab:fix', ...(tab === 'fix' ? actions : [])] as MenuTarget[]) {
        const c = at(target, tab)!;
        expect(c.u).toBeGreaterThan(MENU_EDGE_U);
        expect(c.v).toBeLessThan(1);
        expect(targetAt(c.u, c.v, 'diagnostics', false, undefined, 'provider', 0, [], 0, false, tab)).toBe(target);
      }
    }
    for (const target of actions) expect(at(target, 'overview')).toBeNull();
  });

  it('presses nothing between the controls or outside the panel', () => {
    const table = targetCenter('game_table')!;
    const helper = targetCenter('update_helper')!;
    expect(targetAt(table.u, (table.v + helper.v) / 2 + 0.02)).toBeNull();
    expect(targetAt(MENU_EDGE_U + 0.005, 0.5, 'games')).toBeNull();
    expect(targetAt(1.2, 0.5)).toBeNull();
  });

  it('shows the Agent drawer with tabs and pagination when agentConfig is set', () => {
    const agentConfig = {
      providers: [
        { id: 'opencode', name: 'OpenCode', active: true },
        { id: 'antigravity', name: 'Antigravity', active: false },
      ],
      model: {
        current: 'm7',
        currentLabel: 'Model 7',
        options: Array.from({ length: 8 }, (_, i) => ({ value: `m${i + 1}`, name: `Model ${i + 1}` })),
      },
      effort: {
        current: 'high',
        currentLabel: 'High',
        options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
      },
      busy: false,
    };
    const btn = targetCenter('drawer:agent', null, false, agentConfig)!;
    expect(btn.u).toBeLessThan(MENU_EDGE_U);
    expect(targetAt(btn.u, btn.v, null, false, agentConfig)).toBe('drawer:agent');
    // Provider tab hits
    const p2 = targetCenter('provider:antigravity', 'agent', false, agentConfig, 'provider', 0)!;
    expect(p2.u).toBeGreaterThan(MENU_EDGE_U);
    expect(targetAt(p2.u, p2.v, 'agent', false, agentConfig, 'provider', 0)).toBe('provider:antigravity');
    // Model tab paginates past 5 items
    const next = targetCenter('agent_page:next', 'agent', false, agentConfig, 'model', 0)!;
    expect(targetAt(next.u, next.v, 'agent', false, agentConfig, 'model', 0)).toBe('agent_page:next');
    const m7 = targetCenter('model:m7', 'agent', false, agentConfig, 'model', 1)!;
    expect(targetAt(m7.u, m7.v, 'agent', false, agentConfig, 'model', 1)).toBe('model:m7');
    expect(targetCenter('model:m7', 'agent', false, agentConfig, 'model', 0)).toBeNull();
    // Effort options disabled while busy
    const busyCfg = { ...agentConfig, busy: true };
    expect(targetCenter('effort:low', 'agent', false, busyCfg, 'effort', 0)).toBeNull();
  });
});

describe('wrist menu screen drawer', () => {
  const sources = Array.from({ length: 7 }, (_, i) => ({ id: `s${i}`, label: `Screen ${i}`, state: 'off' as const }));
  const at = (target: MenuTarget, page = 0) => targetCenter(target, 'screen', false, undefined, 'provider', 0, sources, page);
  const hit = (c: { u: number; v: number }, page = 0) => targetAt(c.u, c.v, 'screen', false, undefined, 'provider', 0, sources, page);

  it('has the mouse switch and the screens, in pages', () => {
    for (const [target, page] of [['mouse_control', 0], ['screen_source:s0', 0], ['screen_source:s4', 0], ['screen_page:next', 0], ['screen_source:s6', 1], ['screen_page:prev', 1]] as const) {
      const c = at(target, page)!;
      expect(c.u).toBeGreaterThan(MENU_EDGE_U);
      expect(c.v).toBeLessThan(1);
      expect(hit(c, page)).toBe(target);
    }
    expect(at('screen_source:s5')).toBeNull();
    expect(at('screen_page:prev')).toBeNull();
  });

  it('presses nothing of it while the drawer is in', () => {
    expect(targetCenter('mouse_control')).toBeNull();
    const c = at('mouse_control')!;
    expect(targetAt(c.u, c.v)).toBeNull();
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

describe('wrist menu try drawer', () => {
  it('has the examples, only while it is out', () => {
    for (const target of ['try:table', 'try:bowling', 'try:window', 'try:clear'] as const) {
      const c = targetCenter(target, 'try')!;
      expect(c.u).toBeGreaterThan(MENU_EDGE_U);
      expect(targetAt(c.u, c.v, 'try')).toBe(target);
      expect(targetCenter(target)).toBeNull();
    }
  });
});

function stubCanvas() {
  const clearRect = vi.fn();
  const noop = () => {};
  const grad = { addColorStop: noop };
  const ctx = {
    clearRect,
    fillRect: noop,
    strokeRect: noop,
    beginPath: noop,
    roundRect: noop,
    rect: noop,
    arc: noop,
    moveTo: noop,
    lineTo: noop,
    clip: noop,
    save: noop,
    restore: noop,
    translate: noop,
    fill: noop,
    stroke: noop,
    fillText: noop,
    drawImage: noop,
    createLinearGradient: () => grad,
    measureText: (s: string) => ({ width: s.length * 10 }),
  };
  vi.stubGlobal('document', {
    createElement: () => ({ width: 0, height: 0, getContext: () => ctx }),
  });
  return { clearRect };
}

function menuState(diagRevision: number): MenuState {
  return {
    gameTable: false,
    gamesLabel: 'Load games',
    gamesStatus: '',
    helperLabel: 'Helper',
    helperStatus: '',
    talkLabel: 'Talk',
    talkStatus: '',
    pictureLabel: 'Picture',
    pictureStatus: '',
    voices: false,
    agentTarget: 'Agent',
    chatLabel: 'Chat',
    panelLabel: null,
    panelUnread: false,
    savedGames: [],
    agentConfig: { providers: [{ id: 'p1', name: 'One', active: true }], busy: false },
    screen: { status: '', sources: [], mouse: true, mouseStatus: '' },
    diagnostics: { ...EMPTY_VIEW, revision: diagRevision },
    settings: DEFAULT_COMFORT,
  };
}

describe('wrist menu renderView dirty tracking', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('skips redrawing standalone drawers on unrelated diagnostics ticks and redraws only what changed', () => {
    const { clearRect } = stubCanvas();
    for (const view of ['backgrounds', 'games', 'agent'] as const) {
      clearRect.mockClear();
      const menu = new WristMenu(DEFAULT_BACKDROP_ID, new Map(), () => {}, false);
      menu.setState(menuState(1));
      expect(menu.renderView(view)).toBe(true);
      // Only the drawer region is cleared, not the main menu area.
      expect(clearRect).toHaveBeenCalledTimes(1);
      expect(clearRect.mock.calls[0][0]).toBeGreaterThan(0);

      expect(menu.renderView(view)).toBe(false);
      menu.setState(menuState(2));
      expect(menu.renderView(view)).toBe(false);

      if (view === 'backgrounds') {
        menu.setSelected('synthwave');
        expect(menu.renderView(view)).toBe(true);
        const r = viewRect('backgrounds');
        const c = targetCenter('background:nebula', 'backgrounds')!;
        menu.pointAtView('backgrounds', { u: (c.u * (r.x + r.w) - r.x) / r.w, v: c.v });
        expect(menu.renderView(view)).toBe(true);
      }
      menu.dispose();
    }

    const menuView = new WristMenu(DEFAULT_BACKDROP_ID, new Map(), () => {}, false);
    menuView.setState(menuState(1));
    expect(menuView.renderView('menu')).toBe(true);
    menuView.setState(menuState(2));
    expect(menuView.renderView('menu')).toBe(true);
    menuView.dispose();

    const diagView = new WristMenu(DEFAULT_BACKDROP_ID, new Map(), () => {}, false);
    diagView.setState(menuState(1));
    expect(diagView.renderView('diagnostics')).toBe(true);
    diagView.setState(menuState(2));
    expect(diagView.renderView('diagnostics')).toBe(true);
    diagView.dispose();
  });

  it('highlights worn wrist menu hover via shader uniforms with zero Canvas2D redraws and NoColorSpace texture', () => {
    const { clearRect } = stubCanvas();
    const menu = new WristMenu(DEFAULT_BACKDROP_ID, new Map(), () => {}, true);
    menu.setState(menuState(1));
    const panel = menu.object.children[0] as unknown as { material: ShaderMaterial; matrixWorld: unknown };
    const mat = panel.material;
    expect((mat.uniforms.uMap!.value as { colorSpace: string }).colorSpace).toBe(NoColorSpace);

    const head = new Vector3(0, 1.6, 0);
    const hand: HandPose = {
      wristPos: [0, 1.25, -0.35],
      wristQuat: new Quaternion().setFromEuler(new Euler(Math.PI / 4, 0, 0)).toArray() as QuatTuple,
      joints: new Float32Array(72),
    };
    const hands = { left: hand, right: null };
    const idle = { left: false, right: false };
    menu.update(0.25, hands, head, idle);
    expect(menu.side).toBe('left');
    expect(clearRect).toHaveBeenCalledTimes(1);

    const hoverRect = mat.uniforms.uHoverRect!.value as Vector4;
    const hoverStyle = mat.uniforms.uHoverStyle!.value as Vec3;
    const aimAtTarget = (target: MenuTarget): number | null => {
      const p = menu.targetPosition(target)!;
      const origin = new Vector3(p[0], p[1], p[2] + 0.5);
      return menu.aim('right', origin, new Vector3(0, 0, -1));
    };

    for (let i = 0; i < 4; i++) {
      for (const target of ['game_table', 'load_games', 'update_helper', 'talk_to_agent', 'drawer:backgrounds'] as const) {
        expect(aimAtTarget(target)).not.toBeNull();
        expect(hoverRect.z).toBeGreaterThan(0);
        expect(hoverStyle.z).toBe(0);
        menu.update(0.016, hands, head, idle);
      }
      // Gap between controls (84 px below table centre out of 148 px to helper centre, +8 px into 16 px gap).
      const table = menu.targetPosition('game_table')!;
      const helper = menu.targetPosition('update_helper')!;
      const f = 92 / 148;
      const gap = [0, 1, 2].map((k) => table[k]! + (helper[k]! - table[k]!) * f);
      menu.aim('right', new Vector3(gap[0]!, gap[1]!, gap[2]! + 0.5), new Vector3(0, 0, -1));
      expect(hoverRect.z).toBe(0);
    }
    expect(clearRect).toHaveBeenCalledTimes(1);

    menu.clearAim('right');
    expect(hoverRect.z).toBe(0);

    // State change still redraws normally.
    menu.setState({ ...menuState(1), gameTable: true });
    menu.update(0.016, hands, head, idle);
    expect(clearRect).toHaveBeenCalledTimes(2);

    // Open drawer, finish slide, hover drawer target -> clipped to drawer region (minClipX === 960).
    expect(aimAtTarget('drawer:games')).not.toBeNull();
    menu.press();
    menu.update(0.25, hands, head, idle);
    const drawsAfterOpen = clearRect.mock.calls.length;
    expect(aimAtTarget('saved_game:0')).not.toBeNull();
    // Empty saved_game slot suppresses hover overlay without redrawing.
    expect(hoverRect.z).toBe(0);
    expect(clearRect.mock.calls.length).toBe(drawsAfterOpen);

    menu.setState({ ...menuState(1), savedGames: [{ title: 'Pong', running: false }] });
    menu.update(0.016, hands, head, idle);
    expect(hoverRect.z).toBeGreaterThan(0);
    expect(hoverStyle.z).toBe(960);

    const drawsBeforeBg = clearRect.mock.calls.length;
    menu.clearAim('right');
    expect(hoverRect.z).toBe(0);
    expect(clearRect.mock.calls.length).toBe(drawsBeforeBg);

    menu.dispose();
  });
});
