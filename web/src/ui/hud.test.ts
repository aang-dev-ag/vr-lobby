import * as THREE from 'three';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HUD_SLOTS, HudPanel, clearHeight, type HudKind } from './hud.ts';
import { TYPE } from './theme.ts';

describe('clearHeight', () => {
  const head = { x: 0, y: 1.6, z: 0 };
  const item = { x: 0, z: -1.2, width: 0.8, height: 0.2 };
  const usual = 1.38;
  /** How steeply the head looks at a height, at a distance. */
  const slope = (y: number, dist: number): number => (y - head.y) / dist;

  it('stays where it is without an obstacle, or with one that is out of its way', () => {
    expect(clearHeight(usual, item, head, null)).toBe(usual);
    for (const position of [{ x: 1.15, z: 0 }, { x: 0, z: 1.15 }, { x: -2, z: -0.5 }]) {
      expect(clearHeight(usual, item, head, { position, width: 0.8, top: 1.8 })).toBe(usual);
    }
    // Low enough to look over.
    expect(clearHeight(usual, item, head, { position: { x: 0, z: -1.15 }, width: 0.8, top: 0.9 })).toBe(usual);
  });

  it('goes above an obstacle as the player sees it, near or far, straight ahead or half beside it', () => {
    for (const [position, dist] of [
      [{ x: 0, z: -1.15 }, 1.15],
      [{ x: 0, z: -3 }, 3],
      [{ x: 0.5, z: -1.04 }, Math.hypot(0.5, 1.04)],
    ] as const) {
      const y = clearHeight(usual, item, head, { position, width: 0.8, top: 1.8 });
      expect(slope(y - item.height / 2, 1.2)).toBeGreaterThan(slope(1.8, dist));
      expect(slope(y - item.height / 2, 1.2)).toBeLessThan(slope(1.8, dist) + 0.06);
    }
  });
});

describe('HudPanel', () => {
  const head = new THREE.Vector3(0, 1.6, 0);
  const forward = new THREE.Vector3(0, -0.5, -1).normalize();
  const made: HudPanel[] = [];

  /** A canvas that takes every call, so that painting happens in Node. */
  const ctx = new Proxy({ measureText: (s: string) => ({ width: s.length * 19 }) } as Record<string, unknown>, {
    get: (target, key: string) => (key in target ? target[key] : () => {}),
    set: () => true,
  });
  beforeAll(() => vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) }));
  afterAll(() => vi.unstubAllGlobals());
  afterEach(() => made.splice(0).forEach((panel) => panel.dispose()));

  const make = (kind: HudKind, lines: number): HudPanel => {
    const panel = new HudPanel(kind);
    made.push(panel);
    panel.paint(kind, { lines: Array<string>(lines).fill('words to read here'), font: TYPE.body });
    return panel;
  };

  /** Its upper and lower edge as slopes seen from the head. */
  const edges = (panel: HudPanel, kind: HudKind): { top: number; bottom: number } => {
    const half = panel.group.children[0]!.scale.y / 2;
    const at = panel.group.position.y - head.y;
    return { top: (at + half) / HUD_SLOTS[kind].distance, bottom: (at - half) / HUD_SLOTS[kind].distance };
  };

  it('stands in its slot, level with where the head looks', () => {
    const talk = make('talk', 1);
    talk.follow(head, forward, 0, 1000);
    expect(talk.visible).toBe(true);
    expect(talk.group.position.x).toBeCloseTo(0);
    expect(talk.group.position.z).toBeCloseTo(-HUD_SLOTS.talk.distance);
    expect(talk.group.position.y).toBeCloseTo(head.y - HUD_SLOTS.talk.below);
  });

  it('comes along with the head, or stays where it appeared', () => {
    const notice = make('notice', 1);
    const caption = make('caption', 1);
    notice.follow(head, forward, 0, 1000);
    caption.follow(head, forward, 0, 1000);
    const turned = new THREE.Vector3(1, 0, 0);
    for (let i = 0; i < 120; i++) notice.follow(head, turned, 1 / 60, 1000);
    caption.stay(1000);
    expect(notice.group.position.x).toBeCloseTo(HUD_SLOTS.notice.distance, 2);
    expect(caption.group.position.x).toBeCloseTo(0);
  });

  it('never lies over one under it, however long', () => {
    const talk = make('talk', 2);
    const notice = make('notice', 3);
    const caption = make('caption', 12);
    talk.follow(head, forward, 0, 1000);
    notice.follow(head, forward, 0, 1000);
    caption.follow(head, forward, 0, 1000);
    expect(edges(notice, 'notice').bottom).toBeGreaterThan(edges(talk, 'talk').top);
    expect(edges(caption, 'caption').bottom).toBeGreaterThan(edges(notice, 'notice').top);
  });

  it('moves a long caption up for a notice that comes later, and keeps it there', () => {
    const caption = make('caption', 12);
    caption.follow(head, forward, 0, 1000);
    const usual = caption.group.position.y;
    const notice = make('notice', 3);
    notice.follow(head, forward, 0, 1000);
    caption.stay(1000);
    const moved = caption.group.position.y;
    expect(moved).toBeGreaterThan(usual);
    notice.hide();
    caption.stay(1000);
    expect(caption.group.position.y).toBe(moved);
  });

  it('gives back its texture when released', () => {
    const caption = make('caption', 2);
    caption.follow(head, forward, 0, 1000);
    caption.release();
    expect(caption.visible).toBe(false);
    expect(caption.group.children).toHaveLength(0);
  });
});
