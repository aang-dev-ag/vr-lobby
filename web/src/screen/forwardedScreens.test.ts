import { describe, expect, it, vi } from 'vitest';
import type { BridgeVideoState } from '../world/bridgeVideo.ts';
import { createForwardedScreens } from './forwardedScreens.ts';

const source = (id: string, pointer = true) => ({ id, label: id.toUpperCase(), width: 1, height: 1, fps: 1, state: 'live' as const, pointer, keyboard: pointer });

function setup(video: Partial<BridgeVideoState> = {}, storedMouse = '') {
  const state: BridgeVideoState = { sources: [source('a'), source('b')], wanted: 'a', picture: null, ...video };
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
  it('starts another screen and hides the one that is shown', () => {
    const { opts, screens } = setup();
    screens.toggleSource('b');
    expect(opts.start).toHaveBeenCalledWith('b');
    screens.toggleSource('a');
    expect(opts.stop).toHaveBeenCalledOnce();
    expect(opts.onChoose).toHaveBeenCalledTimes(2);
  });

  it('lets go of held buttons when the mouse is switched off, and remembers it', () => {
    const { opts, screens } = setup();
    screens.pointer({ action: 'down', button: 'left', u: 0.5, v: 0.5 });
    screens.toggleMouse();
    expect(opts.pointer).toHaveBeenLastCalledWith({ action: 'up', button: 'left', u: 0.5, v: 0.5 });
    expect(screens.controllable()).toBe(false);
    expect(opts.storeMouse).toHaveBeenCalledWith('off');
    expect(opts.onMouseChange).toHaveBeenCalledOnce();
    screens.toggleMouse();
    expect(screens.controllable()).toBe(true);
    expect(opts.pointer).toHaveBeenCalledTimes(2);
  });

  it('types only while the mouse is on and the host takes the keyboard', () => {
    const { opts, screens } = setup();
    expect(screens.type('hi')).toBe(true);
    expect(opts.keyboard).toHaveBeenLastCalledWith({ action: 'text', text: 'hi' });
    screens.toggleMouse();
    expect(screens.clearField()).toBe(false);
    expect(opts.keyboard).toHaveBeenCalledTimes(1);
    expect(setup({ sources: [source('a', false)] }).screens.typeable()).toBe(false);
  });

  it('keeps the mouse off when it was left off', () => {
    const { screens } = setup({}, 'off');
    expect(screens.controllable()).toBe(false);
    expect(screens.menu().mouse).toBe(false);
  });

  it('says what there is for the wrist menu', () => {
    expect(setup().screens.menu()).toMatchObject({ status: 'Starting A', sources: [{ id: 'a', state: 'starting' }, { id: 'b', state: 'off' }] });
    expect(setup({ wanted: null, problem: 'gone' }).screens.menu().status).toBe('gone');
    expect(setup({ wanted: null, sources: [] }).screens.menu().status).toBe('No screens from your bridge');
  });
});
