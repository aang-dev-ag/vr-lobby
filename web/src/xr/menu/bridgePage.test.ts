/** The Bridge page's Configure list: pages, the options of a setting, and coming back to where the press was. */
import { describe, expect, it } from 'vitest';
import { navigateBridge } from './bridgePage.ts';
import { menuState } from './menuState.testhelper.ts';
import { INITIAL_UI, layoutMenu, type MenuUi } from './pages.ts';
import type { BridgeChoice, MenuState, MenuTarget } from './types.ts';
import type { Widget } from './widgets.ts';

const OPTIONS = [{ value: 'on', name: 'On' }, { value: 'off', name: 'Off' }];
const KEYS = ['agent', 'video.quality', 'stt', 'tts', 'voice.openai-http:t3', 'voice.oneshot-file:whisper', 'mcp.mac-bridge/t3', 'bridge.other', 'lend', 'auto_approve'];

const stateOf = (keys: readonly string[]): MenuState => {
  const settings: BridgeChoice[] = keys.map((key) => ({ key, label: key, value: 'off', options: OPTIONS }));
  return menuState({ bridge: { note: '', config: { facts: [], settings, problem: '' } } });
};
const openUi = (): MenuUi => ({ ...INITIAL_UI, page: 'bridge', bridgeTab: 'configure' });
const widgets = (state: MenuState, ui: MenuUi): Widget[] => layoutMenu('bridge', ui, state, '', { worn: true, diagReady: false });
const targets = (state: MenuState, ui: MenuUi): MenuTarget[] => widgets(state, ui).flatMap((w) => (w.target ? [w.target] : []));
const rows = (state: MenuState, ui: MenuUi): string[] => targets(state, ui).flatMap((t) => (t.startsWith('bridge_pick:') ? [t.slice('bridge_pick:'.length)] : []));

/** Turns to the page that has `key`. */
function turnTo(key: string, state: MenuState, ui: MenuUi): void {
  for (let i = 0; i < KEYS.length && !rows(state, ui).includes(key); i++) navigateBridge('bridge_page:next', ui, state);
  expect(rows(state, ui)).toContain(key);
}

describe('the bridge’s settings on the menu', () => {
  it.each(KEYS)('opens the options of %s from its page and comes back to it', (key) => {
    const state = stateOf(KEYS);
    const ui = openUi();
    turnTo(key, state, ui);
    const page = ui.bridgePage;
    navigateBridge(`bridge_pick:${key}`, ui, state);
    expect(targets(state, ui)).toContain(`bridge_set:${key}=on`);
    expect(targets(state, ui)).toContain('bridge_back');
    navigateBridge('bridge_back', ui, state);
    expect(ui.bridgePage).toBe(page);
    expect(rows(state, ui)).toContain(key);
  });

  it('keeps the pressed row in view when rows before it go', () => {
    const state = stateOf(KEYS);
    const ui = openUi();
    turnTo('mcp.mac-bridge/t3', state, ui);
    navigateBridge('bridge_pick:mcp.mac-bridge/t3', ui, state);
    const shorter = stateOf(KEYS.filter((k) => !k.startsWith('voice.') && k !== 'stt'));
    navigateBridge('bridge_back', ui, shorter);
    expect(rows(shorter, ui)).toContain('mcp.mac-bridge/t3');
  });

  it('stays on its page through a rebuild, a closed list, and clamps only when the list got shorter', () => {
    const state = stateOf(KEYS);
    const ui = openUi();
    navigateBridge('bridge_page:next', ui, state);
    navigateBridge('bridge_pick:voice.openai-http:t3', ui, state);
    // As closing the menu does.
    navigateBridge('bridge_back', ui, state);
    expect(ui.bridgePage).toBe(1);
    expect(rows(stateOf(KEYS), ui)).toContain('voice.openai-http:t3');
    expect(rows(stateOf(KEYS.slice(0, 3)), ui)).toEqual(KEYS.slice(0, 3));
  });
});
