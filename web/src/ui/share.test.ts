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

describe('the share switch of a window', () => {
  const frame = (shareable: boolean) =>
    frameOf({ width: 1024, viewH: 248, footerH: 0, closable: true, shareable, resizable: true, bar: [], chips: [], measure: roughMeasure });

  it('is in the bar of every window unless it is not shareable', () => {
    expect(framePartAt(frame(true), 750, 50)).toBe('share');
    expect(framePartAt(frame(false), 750, 50)).toBe('bar');
    expect(framePartAt(frame(true), 100, 50)).toBe('bar');
  });

  it('is private at first and switches when pressed', () => {
    const window = new UiWindow({ onClose: () => {}, measure: roughMeasure });
    window.placeAt(new THREE.Vector3(0, 1.4, -1), new THREE.Vector3(0, 1.4, 0));
    expect(window.shared).toBe(false);
    const size = { w: window.widthM, h: window.heightM };
    // At the switch: canvas pixel 750 of 1024 across, 58 down from the top.
    const x = (750 / 1024 - 0.5) * size.w;
    const y = 1.4 + size.h / 2 - (58 / window.heightPx) * size.h;
    const press = (): void => {
      window.aim(new THREE.Vector3(x, y, 0), new THREE.Vector3(0, 0, -1));
      window.press();
      window.release();
    };
    press();
    expect(window.shared).toBe(true);
    press();
    expect(window.shared).toBe(false);
  });
});
