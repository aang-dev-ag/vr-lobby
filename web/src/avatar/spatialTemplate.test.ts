import { describe, expect, it } from 'vitest';
import {
  ARENA_RADIUS_M,
  IDENTITY_RIG,
  SHARED_EYE_HEIGHT_M,
  SpatialTemplate,
  applyRigToPoint,
  applyRigToQuat,
  getSeatAnchor,
  moveRig,
  quatFromYaw,
  recenterRig,
  rigToWorld,
  turnRigAround,
  yawFromQuat,
} from './spatialTemplate.ts';

describe('SpatialTemplate', () => {
  it('recentering puts an off-centre, turned head exactly on its seat anchor', () => {
    // Player stands 1.3 m away from the play-space origin, turned 60 degrees.
    const headPos: [number, number, number] = [0.9, 1.18, -0.95];
    const headYaw = Math.PI / 3;
    const rig = recenterRig(headPos, headYaw);

    const local = applyRigToPoint(rig, headPos);
    expect(local[0]).toBeCloseTo(0, 6);
    expect(local[1]).toBeCloseTo(0, 6);
    expect(local[2]).toBeCloseTo(0, 6);
    expect(yawFromQuat(applyRigToQuat(rig, quatFromYaw(headYaw)))).toBeCloseTo(0, 6);

    for (const layout of ['co-watch', 'conversational'] as const) {
      for (const seatIndex of [0, 1]) {
        const tpl = new SpatialTemplate(layout);
        const seat = getSeatAnchor(layout, seatIndex);
        // What peers see (seat ∘ wire delta) ...
        const world = tpl.toWorldPose(seatIndex, local, applyRigToQuat(rig, quatFromYaw(headYaw)));
        expect(world.position[0]).toBeCloseTo(seat.position[0], 6);
        expect(world.position[1]).toBeCloseTo(SHARED_EYE_HEIGHT_M, 6);
        expect(world.position[2]).toBeCloseTo(seat.position[2], 6);
        expect(yawFromQuat(world.quaternion)).toBeCloseTo(seat.yawRad, 6);
        // ... is exactly where the local view is rendered from (world rig ∘ tracked head).
        const viewed = applyRigToPoint(rigToWorld(seat, rig), headPos);
        expect(viewed[0]).toBeCloseTo(world.position[0], 6);
        expect(viewed[1]).toBeCloseTo(world.position[1], 6);
        expect(viewed[2]).toBeCloseTo(world.position[2], 6);
      }
    }
  });

  it('tracks real movement 1:1 after recentering (no soft clamp)', () => {
    const rig = recenterRig([0.4, 1.6, 0.2], 0);
    const stepped = applyRigToPoint(rig, [0.4, 1.6, 0.2 - 2.5]);
    expect(stepped[0]).toBeCloseTo(0, 6);
    expect(stepped[2]).toBeCloseTo(-2.5, 6);
  });

  it('moves the rig with the joystick and confines it to the arena', () => {
    const moved = moveRig(IDENTITY_RIG, [0.5, 0, -1]);
    expect(moved.position).toEqual([0.5, 0, -1]);
    const far = moveRig(IDENTITY_RIG, [100, 0, 0]);
    expect(Math.hypot(far.position[0], far.position[2])).toBeCloseTo(ARENA_RADIUS_M, 6);
  });

  it('snap-turns around the head without moving it', () => {
    const rig = recenterRig([0.7, 1.5, -0.4], 0.3);
    const headPos: [number, number, number] = [1.1, 1.5, 0.2];
    const before = applyRigToPoint(rig, headPos);
    const turned = turnRigAround(rig, before, Math.PI / 6);
    const after = applyRigToPoint(turned, headPos);
    expect(after[0]).toBeCloseTo(before[0], 6);
    expect(after[1]).toBeCloseTo(before[1], 6);
    expect(after[2]).toBeCloseTo(before[2], 6);
    expect(turned.yawRad - rig.yawRad).toBeCloseTo(Math.PI / 6, 6);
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
