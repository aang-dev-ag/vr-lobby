/**
 * The sticks and buttons of the VR controllers, lent to whatever else is played with them (a plugin's room). What is
 * taken no longer walks, turns, talks or presses for the player. The wrist menu stays within reach: a hand that wears
 * it, or points at it, is the lobby's again meanwhile.
 */
import { isBareHand, readThumbstick } from '../xr/gamepad.ts';
import type { Handedness } from '../xr/hands.ts';

/** `lower` and `upper` are the face buttons (A and B, or X and Y on a left one); `press` is the stick pushed in. */
export type ControllerControl = 'trigger' | 'grip' | 'stick' | 'press' | 'lower' | 'upper';
export type ControllerButton = Exclude<ControllerControl, 'stick'>;

export interface ControllerState extends Readonly<Record<ControllerButton, boolean>> {
  /** -1 to 1; `y` is negative forward. */
  readonly stick: { readonly x: number; readonly y: number };
}

/** By their place in WebXR's "xr-standard" gamepad. */
const BUTTONS: ReadonlyArray<readonly [ControllerButton, number]> = [['trigger', 0], ['grip', 1], ['press', 3], ['lower', 4], ['upper', 5]];

interface Pad {
  readonly buttons: ReadonlyArray<{ readonly pressed: boolean; readonly value: number }>;
  readonly axes: ReadonlyArray<number>;
}
export interface PadSource {
  readonly profiles?: ReadonlyArray<string>;
  readonly gamepad?: Pad | null | undefined;
}

const UP = Object.freeze({ pressed: false, value: 0 });
const CENTRED: readonly number[] = Object.freeze([0, 0, 0, 0]);
const CENTRE = Object.freeze({ x: 0, y: 0 });
const NOTHING: ReadonlySet<ControllerControl> = new Set();

interface Side {
  taken: ReadonlySet<ControllerControl>;
  /** Given back while it was still down: the lobby gets it once it has been let go, so that no old press counts as new. */
  held: Set<ControllerControl>;
  state: { -readonly [K in keyof ControllerState]: ControllerState[K] };
  present: boolean;
}

const makeSide = (): Side => ({
  taken: NOTHING,
  held: new Set(),
  state: { stick: CENTRE, trigger: false, grip: false, press: false, lower: false, upper: false },
  present: false,
});

export class Controllers {
  private readonly sides: Record<Handedness, Side> = { left: makeSide(), right: makeSide() };

  /** From now on exactly these are taken; nothing gives them all back. */
  take(left: Iterable<ControllerControl> = [], right: Iterable<ControllerControl> = []): void {
    for (const [side, wanted] of [[this.sides.left, new Set(left)], [this.sides.right, new Set(right)]] as const) {
      for (const control of side.taken) if (!wanted.has(control)) side.held.add(control);
      for (const control of wanted) side.held.delete(control);
      side.taken = wanted;
    }
  }

  /** Whether the lobby is to leave it alone. */
  isTaken(hand: Handedness, control: ControllerControl): boolean {
    const { taken, held } = this.sides[hand];
    return taken.has(control) || held.has(control);
  }

  /** As of this frame, the same object each time; null where the hand holds no controller. */
  read(hand: Handedness): ControllerState | null {
    const side = this.sides[hand];
    return side.present ? side.state : null;
  }

  /** Once a frame for each hand. `lobbys`: the hand is at the wrist menu. Gives what is left for the lobby. */
  sample<T extends PadSource>(hand: Handedness, source: T | null, lobbys: boolean): T | PadSource | null {
    const side = this.sides[hand];
    const pad = source && !isBareHand(source) ? source.gamepad : null;
    side.present = !!pad;
    const { state, held, taken } = side;
    for (const [name, at] of BUTTONS) {
      const down = pad?.buttons[at]?.pressed === true;
      state[name] = down && !lobbys;
      if (!down) held.delete(name);
    }
    const stick = pad ? readThumbstick(pad.axes) : CENTRE;
    state.stick = lobbys ? CENTRE : stick;
    if (stick.x === 0 && stick.y === 0) held.delete('stick');
    if (!source || !pad || lobbys || (taken.size === 0 && held.size === 0)) return source;
    return {
      ...(source.profiles ? { profiles: source.profiles } : {}),
      gamepad: {
        buttons: pad.buttons.map((button, at) => {
          const name = BUTTONS.find(([, place]) => place === at)?.[0];
          return name && this.isTaken(hand, name) ? UP : button;
        }),
        axes: this.isTaken(hand, 'stick') ? CENTRED : pad.axes,
      },
    };
  }

  /** VR has ended. */
  clear(): void {
    for (const side of [this.sides.left, this.sides.right]) {
      side.present = false;
      side.held.clear();
    }
  }
}
