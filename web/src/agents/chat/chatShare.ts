import {
  CHAT_WINDOW_MAX_CHARS,
  CHAT_WINDOW_MAX_LINES,
  CHAT_WINDOW_MAX_NAME,
  CHAT_WINDOW_MAX_TEXT,
  type ChatWindowLine,
  type ControlMessage,
} from '../../protocol/controlMessages.ts';
import type { ChatMessage } from '../agentChat.ts';

type ChatWindowMessage = Extract<ControlMessage, { type: 'chat_window' }>;

/** A window its owner shows to the others, as it is now. */
export interface SharedWindow {
  key: string;
  title: string;
  pos: [number, number, number];
  yaw: number;
  chat: readonly ChatMessage[];
  /** Its width in letters' heights and its rows of text. */
  size: [number, number];
  /** Rows scrolled up from the newest line. */
  up: number;
  /** The id of the message at the top of what the window shows now; null when it shows none. */
  topId: number | null;
}

/** What the others may see of a conversation: not what the lobby itself did with a request, nor what was never delivered. */
const shareable = (chat: readonly ChatMessage[]): ChatMessage[] => chat.filter((m) => !(m.from === 'player' && (m.host || m.undelivered)));

/**
 * The lines before `end` that fit into one message, oldest first, in names the others can read: the owner's own
 * name where their page says "You".
 */
function linesBefore(list: readonly ChatMessage[], end: number, you: string): ChatWindowLine[] {
  const out: ChatWindowLine[] = [];
  let chars = 0;
  for (let i = end - 1; i >= 0 && out.length < CHAT_WINDOW_MAX_LINES; i--) {
    const m = list[i];
    const text = m.text.length > CHAT_WINDOW_MAX_TEXT ? `${m.text.slice(0, CHAT_WINDOW_MAX_TEXT - 1)}…` : m.text;
    if (chars + text.length > CHAT_WINDOW_MAX_CHARS) break;
    chars += text.length;
    const who = (m.from === 'agent' ? m.agent?.name ?? 'Agent' : you || 'Player').slice(0, CHAT_WINDOW_MAX_NAME);
    out.unshift({ agent: m.from === 'agent', who, text, id: m.id });
  }
  return out;
}

/** The latest of a conversation that fit into one message. */
export function sharedLines(chat: readonly ChatMessage[], you: string): ChatWindowLine[] {
  const list = shareable(chat);
  return linesBefore(list, list.length, you);
}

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

export const MAX_KEPT_LINES = 1000;
const MOVE_INTERVAL_MS = 100;
const MOVED_M = 0.002;
const TURNED_RAD = 0.005;
/** Older lines are sent once the window shows a message this near to the oldest the others have. */
const AHEAD_LINES = 20;

/**
 * Tells the other player of the windows that are shared: each once with its newest lines, again when what is said in
 * it changes, its place, size and how far it is scrolled as those change (at most 10 times a second), older lines as
 * it is scrolled towards them, and that it is gone when it is no longer shared or shown.
 */
export class ChatShareSender {
  private readonly sent = new Map<string, {
    chat: readonly ChatMessage[]; title: string; you: string; pos: [number, number, number]; yaw: number; size: [number, number]; up: number; at: number;
    /** The id of the oldest line the others have; null when they have none. */
    oldest: number | null;
  }>();

  /** The other player is new, or gone: they know of none. */
  reset(): void {
    this.sent.clear();
  }

  tick(nowMs: number, windows: readonly SharedWindow[], peerId: number, you: string, send: (message: ChatWindowMessage) => void): void {
    for (const key of [...this.sent.keys()]) {
      if (windows.some((w) => w.key === key)) continue;
      this.sent.delete(key);
      send({ type: 'chat_window', peer_id: peerId, key, open: false });
    }
    for (const w of windows) {
      const was = this.sent.get(w.key);
      const said = !was || was.chat !== w.chat || was.title !== w.title || was.you !== you;
      const moved = !was || Math.hypot(w.pos[0] - was.pos[0], w.pos[1] - was.pos[1], w.pos[2] - was.pos[2]) > MOVED_M || Math.abs(w.yaw - was.yaw) > TURNED_RAD ||
        w.size[0] !== was.size[0] || w.size[1] !== was.size[1] || Math.abs(w.up - was.up) > 0.01;
      const due = !was || nowMs - was.at >= MOVE_INTERVAL_MS;
      const base = {
        type: 'chat_window' as const, peer_id: peerId, key: w.key, open: true, title: w.title.slice(0, CHAT_WINDOW_MAX_NAME), pos: w.pos, yaw: w.yaw,
        size: w.size, up: Math.round(w.up * 100) / 100,
      };
      const state = { chat: w.chat, title: w.title, you, pos: w.pos, yaw: w.yaw, size: w.size, up: w.up, at: nowMs };
      if (said) {
        const lines = sharedLines(w.chat, you);
        // What they had from further back is still theirs, unless these are another conversation's lines.
        const newest = lines[0]?.id ?? null;
        const oldest = was && was.you === you && was.oldest !== null && newest !== null && was.oldest <= newest ? was.oldest : newest;
        this.sent.set(w.key, { ...state, oldest });
        send({ ...base, lines });
        continue;
      }
      if (!due) continue;
      // Scrolled towards what the others do not have yet: the next lines back, before they are needed.
      const list = was.oldest !== null && w.topId !== null ? shareable(w.chat) : [];
      const have = list.findIndex((m) => m.id >= was.oldest!);
      const top = list.findIndex((m) => m.id >= w.topId!);
      if (have > 0 && top >= 0 && top - AHEAD_LINES < have) {
        const lines = linesBefore(list, have, you);
        if (lines.length > 0) {
          this.sent.set(w.key, { ...state, oldest: lines[0].id ?? was.oldest });
          send({ ...base, lines, older: true });
          continue;
        }
      }
      if (!moved) continue;
      this.sent.set(w.key, { ...state, oldest: was.oldest });
      send(base);
    }
  }
}
