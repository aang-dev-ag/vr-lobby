/** The parts that the world's schemas are made of (protocol/parts.ts has the plain ones). */
import * as z from 'zod/mini';
import type { QuatTuple } from '../../protocol/packets.ts';
import { matching, must, within } from '../../protocol/parts.ts';
import { WORLD_ASSET_PATTERN, WORLD_COLOR_PATTERN, WORLD_ENGINE_PATTERN, WORLD_ID_PATTERN, WORLD_QUAT_TOLERANCE } from './limits.ts';

/** Counted in characters, not UTF-16 units, as JSON Schema's `maxLength` does. */
export function textWithin(min: number, max: number) {
  const error = `must be text of ${min} to ${max} characters`;
  return z.string(error).check(z.refine((text) => text.length >= min && [...text].length <= max, error));
}

export const worldId = matching(WORLD_ID_PATTERN, '1-48 characters of a-z, 0-9, "-" and "_", starting with a letter or digit');
export const color = matching(WORLD_COLOR_PATTERN, 'a lower-case "#rrggbb" colour such as "#ff8800"');
export const assetHash = matching(WORLD_ASSET_PATTERN, "an asset's hash, the 64 lower-case hex digits that uploading it returned");
export const engine = matching(WORLD_ENGINE_PATTERN, 'a physics engine name such as "simple"');

const part = within(-2, 2);
/** A unit quaternion `[x, y, z, w]`; one that is nearly so is made so. */
export const quat = z.tuple([part, part, part, part], must('a quaternion [x, y, z, w]')).check(
  z.refine(
    (q) => Math.abs(Math.hypot(...q) - 1) <= WORLD_QUAT_TOLERANCE,
    { error: 'must be a unit quaternion [x, y, z, w]: its length must be 1', abort: true },
  ),
  z.overwrite((q) => {
    const length = Math.hypot(...q);
    // What was normalised once stays as it is: dividing again can change its last digit, and after a reload the
    // pages of both players took that for a change of their own and asked which one to keep.
    if (Math.abs(length - 1) < 1e-12) return [...q];
    return q.map((c) => c / length) as QuatTuple;
  }),
);
