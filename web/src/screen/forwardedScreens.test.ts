import { describe, expect, it, vi } from 'vitest';
import type { BridgeVideoState } from './bridgeVideo.ts';
import { createForwardedScreens } from './forwardedScreens.ts';

const source = (id: string, pointer = true) => ({ id, label: id.toUpperCase(), width: 1, height: 1, fps: 1, state: 'live' as const, pointer, keyboard: pointer });

function setup(video: Partial<BridgeVideoState> = {}, storedMouse = '') {
  const state: BridgeVideoState = { sources: [source('a'), source('b')], wanted: ['a'], pictures: [], ...video };
  const opts = {
    video: () => state,
    start: vi.fn(),
    stop: vi.fn(),
    pointer: vi.fn(),
    keyboard: vi.fn(() => true),
    agentOn: () => true,
    storedMouse,
    storeMouse: vi.fn(),
    onChoose: vi.fn(),
    onMouseChange: vi.fn(),
  };
  return { opts, state, screens: createForwardedScreens(opts) };
}

describe('forwarded screens', () => {
  it('shows screens beside each other and hides each by itself', () => {
    const { opts, screens } = setup();
    screens.toggleSource('b');
    expect(opts.start).toHaveBeenCalledWith('b');
    screens.toggleSource('a');
    expect(opts.stop).toHaveBeenCalledWith('a');
    expect(opts.onChoose).toHaveBeenCalledTimes(2);
  });

  it('brings a screen that stands in another room instead of hiding it there', () => {
    const { opts, state } = setup();
    const bring = vi.fn();
    const screens = createForwardedScreens({ ...opts, elsewhere: (id) => id === 'a', bring });
    expect(state.wanted).toEqual(['a']);
    expect(screens.menu().sources.map((s) => s.state)).toEqual(['off', 'off']);
    screens.toggleSource('a');
    expect(bring).toHaveBeenCalledWith('a');
    expect(opts.stop).not.toHaveBeenCalled();
  });

  it('lets go of held buttons when the mouse is switched off, and remembers it', () => {
    const { opts, screens } = setup();
    screens.pointer('a', { action: 'down', button: 'left', u: 0.5, v: 0.5 });
    screens.toggleMouse();
    expect(opts.pointer).toHaveBeenLastCalledWith('a', { action: 'up', button: 'left', u: 0.5, v: 0.5 });
    expect(screens.controllable('a')).toBe(false);
    expect(opts.storeMouse).toHaveBeenCalledWith('off');
    expect(opts.onMouseChange).toHaveBeenCalledOnce();
    screens.toggleMouse();
    expect(screens.controllable('a')).toBe(true);
    expect(opts.pointer).toHaveBeenCalledTimes(2);
  });

  it('types only while the mouse is on and the host takes the keyboard', () => {
    const { opts, screens } = setup();
    expect(screens.keyboardOf('a').type('hi')).toBe(true);
    expect(opts.keyboard).toHaveBeenLastCalledWith('a', { action: 'text', text: 'hi' });
    screens.toggleMouse();
    expect(screens.keyboardOf('a').clearField()).toBe(false);
    expect(opts.keyboard).toHaveBeenCalledTimes(1);
    expect(setup({ sources: [source('a', false)] }).screens.typeable('a')).toBe(false);
  });

  it('keeps the mouse off when it was left off', () => {
    const { screens } = setup({}, 'off');
    expect(screens.controllable('a')).toBe(false);
    expect(screens.menu().mouse).toBe(false);
  });

  it('says what there is for the wrist menu', () => {
    expect(setup().screens.menu()).toMatchObject({ status: 'Starting A', sources: [{ id: 'a', state: 'starting' }, { id: 'b', state: 'off' }] });
    expect(setup({ wanted: [], problem: 'gone' }).screens.menu().status).toBe('gone');
    expect(setup({ wanted: [], sources: [] }).screens.menu().status).toBe('No screens from your bridge');
  });
});
