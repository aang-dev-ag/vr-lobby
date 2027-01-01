/**
 * The one shape of the page's features: `main.ts` makes each of them, hands them what happens and holds nothing of
 * theirs. A feature keeps its own state, finds its own buttons and says what a newer build needs to carry on.
 */
import type { ControlMessage } from '../protocol/controlMessages.ts';

/** The two players and the connection between them, as they are when asked. */
export interface Session {
  readonly isHost: boolean;
  readonly localPeerId: number;
  readonly remotePeerId: number;
  readonly localName: string;
  readonly friendName: string;
  /** The friend can be reached now. */
  readonly connected: boolean;
  /** To the friend; nowhere while there is none. */
  send(msg: ControlMessage): void;
  /** The status line, which a player in VR reads in the room. */
  say(text: string): void;
}

/** `Frame`: what it needs to know each frame. `Handed`: what the next build takes over in a live update. */
export interface Feature<Frame, Handed> {
  /** The friend's channel has opened: tell them what they have to know. */
  peerArrived(): void;
  /** False when the message is not this feature's. */
  receive(msg: ControlMessage): boolean;
  peerLeft(): void;
  update(frame: Frame): void;
  /** Something is under way that a live update would cut off. Left out where nothing can be. */
  readonly busy?: boolean;
  handOver(): Handed;
  dispose(): void;
}
