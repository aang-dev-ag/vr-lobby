import { describe, expect, it } from 'vitest';
import { clampPlacement, defaultPlacement, facing, MAX_SCREENS, MAX_SIZE_M, readScreenPrefs, resizedWidth, writeScreenPrefs, aboveFloor, tilted, TILT_STEP_RAD, type Placement } from './layout.ts';
import { bridgeScreenId, createLocalScreens, type LocalScreen } from './localScreens.ts';

describe('where screens stand', () => {
  it('puts each of a player’s screens in a place of its own, the two sides mirrored', () => {
    const left = Array.from({ length: MAX_SCREENS }, (_, i) => defaultPlacement(-1, i, false, 1.5));
    expect(left[0]).toEqual({ pos: [-1.05, 1.5, -0.35], yaw: 0.14, pitch: 0, size: 1.92 });
    expect(new Set(left.map((p) => p.pos.map((v) => v.toFixed(1)).join())).size).toBe(MAX_SCREENS);
    const right = defaultPlacement(1, 3, false, 1.5);
    expect(right.pos[0]).toBeCloseTo(-left[3].pos[0]);
    expect(right.yaw).toBeCloseTo(-left[3].yaw);
  });

  it('turns a screen to a head, and keeps it in the room', () => {
    expect(facing([0, 1.5, 0], [0, 1.5, 2])).toEqual({ yaw: 0, pitch: -0 });
    // A screen above the head looks down at it.
    expect(facing([0, 3, 0], [0, 1.5, 2]).pitch).toBeGreaterThan(0);
    expect(clampPlacement({ pos: [99, -5, 0], yaw: 1, pitch: 9, size: 99 })).toEqual({ pos: [9, 0.1, 0], yaw: 1, pitch: 1.3, size: MAX_SIZE_M });
    expect(clampPlacement({ pos: [0, 1, 0], yaw: Math.PI + 0.5, pitch: 0, size: 2 }).yaw).toBeCloseTo(-Math.PI + 0.5);
    expect(clampPlacement({ pos: [0, 1, 0], yaw: -Math.PI - 0.5, pitch: 0, size: 2 }).yaw).toBeCloseTo(Math.PI - 0.5);
    expect(clampPlacement({ pos: [0, 1, 0], yaw: 1, pitch: 0, size: 2 }).yaw).toBe(1);
    expect(clampPlacement({ pos: [0, 1, 0], yaw: Number.NaN, pitch: 0, size: 2 }).yaw).toBe(0);
    expect(resizedWidth(1, 0.1, 16 / 9)).toBe(2);
    expect(resizedWidth(0.1, 1, 2)).toBe(4);
  });

  it('remembers what was moved or made private, and shrugs off nonsense', () => {
    const stored = { value: '{"c1":{"shared":false,"placement":{"pos":[1,2,3],"yaw":0,"pitch":0,"size":2}},"c2":{"placement":{"pos":[1]}}}' };
    const prefs = readScreenPrefs(stored.value);
    expect(readScreenPrefs(writeScreenPrefs(prefs))).toEqual(prefs);
    expect(prefs.get('c1')?.shared).toBe(false);
    expect(prefs.get('c2')).toEqual({ shared: true, placement: null });
    expect(readScreenPrefs('not json').size).toBe(0);
  });

  it('shares every screen until it is made private, and reuses a freed id', () => {
    let stored = '';
    const screens = createLocalScreens([], '', (v) => (stored = v));
    const add = (id: string): boolean => screens.add({ id } as LocalScreen);
    add(screens.nextCaptureId());
    add(screens.nextCaptureId());
    expect(screens.shared.map((s) => s.id)).toEqual(['c1', 'c2']);
    screens.toggleShared('c1');
    expect(screens.shared.map((s) => s.id)).toEqual(['c2']);
    expect(stored).toContain('"c1":{"shared":false');
    screens.remove('c1');
    expect(screens.nextCaptureId()).toBe('c1');
    for (let i = 0; i < MAX_SCREENS; i++) add(screens.nextCaptureId());
    expect(screens.all).toHaveLength(MAX_SCREENS);
    expect(add('one-more')).toBe(false);
    expect(bridgeScreenId('my mac.local')).toBe('b-my_mac_local');
  });

  it('keeps a panel of the wrist menu private until its owner shares it, and again once it is put away', () => {
    let stored = '';
    const screens = createLocalScreens([], '', (v) => (stored = v));
    screens.add({ id: 'w-menu', panel: true } as LocalScreen);
    expect(screens.shared).toEqual([]);
    screens.place('w-menu', { pos: [0, 1, 0], yaw: 0, pitch: 0, size: 0.5 }, true);
    expect(createLocalScreens([], stored, () => {}).prefs('w-menu').shared).toBe(false);
    screens.toggleShared('w-menu');
    expect(screens.shared.map((s) => s.id)).toEqual(['w-menu']);
    screens.forget('w-menu');
    expect(screens.prefs('w-menu')).toEqual({ shared: false, placement: null });
    expect(stored).not.toContain('w-menu');
  });
});

describe('tilting', () => {
  const screen: Placement = { pos: [1, 2, -1], yaw: 0.4, pitch: 0.37, size: 4 };
  const bottom = (p: Placement): number[] => {
    const lean = -1.1 * Math.sin(p.pitch);
    return [p.pos[0] + lean * Math.sin(p.yaw), p.pos[1] - 1.1 * Math.cos(p.pitch), p.pos[2] + lean * Math.cos(p.yaw)];
  };

  it('turns about the bottom edge and reaches upright', () => {
    let now = screen;
    for (let i = 0; i < 3; i++) now = tilted(now, true, 2.2);
    expect(now.pitch).toBeCloseTo(0);
    bottom(now).forEach((v, i) => expect(v).toBeCloseTo(bottom(screen)[i]));
    expect(tilted(now, false, 2.2).pitch).toBeCloseTo(TILT_STEP_RAD);
  });

  it('keeps the bar out of the floor', () => {
    expect(aboveFloor({ ...screen, pos: [0, 0.5, 0], pitch: 0 }, 2.2).pos[1]).toBeCloseTo(1.3);
    expect(aboveFloor(screen, 2.2)).toBe(screen);
  });
});
