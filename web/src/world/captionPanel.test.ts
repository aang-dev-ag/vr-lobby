import { describe, expect, it } from 'vitest';
import { captionHeight } from './captionPanel.ts';

describe('captionHeight', () => {
  const head = { x: 0, y: 1.6, z: 0 };
  const caption = { x: 0, z: -1.2, width: 0.8, height: 0.2 };
  const usual = 1.38;
  /** How steeply the head looks at a height, at a distance. */
  const slope = (y: number, dist: number): number => (y - head.y) / dist;

  it('stays where it is without a panel, or with one that is out of its way', () => {
    expect(captionHeight(usual, caption, head, null)).toBe(usual);
    for (const position of [{ x: 1.15, z: 0 }, { x: 0, z: 1.15 }, { x: -2, z: -0.5 }]) {
      expect(captionHeight(usual, caption, head, { position, width: 0.8, top: 1.8 })).toBe(usual);
    }
    // Low enough to look over.
    expect(captionHeight(usual, caption, head, { position: { x: 0, z: -1.15 }, width: 0.8, top: 0.9 })).toBe(usual);
  });

  it('goes above a panel as the player sees it, near or far, straight ahead or half beside it', () => {
    for (const [position, dist] of [
      [{ x: 0, z: -1.15 }, 1.15],
      [{ x: 0, z: -3 }, 3],
      [{ x: 0.5, z: -1.04 }, Math.hypot(0.5, 1.04)],
    ] as const) {
      const y = captionHeight(usual, caption, head, { position, width: 0.8, top: 1.8 });
      expect(slope(y - caption.height / 2, 1.2)).toBeGreaterThan(slope(1.8, dist));
      expect(slope(y - caption.height / 2, 1.2)).toBeLessThan(slope(1.8, dist) + 0.06);
    }
  });
});
