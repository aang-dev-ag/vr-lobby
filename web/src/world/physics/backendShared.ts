/** What the physics engines behind `PhysicsBackend` have in common. */
import { clamp } from '../../shared/numbers.ts';
import type { PhysicsConfig, PhysicsContact } from '../types.ts';

/** A kinematic body that jumps further than this in one call was teleported, not swung. */
export const TELEPORT_M = 0.75;
/** What `drainContacts` gives when nothing touched, so that it makes no new array. */
export const NO_CONTACTS: PhysicsContact[] = [];

/** A number out of `params`, kept within its range; `fallback` where there is none. */
export function numberParam(config: PhysicsConfig, name: string, fallback: number, min: number, max: number): number {
  const value = config.params?.[name];
  return typeof value === 'number' && Number.isFinite(value) ? clamp(value, min, max) : fallback;
}

export function finite(v: Readonly<ArrayLike<number>>): boolean {
  for (let i = 0; i < v.length; i++) if (!Number.isFinite(v[i])) return false;
  return true;
}
