import { Euler, Quaternion, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { BACKDROPS, DEFAULT_BACKDROP_ID, findBackdrop } from '../scene/backdrops.ts';
import { isControlMessage, type QuatTuple } from '../protocol/packets.ts';
import type { HandPose } from './hands.ts';
import { tileAt, tileRect, wristGaze } from './wristMenu.ts';

describe('backdrops', () => {
  it('have unique ids that are valid on the wire, and all fit on the menu', () => {
    expect(new Set(BACKDROPS.map((b) => b.id)).size).toBe(BACKDROPS.length);
    expect(findBackdrop(DEFAULT_BACKDROP_ID)).not.toBeNull();
    BACKDROPS.forEach((b, i) => {
      expect(isControlMessage({ type: 'backdrop_change', backdrop: b.id })).toBe(true);
      const r = tileRect(i);
      expect(tileAt((r.x + r.w / 2) / 960, (r.y + r.h / 2) / 640, BACKDROPS.length)).toBe(i);
    });
  });

  it('does not pick anything in the header or outside the panel', () => {
    expect(tileAt(0.5, 0.05, BACKDROPS.length)).toBe(-1);
    expect(tileAt(1.2, 0.5, BACKDROPS.length)).toBe(-1);
  });
});

describe('wrist menu gesture', () => {
  const head = new Vector3(0, 1.6, 0);
  // Looking down at the hands.
  const headQuat = new Quaternion().setFromEuler(new Euler(-0.8, 0, 0));
  const pose = (euler: Euler, joints: boolean): HandPose => ({
    wristPos: [0, 1.25, -0.35],
    wristQuat: new Quaternion().setFromEuler(euler).toArray() as QuatTuple,
    joints: joints ? new Float32Array(72) : null,
  });

  const tilt = Math.PI / 4;

  it('sees the back of a tracked hand, but not the palm or a flat pointing hand', () => {
    const back = wristGaze('left', pose(new Euler(tilt, 0, 0), true), head, headQuat);
    expect(back.facing).toBeGreaterThan(0.8);
    expect(back.look).toBeGreaterThan(0.9);
    expect(wristGaze('left', pose(new Euler(0, 0, Math.PI), true), head, headQuat).facing).toBeLessThan(0);
    expect(wristGaze('left', pose(new Euler(0, 0, 0), true), head, headQuat).facing).toBeLessThan(0.8);
  });

  it('does not count as looking when the head faces forward', () => {
    const ahead = new Quaternion();
    expect(wristGaze('left', pose(new Euler(tilt, 0, 0), true), head, ahead).look).toBeLessThan(0.8);
  });

  it('mirrors the controller grip for left and right', () => {
    const left = wristGaze('left', pose(new Euler(tilt, 0, -Math.PI / 2), false), head, headQuat);
    const right = wristGaze('right', pose(new Euler(tilt, 0, Math.PI / 2), false), head, headQuat);
    expect(left.facing).toBeGreaterThan(0.8);
    expect(right.facing).toBeCloseTo(left.facing, 5);
    // Palm towards the face, or held normally: closed.
    expect(wristGaze('left', pose(new Euler(tilt, 0, Math.PI / 2), false), head, headQuat).facing).toBeLessThan(0);
    expect(wristGaze('left', pose(new Euler(0, 0, 0), false), head, headQuat).facing).toBeLessThan(0.4);
  });
});
