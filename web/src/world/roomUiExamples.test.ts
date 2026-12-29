import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { DESK_FOOTPRINT } from '../games/gameDesk.ts';
import type { Vec3Tuple } from '../protocol/packets.ts';
import { exampleThings } from './roomUiExamples.ts';

/** Where the two players start, looking at the screens. */
const SEATS = [new Vector3(-0.6, 1.6, 1.9), new Vector3(0.6, 1.6, 1.9)];
const SCREENS = new Vector3(0, 0, -1);
const SCREENS_Z = -0.4;

const points = (which: 'table' | 'bowling', head: Vector3): Vec3Tuple[] =>
  exampleThings(which, head, SCREENS).things.flatMap((thing) => thing.specs.map((spec) => spec.pos!));
const inDesk = ([x, , z]: Vec3Tuple): boolean => Math.abs(x) < DESK_FOOTPRINT.halfWidth && z > DESK_FOOTPRINT.minZ && z < DESK_FOOTPRINT.maxZ;

describe('the things to try', () => {
  it('stand clear of the game table and in front of the screens, from either seat', () => {
    for (const head of SEATS) {
      for (const which of ['table', 'bowling'] as const) {
        for (const at of points(which, head)) {
          expect(inDesk(at), `${which} from x=${head.x}: ${at.join(', ')}`).toBe(false);
          expect(at[2]).toBeGreaterThan(SCREENS_Z);
        }
      }
    }
  });

  it('put the table right in front of a player who stands where no game table is', () => {
    const head = new Vector3(0, 1.6, 4);
    const top = exampleThings('table', head, SCREENS).things[0]!.specs[0]!.pos!;
    expect(top[2]).toBeCloseTo(3.1);
  });

  it('lay the bowling lane to the side away from the middle and say where it is', () => {
    expect(exampleThings('bowling', SEATS[0]!, SCREENS).hint).toBe('Bowling is to your left');
    expect(exampleThings('bowling', SEATS[1]!, SCREENS).hint).toBe('Bowling is to your right');
    const [pins] = exampleThings('bowling', SEATS[0]!, SCREENS).things;
    // The point of the triangle is nearest the player; the other rows are further along the lane.
    const along = pins!.specs.map((spec) => spec.pos![0]);
    expect(along[0]).toBe(Math.max(...along));
  });
});
