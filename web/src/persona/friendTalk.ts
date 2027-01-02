/**
 * The way from a persona of this player's to one of the friend's, kept apart from who offers it: the link to the
 * friend's page says so here when it is there (friendLink.ts), as it does for photos (photos/channel.ts).
 */

/** One instance of a persona, as the other page is told of it. */
export interface Speaker {
  /** Its persona. */
  id: string;
  /** Which instance; an answer goes to that one. */
  instance?: string;
  name: string;
}

/** One that is in a conversation of more than two. `yours`: it runs on the page that is told. */
export interface TalkMember extends Speaker {
  yours?: true;
}

/** What one persona says to another. */
export interface Told {
  from: Speaker;
  text: string;
  /** The conversation it is said in (agents/host/personaTalk.ts); none from a page of before those. */
  conversation?: string;
  /** It is the last line of it. */
  end?: true;
  /** Who says it has nothing more to say. */
  closing?: true;
  /** Who says it is in another conversation, and comes back to this one later. */
  hold?: true;
  /**
   * Who is in it from now on, where it has or had more than two; `next` and `joins` are places in this list: who speaks
   * next, and who is invited with this line. Without text only this changed.
   */
  members?: TalkMember[];
  next?: number;
  joins?: number;
}

export interface FriendTalk {
  /** The personas of theirs that stand in the room. */
  personas(): ReadonlyArray<{ id: string; name: string }>;
  /** Why nothing can be said to them now, or null. */
  unavailable(): string | null;
  /** Their page knows conversations of more than two. */
  groups(): boolean;
  /** False where it could not be sent. */
  tell(to: { id: string; instance?: string }, told: Told): boolean;
}

let theirs: FriendTalk | null = null;

export const offerFriendTalk = (friend: FriendTalk | null): void => {
  theirs = friend;
};

export const friendTalk = (): FriendTalk | null => theirs;
