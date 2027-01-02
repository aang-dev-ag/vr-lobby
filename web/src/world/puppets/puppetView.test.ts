import * as THREE from 'three';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PuppetView } from './puppetView.ts';
import { TOUCH_M } from '../../agents/body/bodyTouch.ts';
import type { WorldActor } from '../types.ts';
import type { PauseButton } from '../../agents/voices/voicePause.ts';

/** A canvas that takes every call and draws nothing. Text is measured as 20 wide a character. */
const ctx = new Proxy(
  { measureText: (text: string) => ({ width: text.length * 20 }) },
  { get: (target, name) => (name in target ? target[name as keyof typeof target] : () => ({ addColorStop: () => {} })), set: () => true },
);

beforeAll(() => vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) }));
afterAll(() => vi.unstubAllGlobals());

const puppet = (id: string, x: number): WorldActor => ({ id, name: 'Billy', pos: [x, 1.4, -2], rot: [0, 0, 0, 1], state: 'idle', agent: true });
const viewer = new THREE.Vector3(0, 1.5, 0);

function view() {
  const state = { buttons: new Map<string, PauseButton>(), pressed: [] as Array<[string, boolean]>, bodies: [] as string[], tips: [null, null] as Array<THREE.Vector3 | null> };
  const puppetView = new PuppetView(
    (id) => state.bodies.push(id) > 0,
    () => false,
    { button: (id, own) => state.buttons.get(`${own ? 'own' : 'their'}:${id}`) ?? null, press: (id, own) => state.pressed.push([id, own]), tips: () => state.tips },
  );
  const shown = [
    { actor: puppet('p1', 0), own: true },
    { actor: puppet('q1', 1), own: false },
  ];
  const frame = () => puppetView.update(shown, viewer, 0);
  /** The tags that show a glyph: the buttons that can be seen. */
  const buttons = () => puppetView.group.children.filter((child): child is THREE.Mesh => child instanceof THREE.Mesh && child.visible && child.userData.pauseButton === true);
  return { puppetView, state, frame, buttons };
}

describe('the pause button of a puppet', () => {
  it('is there only while the voices say so, for this side’s and the friend’s', () => {
    const { state, frame, buttons } = view();
    frame();
    expect(buttons()).toHaveLength(0);
    state.buttons.set('own:p1', 'pause');
    frame();
    expect(buttons()).toHaveLength(1);
    state.buttons.set('their:q1', 'resume');
    frame();
    expect(buttons()).toHaveLength(2);
    state.buttons.clear();
    frame();
    expect(buttons()).toHaveLength(0);
  });

  it('stands beside the name, level with it, clear of the name and of the face', () => {
    const { state, frame, buttons } = view();
    state.buttons.set('own:p1', 'pause');
    frame();
    const [button] = buttons();
    const at = button.position;
    // Above the head, and to the viewer's right of the middle by more than half the name.
    expect(at.y).toBeGreaterThan(1.4 + 0.15);
    expect(at.x).toBeGreaterThan(0.08);
    expect(at.z).toBeCloseTo(-2);
  });

  it('is pressed with a ray, also over the friend’s puppet, and not taken for the body', () => {
    const { puppetView, state, frame, buttons } = view();
    state.buttons.set('own:p1', 'pause');
    state.buttons.set('their:q1', 'resume');
    frame();
    const [mine, theirs] = buttons();
    for (const [button, expected] of [
      [mine, ['p1', true]],
      [theirs, ['q1', false]],
    ] as const) {
      const direction = button.position.clone().sub(viewer).normalize();
      expect(puppetView.intersect(viewer, direction)).not.toBeNull();
      puppetView.aim(viewer, direction);
      expect(puppetView.aimedId).toBeNull();
      expect(puppetView.press()).toBe(true);
      expect(state.pressed.at(-1)).toEqual(expected);
    }
    expect(state.bodies).toEqual([]);
    // The body is still pointed at as before, and a ray off both meets nothing.
    puppetView.aim(viewer, new THREE.Vector3(0, 1.4, -2).sub(viewer).normalize());
    expect(puppetView.aimedId).toBe('p1');
    puppetView.press();
    expect(state.bodies).toEqual(['p1']);
    expect(state.pressed).toHaveLength(2);
    puppetView.clearAim();
    expect(puppetView.press()).toBe(false);
    // Gone, it is not pressed.
    state.buttons.clear();
    frame();
    expect(puppetView.intersect(viewer, mine.position.clone().sub(viewer).normalize())).toBeNull();
  });

  it('is pressed once by a fingertip put into it, and again only after the tip has left', () => {
    const { state, frame, buttons } = view();
    state.buttons.set('their:q1', 'pause');
    frame();
    const [button] = buttons();
    state.tips = [null, button.position.clone().add(new THREE.Vector3(0, 0, TOUCH_M / 2))];
    frame();
    frame();
    expect(state.pressed).toEqual([['q1', false]]);
    state.tips = [null, new THREE.Vector3(0, 1, 0)];
    frame();
    state.tips = [null, button.position.clone()];
    frame();
    expect(state.pressed).toHaveLength(2);
  });
});
