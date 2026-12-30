/** Sorting out what WebXR reports as input sources. */
import type { Handedness } from '../xr/hands.ts';

export const RECENTER_HOLD_SEC = 0.5;

export const otherHand = (side: Handedness): Handedness => (side === 'left' ? 'right' : 'left');

/** Maps WebXR inputSource.handedness strictly to 'left' | 'right', ignoring 'none' / gaze sources. */
export function resolveHandedness(handedness: string | undefined): Handedness | null {
  if (handedness === 'left') return 'left';
  if (handedness === 'right') return 'right';
  return null;
}

export interface SelectedXRInputSide<T> {
  handSource: T | null;
  gamepadSource: T | null;
  pointerSource: T | null;
}

/**
 * Groups WebXR input sources by strict 'left' / 'right' handedness so auxiliary 'none' sources
 * cannot steal a hand slot, and prefers dedicated hand/gamepad sources when both exist on one side.
 */
export function selectXRInputSources<
  T extends { handedness?: string; hand?: unknown; gamepad?: unknown },
>(sources: Iterable<T>): Record<Handedness, SelectedXRInputSide<T>> {
  const result: Record<Handedness, SelectedXRInputSide<T>> = {
    left: { handSource: null, gamepadSource: null, pointerSource: null },
    right: { handSource: null, gamepadSource: null, pointerSource: null },
  };
  for (const source of sources) {
    const side = resolveHandedness(source.handedness);
    if (!side) continue;
    const slot = result[side];
    if (!slot.handSource || (!slot.handSource.hand && source.hand)) {
      slot.handSource = source;
    }
    if (!slot.gamepadSource || (!slot.gamepadSource.gamepad && source.gamepad)) {
      slot.gamepadSource = source;
    }
  }
  for (const side of ['left', 'right'] as const) {
    const slot = result[side];
    slot.pointerSource = slot.gamepadSource?.gamepad ? slot.gamepadSource : slot.handSource;
  }
  return result;
}

/** Advances a hold-to-trigger timer, firing exactly once per continuous hold >= thresholdSec. */
export function stepHoldTrigger(
  pressed: boolean,
  dtSec: number,
  heldSec: number,
  triggered: boolean,
  thresholdSec = RECENTER_HOLD_SEC,
): { heldSec: number; triggered: boolean; fired: boolean } {
  if (!pressed) {
    return { heldSec: 0, triggered: false, fired: false };
  }
  const nextHeld = heldSec + Math.max(0, dtSec);
  if (!triggered && nextHeld >= thresholdSec) {
    return { heldSec: nextHeld, triggered: true, fired: true };
  }
  return { heldSec: nextHeld, triggered, fired: false };
}

/**
 * Filters a hand's thumbstick when it carries a gizmo: a forward/back push consumed by the gizmo
 * zeroes both axes; otherwise the turning stick still passes its sideways `x` to turn the player.
 */
export function routeGizmoStick(
  holding: boolean,
  consumedByGizmo: boolean,
  isTurnHand: boolean,
  stick: { x: number; y: number },
): { x: number; y: number } {
  if (!holding) return stick;
  if (consumedByGizmo) return { x: 0, y: 0 };
  return isTurnHand ? { x: stick.x, y: 0 } : { x: 0, y: 0 };
}
