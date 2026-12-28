/**
 * The lower face button of either controller (`A`, or `X` on a left Touch-style one), held to talk to
 * the player's agent. It is xr-standard button 4, the first one after the thumbstick, which the scene
 * uses for nothing else; trigger (0), grip (1) and thumbstick (3) are taken.
 */
const TALK_BUTTON = 4;

/** Whether it is down; null for tracked hands and controllers without it. */
export function readTalkButton(
  source:
    | {
        profiles?: ReadonlyArray<string> | undefined;
        gamepad?: { buttons: ReadonlyArray<{ pressed: boolean }> } | null | undefined;
      }
    | null
    | undefined,
): boolean | null {
  // As for the trigger: `source.hand` is also there while a controller is held.
  if (source?.profiles?.some((p) => p.includes('hand'))) return null;
  return source?.gamepad?.buttons[TALK_BUTTON]?.pressed ?? null;
}

/** Next state; null until it has been seen let go, so that one held since before VR is no press. */
export function nextTalkButton(prev: boolean | null, pressed: boolean | null): boolean | null {
  return pressed === true && prev === null ? null : pressed;
}
