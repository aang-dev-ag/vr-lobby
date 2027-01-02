/**
 * The friend's use of a panel their player is shown (share.ts). Their presses run the same callbacks as
 * the owner's do; `guestActing` is how what answers can tell whose press it is.
 *
 * What reaches an agent is stamped with that: who of the two acted (`PlayerSide`), by the names they gave
 * themselves. An agent is told whose it is and who spoke to it, and decides for itself what to do about it.
 * Where the press is answered later (a queued request, a rule script, a timer), the stamp is carried along.
 */

import type { GuestInput } from '../protocol/panel.ts';
import type { WorldChange } from '../world/types.ts';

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

let own = false;

/**
 * True while this page's own player says something to their agents themself: typed into the page's request box
 * or spoken into their microphone (agents/requestPicture.ts `send`). Not for a press, a window's or a script's
 * text, or anything of the friend's.
 */
export const ownWords = (): boolean => own && !acting;

export function asOwnWords<T>(run: () => T): T {
  const before = own;
  own = true;
  try {
    return run();
  } finally {
    own = before;
  }
}

/** Which of the two: this page's own player, who its agents belong to, or their friend. */
export type PlayerSide = 'mine' | 'friend';

/** Who is acting now, to stamp on what goes to an agent. */
export const actingPlayer = (): PlayerSide => (acting ? 'friend' : 'mine');

/** The stamp of a world event or request made by the player with this peer id (0 or 1). */
export const sideOfPeer = (peerId: number, localPeerId: number): PlayerSide => (peerId === localPeerId ? 'mine' : 'friend');
export const peerOfSide = (side: PlayerSide, localPeerId: number): number => (side === 'mine' ? localPeerId : 1 - localPeerId);

export type PlayerNames = Record<PlayerSide, string>;

let names: () => PlayerNames = () => ({ mine: '', friend: '' });

/** The page says where the players' names are to be had; they change while it runs. */
export const knowPlayers = (get: () => PlayerNames): void => {
  names = get;
};

/** The name the player gave themselves, on one line; empty while there is none to say. */
export const playerName = (side: PlayerSide): string => names()[side].replace(/[\s"]+/g, ' ').trim().slice(0, 40);

/** "Sam, your owner", or "your owner" where there is no name. */
export function playerTitle(side: PlayerSide): string {
  const role = side === 'mine' ? 'your owner' : 'the other player, not your owner';
  const name = playerName(side);
  return name ? `${name}, ${role}` : role;
}

/**
 * Whose side a change of the world came from. An event that names its player is theirs wherever it was
 * run: a friend's press on the owner's window is run by the owner's page, and is still the friend's.
 */
export function changeSide(change: WorldChange, localPeerId: number): PlayerSide {
  if (change.kind === 'event' && change.event.peer_id !== undefined) return sideOfPeer(change.event.peer_id, localPeerId);
  return 'remote' in change && change.remote ? 'friend' : 'mine';
}
