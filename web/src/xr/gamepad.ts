/** Reading a controller's stick and trigger. */

const STICK_DEADZONE = 0.18;
/** Trigger pull (0..1) that counts as a press, short of the physical click at the very end. */
const TRIGGER_PRESS = 0.7;
/** Pull below which it counts as let go; the gap keeps a wavering finger from dropping a drag. */
const TRIGGER_RELEASE = 0.55;

/** Thumbstick axes of an xr-standard gamepad (axes 2/3), falling back to the first axis pair. */
export function readThumbstick(axes: ReadonlyArray<number> | undefined): { x: number; y: number } {
  if (!axes || axes.length < 2) return { x: 0, y: 0 };
  const base = axes.length >= 4 ? 2 : 0;
  const x = axes[base] ?? 0;
  const y = axes[base + 1] ?? 0;
  const mag = Math.hypot(x, y);
  if (mag < STICK_DEADZONE) return { x: 0, y: 0 };
  // Rescale so motion ramps smoothly from the edge of the deadzone.
  const scale = Math.min(1, (mag - STICK_DEADZONE) / (1 - STICK_DEADZONE)) / mag;
  return { x: x * scale, y: y * scale };
}

/**
 * Keeps the turning stick's sideways drift from turning the player while it scrolls. A push within about 63
 * degrees of up or down, over something that scrolls, locks turning until the stick is back at the centre:
 * the ray slipping off the edge does not turn them either. A clearly sideways push still turns.
 */
export class ScrollLock {
  private locked = false;

  /** What is left of the stick's sideways push `x` to turn with. */
  turn(x: number, y: number, onPanel: boolean, screen: object | null): number {
    if (x === 0 && y === 0) this.locked = false;
    else if ((onPanel || screen !== null) && Math.abs(y) > Math.abs(x) / 2) this.locked = true;
    return this.locked ? 0 : x;
  }
}

/** A tracked hand with no controller in it. `source.hand` cannot tell: SteamVR also gives held controllers a skeleton. */
export function isBareHand(source: { profiles?: ReadonlyArray<string> | undefined }): boolean {
  return source.profiles?.some((p) => p.includes('hand')) === true;
}

/**
 * Analog trigger pull (0..1) of a controller, or null for tracked hands and sources without a
 * trigger, whose pinch / select events are used as they are.
 */
export function readTrigger(source: {
  profiles?: ReadonlyArray<string> | undefined;
  gamepad?: { buttons: ReadonlyArray<{ value: number }> } | null | undefined;
}): number | null {
  if (isBareHand(source)) return null;
  return source.gamepad?.buttons[0]?.value ?? null;
}

/**
 * Next pressed state for a trigger pull. `null` means the trigger has not been seen let go yet,
 * so one still held from before (e.g. clicking Enter VR) does not count as a new press.
 */
export function nextTriggerState(prev: boolean | null, pull: number): boolean | null {
  if (pull < TRIGGER_RELEASE) return false;
  if (prev === false && pull >= TRIGGER_PRESS) return true;
  return prev;
}
