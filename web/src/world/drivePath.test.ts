import { describe, expect, it } from 'vitest';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { DrivePath } from './drivePath.ts';

const STILL: Readonly<QuatTuple> = [0, 0, 0, 1];

/** A script's first poses come `lateSec` late, to a body that waited at x = 0. Every place it is shown at. */
function shownAfterWaiting(to: number, lateSec: number, frameSec: number): number[] {
  const path = new DrivePath();
  const pos: Vec3Tuple = [0, 0, 0];
  const rot: QuatTuple = [0, 0, 0, 1];
  path.reset(pos, STILL);
  for (let i = 0; i < 30; i++) path.step(frameSec, pos, rot);
  path.push([to, 0, 0], STILL, pos, rot, lateSec);
  const seen: number[] = [];
  for (let i = 0; i < 30; i++) {
    path.step(frameSec, pos, rot);
    seen.push(pos[0]);
  }
  return seen;
}

describe('DrivePath', () => {
  // After a reload a script goes on from where its time is, which may be a good way from where its body waited.
  it.each([
    [0, 1 / 72],
    [0.03, 1 / 72],
    [0.06, 1 / 72],
    [0.06, 1 / 15],
    [0.06, 1 / 5],
  ])('a body that waited goes to its new pose and not past it (answer %f s late, frames of %f s)', (late, frame) => {
    const seen = shownAfterWaiting(0.4, late, frame);
    expect(Math.max(...seen)).toBeLessThanOrEqual(0.4 + 1e-9);
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(-1e-9);
    expect(seen.at(-1)).toBeCloseTo(0.4);
  });
});
