/**
 * The ways a photo travels, kept apart from who offers them: the wrist menu takes what is for this player
 * (agents/requestPicture.ts), and the link to the friend's page takes what is for them (persona/friendLink.ts).
 * Each says so here when it is there, as the players' names are told to ui/guest.ts.
 */

export const MAX_NOTE_CHARS = 200;

export interface Photo {
  mime: string;
  data_b64: string;
  /** Who shared it, as the player reads it. */
  from: string;
  note?: string;
}

export interface FriendPhotos {
  /** The personas of theirs that stand in the room. */
  personas(): ReadonlyArray<{ id: string; name: string }>;
  /** Why nothing can be sent to them now, or null. */
  unavailable(): string | null;
  /** To the friend themself, or to one of their personas. */
  send(photo: Photo, persona?: string): Promise<void>;
}

let mine: ((photo: Photo) => void) | null = null;
let theirs: FriendPhotos | null = null;

/** Where this player's photos go. */
export const takePhotos = (take: (photo: Photo) => void): void => {
  mine = take;
};

export const offerFriendPhotos = (friend: FriendPhotos | null): void => {
  theirs = friend;
};

/** False where nothing takes them yet. */
export function givePlayer(photo: Photo): boolean {
  mine?.(photo);
  return mine !== null;
}

export const friendPhotos = (): FriendPhotos | null => theirs;
