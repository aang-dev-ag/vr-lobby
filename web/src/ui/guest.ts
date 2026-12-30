/**
 * The friend's use of a panel their player is shown (share.ts). Their presses run the same callbacks as
 * the owner's do; `guestActing` is how what answers can tell whose press it is.
 */

import type { GuestInput } from '../protocol/panel.ts';

export type { GuestInput };

let acting = false;

/** True while a callback runs because the friend pressed. */
export const guestActing = (): boolean => acting;

export function asGuest<T>(run: () => T): T {
  const before = acting;
  acting = true;
  try {
    return run();
  } finally {
    acting = before;
  }
}
