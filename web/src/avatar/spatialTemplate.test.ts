import { describe, expect, it } from 'vitest';
import {
  HORIZONTAL_SOFT_CLAMP_M,
  SHARED_EYE_HEIGHT_M,
  SpatialTemplate,
  VERTICAL_SOFT_CLAMP_M,
  getSeatAnchor,
  quatFromYaw,
  softClampDelta,
} from './spatialTemplate.ts';

describe('SpatialTemplate', () => {
  it('recenters neutral pose to zero local delta and maps cleanly to seat anchor', () => {
    const tpl = new SpatialTemplate('co-watch');
    const headPos: [number, number, number] = [0.4, 1.18, -0.3];
    const headRot = quatFromYaw(Math.PI / 3);
    tpl.recenter(headPos, headRot);

    const { deltaPos, deltaRot } = tpl.toLocalDelta(headPos, headRot);
    expect(deltaPos[0]).toBeCloseTo(0, 5);
    expect(deltaPos[1]).toBeCloseTo(0, 5);
    expect(deltaPos[2]).toBeCloseTo(0, 5);
    expect(deltaRot[3]).toBeCloseTo(1, 5);

    const world = tpl.toWorldPose(0, deltaPos, deltaRot);
    const seat = getSeatAnchor('co-watch', 0);
    expect(world.position[0]).toBeCloseTo(seat.position[0], 5);
    expect(world.position[1]).toBeCloseTo(SHARED_EYE_HEIGHT_M, 5);
    expect(world.position[2]).toBeCloseTo(seat.position[2], 5);
  });

  it('soft-clamps extreme movement via tanh bounds', () => {
    const clamped = softClampDelta([10, 5, -10]);
    const horiz = Math.hypot(clamped[0], clamped[2]);
    expect(horiz).toBeLessThan(HORIZONTAL_SOFT_CLAMP_M);
    expect(horiz).toBeGreaterThan(HORIZONTAL_SOFT_CLAMP_M * 0.99);
    expect(Math.abs(clamped[1])).toBeLessThan(VERTICAL_SOFT_CLAMP_M);
    expect(clamped[1]).toBeGreaterThan(VERTICAL_SOFT_CLAMP_M * 0.99);
  });

  it('separates conversational and co-watch seats symmetrically without overlap', () => {
    for (const layout of ['co-watch', 'conversational'] as const) {
      const a = getSeatAnchor(layout, 0);
      const b = getSeatAnchor(layout, 1);
      const dist = Math.hypot(a.position[0] - b.position[0], a.position[2] - b.position[2]);
      expect(dist).toBeGreaterThan(1.0);
    }
  });
});
