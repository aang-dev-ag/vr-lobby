import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { SharedElements, type Shareable } from './share.ts';
import { roughMeasure } from './fonts.ts';
import { frameOf, framePartAt } from './frame.ts';
import { UiWindow } from './window.ts';

const picture = { canvas: {} as HTMLCanvasElement };

function element(over: Partial<{ shared: boolean; x: number; paints: number }> = {}) {
  const state = { shared: false, x: 0, paints: 1, ...over };
  const shareable: Shareable = {
    title: 'Example window',
    get shared() {
      return state.shared;
    },
    get paints() {
      return state.paints;
    },
    picture: () => picture,
    placement: () => ({ pos: [state.x, 1.4, 0], yaw: 0, pitch: 0, size: 0.8 }),
  };
  return { state, shareable };
}

function mirrors() {
  const made: Array<{ refresh: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }> = [];
  const of = () => {
    const mirror = { track: {} as MediaStreamTrack, width: 1024, height: 512, refresh: vi.fn(), dispose: vi.fn() };
    made.push(mirror);
    return mirror;
  };
  return { made, of };
}

describe('SharedElements', () => {
  it('sends nothing until the player shares, and takes it back', () => {
    const { state, shareable } = element();
    const { made, of } = mirrors();
    const shared = new SharedElements(() => [shareable], () => true, of);
    expect(shared.update(0)).toBe(false);
    expect(shared.screens).toEqual([]);
    expect(made).toHaveLength(0);

    state.shared = true;
    expect(shared.update(10)).toBe(true);
    expect(shared.screens).toMatchObject([{ label: 'Example window', width: 1024, height: 512, placement: { size: 0.8 } }]);
    expect(shared.screens[0]!.id).toMatch(/^w-[A-Za-z0-9_-]{1,38}$/);
    expect(shared.update(20)).toBe(false);

    state.shared = false;
    expect(shared.update(30)).toBe(true);
    expect(shared.screens).toEqual([]);
    expect(made[0]!.dispose).toHaveBeenCalled();
  });

  it('does not tell of each turn of one that turns to every viewer, which the friend’s page turns itself', () => {
    let yaw = 0;
    const turning: Shareable = { ...element({ shared: true }).shareable, shared: true, turns: true, placement: () => ({ pos: [0, 2, 0], yaw, pitch: 0, size: 1 }) };
    const shared = new SharedElements(() => [turning], () => true, mirrors().of);
    expect(shared.update(0)).toBe(true);
    expect(shared.screens[0]!.turns).toBe(true);
    yaw = 0.1;
    expect(shared.update(1000)).toBe(false);
    yaw = 1;
    expect(shared.update(2000)).toBe(true);
  });

  it('tells of a move at most every 100 ms, and repaints when the picture changed', () => {
    const { state, shareable } = element({ shared: true });
    const { made, of } = mirrors();
    const shared = new SharedElements(() => [shareable], () => true, of);
    expect(shared.update(0)).toBe(true);
    state.x = 1;
    expect(shared.update(50)).toBe(false);
    expect(shared.update(120)).toBe(true);
    state.paints++;
    shared.update(130);
    expect(made[0]!.refresh).toHaveBeenLastCalledWith(picture, true, 130, true);
    shared.update(140);
    expect(made[0]!.refresh).toHaveBeenLastCalledWith(picture, false, 140, true);
  });

  it('forgets an element that is gone', () => {
    const { shareable } = element({ shared: true });
    let there = true;
    const { made, of } = mirrors();
    const shared = new SharedElements(() => (there ? [shareable] : []), () => true, of);
    shared.update(0);
    there = false;
    expect(shared.update(10)).toBe(true);
    expect(made[0]!.dispose).toHaveBeenCalled();
  });

  it('makes no copy while there is nobody to see it, and one as soon as there is', () => {
    const { shareable } = element({ shared: true });
    let there = false;
    const { made, of } = mirrors();
    const shared = new SharedElements(() => [shareable], () => there, of);
    expect([shared.update(0), made.length]).toEqual([false, 0]);
    there = true;
    expect([shared.update(200), shared.screens.length]).toEqual([true, 1]);
  });

  it('puts the friend’s pointer dot on the element', () => {
    const { shareable } = element({ shared: true });
    const shared = new SharedElements(() => [shareable], () => true, mirrors().of);
    shared.update(0);
    const dot = new THREE.Object3D();
    expect(shared.placeDot(dot, shared.screens[0]!.id, 1, 0)).toBe(true);
    expect(dot.position.x).toBeCloseTo(0.4);
    expect(dot.position.y).toBeCloseTo(1.6);
    expect(shared.placeDot(dot, 'c1', 0.5, 0.5)).toBe(false);
  });
});

describe('a window that can be shown to the friend', () => {
  const frame = (shared: boolean) =>
    frameOf({ width: 1024, viewH: 248, footerH: 0, closable: true, shared, resizable: true, bar: [], chips: [], measure: roughMeasure });

  it('says in its bar that it is shared, and has nothing there to press for it', () => {
    expect(frame(false).shared).toBeNull();
    const badge = frame(true).shared!;
    expect(framePartAt(frame(true), badge.x + badge.w / 2, badge.y + badge.h / 2)).toBe('bar');
  });

  it('is shared by default where it is said to be, and its player’s word goes before that', () => {
    const window = new UiWindow({ onClose: () => {}, measure: roughMeasure });
    window.shareByDefault(true);
    expect(window.shared).toBe(true);
    window.share(false);
    window.shareByDefault(true);
    expect(window.shared).toBe(false);
  });

  it('is private until its player says otherwise, where nothing else is said', () => {
    const window = new UiWindow({ onClose: () => {}, measure: roughMeasure });
    window.placeAt(new THREE.Vector3(0, 1.4, -1), new THREE.Vector3(0, 1.4, 0));
    expect(window.shared).toBe(false);
    window.share(true);
    expect(window.shared).toBe(true);
    window.share(false);
    expect(window.shared).toBe(false);
  });
});
