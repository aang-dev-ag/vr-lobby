import { describe, expect, it } from 'vitest';
import { HEADER_H, PANEL_W, ROW_H, panelHeight, panelHit, wristMenuVisible } from './toolsMenu.ts';

describe('panelHit', () => {
  const h = panelHeight(2);
  const rowY = (row: number): number => h / 2 - HEADER_H - (row + 0.5) * ROW_H;
  const toward = { x: 0, y: 0, z: -1 };

  it('finds the row under a ray from the front', () => {
    expect(panelHit({ x: 0, y: rowY(0), z: 0.5 }, toward, 2)).toEqual({ distance: 0.5, row: 0 });
    expect(panelHit({ x: 0.1, y: rowY(1), z: 2 }, toward, 2)).toEqual({ distance: 2, row: 1 });
  });

  it('reports the header as no row', () => {
    expect(panelHit({ x: 0, y: h / 2 - HEADER_H / 2, z: 1 }, toward, 2)?.row).toBe(-1);
  });

  it('misses outside the panel, from behind, and when pointing away', () => {
    expect(panelHit({ x: PANEL_W, y: 0, z: 1 }, toward, 2)).toBeNull();
    expect(panelHit({ x: 0, y: h, z: 1 }, toward, 2)).toBeNull();
    expect(panelHit({ x: 0, y: 0, z: -1 }, { x: 0, y: 0, z: 1 }, 2)).toBeNull();
    expect(panelHit({ x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: 1 }, 2)).toBeNull();
  });

  it('follows a slanted ray to where it lands', () => {
    const hit = panelHit({ x: -0.3, y: rowY(0), z: 0.3 }, { x: Math.SQRT1_2, y: 0, z: -Math.SQRT1_2 }, 1);
    expect(hit?.row).toBe(0);
    expect(hit?.distance).toBeCloseTo(0.3 * Math.SQRT2);
  });
});

describe('wristMenuVisible', () => {
  const head = { x: 0, y: 1.5, z: 0 };
  const forward = { x: 0, y: 0, z: -1 };

  it('shows for a wrist raised in front of the face', () => {
    expect(wristMenuVisible(head, forward, { x: -0.05, y: 1.4, z: -0.35 }, false)).toBe(true);
  });

  it('stays hidden for hands at rest, reaching for the desk, or behind the head', () => {
    expect(wristMenuVisible(head, forward, { x: -0.2, y: 1.0, z: -0.25 }, false)).toBe(false);
    expect(wristMenuVisible(head, forward, { x: 0.2, y: 1.05, z: -0.7 }, false)).toBe(false);
    expect(wristMenuVisible(head, forward, { x: 0, y: 1.45, z: 0.3 }, false)).toBe(false);
  });

  it('stays hidden while pointing at a screen from chest height', () => {
    expect(wristMenuVisible(head, forward, { x: 0.2, y: 1.15, z: -0.4 }, false)).toBe(false);
  });

  it('keeps showing a little past the edge once it is up', () => {
    const edge = { x: -0.25, y: 1.25, z: -0.35 };
    expect(wristMenuVisible(head, forward, edge, false)).toBe(false);
    expect(wristMenuVisible(head, forward, edge, true)).toBe(true);
    expect(wristMenuVisible(head, forward, { x: -0.3, y: 0.9, z: -0.2 }, true)).toBe(false);
  });
});
