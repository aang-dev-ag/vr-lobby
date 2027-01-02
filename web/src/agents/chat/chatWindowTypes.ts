import type { ChatWindowLine } from '../../protocol/controlMessages.ts';
import type { ChatMessage } from '../agentChat.ts';
import type { TraceEntry } from '../agentTrace.ts';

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
  /** What its place in the room is kept under across a reload of the page; a window without one is not kept. */
  home?: string;
  /** The player talks to this one. */
  selected: boolean;
  chat: readonly ChatMessage[];
  /** What its agent thought and did, shown where the reader asks for it (agents/agentTrace.ts). */
  trace?: readonly TraceEntry[];
  /** Its agent does not say what it thinks. */
  noThoughts?: boolean;
  /** Its agent has a panel of its own: whether that is open, or changed since it was last seen. */
  panel?: 'closed' | 'open' | 'changed';
  /** Own persona instance: whether its recipe changed since it was spawned, and whether Refresh is offered. */
  outdated?: boolean;
  canRefresh?: boolean;
  /** Another player's window, shown here because they share it: their name. It is read only. */
  owner?: string;
  /** What is said in another player's window, as they sent it; `chat` is empty then. */
  lines?: readonly ChatWindowLine[];
  /** Of another player's window: as wide and as tall as they made it, and scrolled as far up as theirs is. */
  size?: readonly [number, number];
  up?: number;
  /** For a friend's window: whether its owner enabled shared scrolling (off by default). */
  sharedScroll?: boolean;
}

export interface ChatShow {
  chat: boolean;
  thoughts: boolean;
  log: boolean;
}

/** A window its owner shows to the others, as it is now. */
export interface SharedWindow {
  key: string;
  title: string;
  status?: string;
  sharedScroll?: boolean;
  /** Its owner's puppet whose head it hangs over. */
  over?: string;
  pos: [number, number, number];
  yaw: number;
  chat: readonly ChatMessage[];
  trace?: readonly TraceEntry[];
  /** Its width in letters' heights and its rows of text. */
  size: [number, number];
  /** Rows scrolled up from the newest line. */
  up: number;
  /** The id of the message at the top of what the window shows now; null when it shows none. */
  topId: number | null;
}

export const MAX_KEPT_LINES = 1000;

/**
 * What a reader has of a shared window after a message with `lines`: the newest take the place of what they had
 * from there on; older ones join what they had. Oldest first, at most `MAX_KEPT_LINES`, the newest of them.
 */
export function mergeLines(had: readonly ChatWindowLine[], got: readonly ChatWindowLine[], older: boolean): ChatWindowLine[] {
  const first = got[0]?.id;
  if (!older) return first === undefined ? [...got] : [...had.filter((l) => l.id !== undefined && l.id < first), ...got].slice(-MAX_KEPT_LINES);
  const byId = new Map<number, ChatWindowLine>();
  for (const l of [...got, ...had]) if (l.id !== undefined) byId.set(l.id, l);
  // Lines without a number cannot be put in order with others: such a window keeps what it had.
  if (byId.size === 0 || had.some((l) => l.id === undefined)) return [...had];
  return [...byId.values()].sort((a, b) => a.id! - b.id!).slice(-MAX_KEPT_LINES);
}
