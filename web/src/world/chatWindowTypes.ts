import type { ChatWindowLine } from '../protocol/packets.ts';
import type { ChatMessage } from './agentChat.ts';
import type { TraceEntry } from './agentTrace.ts';

/** Apart from chatWindow.ts and chatWindowImpl.ts, which the one must not import back from the other. */

/** What one window shows. */
export interface ChatWindowView {
  /** Which conversation it is of; one window may stand for all there is (`''`). */
  key: string;
  /** The agent's name, or what its conversation is called. */
  title: string;
  /** What its agent is doing, in a word or two; may be empty. */
  mark: string;
  /** The host control button shown in this window's title bar (own hosted conversations only). */
  control?: 'stop' | 'stopping' | 'resume' | 'resuming';
  /** The player talks to this one. */
  selected: boolean;
  chat: readonly ChatMessage[];
  /** It can be handed to the Claude desktop app: it has a button for it. */
  canDesktop?: boolean;
  /** The desktop app has it: nothing can be asked in it here until that lets it go. */
  desktop?: boolean;
  /** What its agent thought and did, shown where the reader asks for it (world/agentTrace.ts). Never shown to others. */
  trace?: readonly TraceEntry[];
  /** Its agent does not say what it thinks. */
  noThoughts?: boolean;
  /** Its agent has a panel of its own: whether that is open, or changed since it was last seen. */
  panel?: 'closed' | 'open' | 'changed';
  /** Another player's window, shown here because they share it: their name. It is read, not talked to or moved. */
  owner?: string;
  /** What is said in another player's window, as they sent it; `chat` is empty then. */
  lines?: readonly ChatWindowLine[];
  /** Of another player's window: as wide and as tall as they made it, and scrolled as far up as theirs is. */
  size?: readonly [number, number];
  up?: number;
}
