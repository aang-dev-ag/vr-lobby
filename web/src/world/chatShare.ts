import {
  CHAT_WINDOW_MAX_CHARS, CHAT_WINDOW_MAX_LINES, CHAT_WINDOW_MAX_NAME, CHAT_WINDOW_MAX_TEXT, type ChatWindowLine, type ControlMessage,
} from '../protocol/packets.ts';
import type { ChatMessage } from './agentChat.ts';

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
}

/**
 * The latest of a conversation that fit into one message, oldest first, in names the others can read: the owner's
 * own name where their page says "You". What the lobby itself did with a request, and what was never delivered,
 * is the owner's business and is left out.
 */
export function sharedLines(chat: readonly ChatMessage[], you: string): ChatWindowLine[] {
  const out: ChatWindowLine[] = [];
  let chars = 0;
  for (let i = chat.length - 1; i >= 0 && out.length < CHAT_WINDOW_MAX_LINES; i--) {
    const m = chat[i];
    if (m.from === 'player' && (m.host || m.undelivered)) continue;
    const text = m.text.length > CHAT_WINDOW_MAX_TEXT ? `${m.text.slice(0, CHAT_WINDOW_MAX_TEXT - 1)}…` : m.text;
    if (chars + text.length > CHAT_WINDOW_MAX_CHARS) break;
    chars += text.length;
    const who = (m.from === 'agent' ? m.agent?.name ?? 'Agent' : you || 'Player').slice(0, CHAT_WINDOW_MAX_NAME);
    out.unshift({ agent: m.from === 'agent', who, text });
  }
  return out;
}

const MOVE_INTERVAL_MS = 100;
const MOVED_M = 0.002;
const TURNED_RAD = 0.005;

/**
 * Tells the other player of the windows that are shared: each once in full, again when what is said in it changes,
 * its place, size and how far it is scrolled as those change (at most 10 times a second), and that it is gone when it is no longer shared or shown.
 */
export class ChatShareSender {
  private readonly sent = new Map<string, { chat: readonly ChatMessage[]; title: string; you: string; pos: [number, number, number]; yaw: number; size: [number, number]; up: number; at: number }>();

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
      if (!said && !(moved && nowMs - was.at >= MOVE_INTERVAL_MS)) continue;
      this.sent.set(w.key, { chat: w.chat, title: w.title, you, pos: w.pos, yaw: w.yaw, size: w.size, up: w.up, at: nowMs });
      send({
        type: 'chat_window', peer_id: peerId, key: w.key, open: true, title: w.title.slice(0, CHAT_WINDOW_MAX_NAME), pos: w.pos, yaw: w.yaw,
        size: w.size, up: Math.round(w.up * 100) / 100,
        ...(said ? { lines: sharedLines(w.chat, you) } : {}),
      });
    }
  }
}
