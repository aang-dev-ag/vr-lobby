import {
  CHAT_WINDOW_MAX_CHARS,
  CHAT_WINDOW_MAX_LINES,
  CHAT_WINDOW_MAX_NAME,
  CHAT_WINDOW_MAX_TEXT,
  type ChatWindowLine,
  type ControlMessage,
} from '../../protocol/controlMessages.ts';
import type { ChatMessage } from '../agentChat.ts';
import type { SharedWindow } from './chatWindowTypes.ts';

export { MAX_KEPT_LINES, mergeLines, type SharedWindow } from './chatWindowTypes.ts';

type ChatWindowMessage = Extract<ControlMessage, { type: 'chat_window' }>;

/** What the others may see of a conversation: not what the lobby itself did with a request, nor what was never delivered. */
const shareable = (chat: readonly ChatMessage[]): ChatMessage[] => chat.filter((m) => !(m.from === 'player' && (m.host || m.undelivered)));

function speakerOf(m: ChatMessage): NonNullable<ChatWindowLine['speaker']> {
  if (m.from === 'agent') return 'agent';
  if (m.rules) return 'rules';
  if (m.event) return 'event';
  return m.speaker_side === 'friend' ? 'friend' : 'owner';
}

function nameOf(m: ChatMessage, you: string): string {
  if (m.from === 'agent') return m.agent?.name ?? 'Agent';
  if (m.rules) return `Game “${m.rules}”`;
  return m.event ?? m.speaker ?? (you || 'Player');
}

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
    const who = nameOf(m, you).slice(0, CHAT_WINDOW_MAX_NAME);
    out.unshift({
      agent: m.from === 'agent',
      who,
      text,
      id: m.id,
      ...(m.at_ms >= 0 ? { at_ms: Math.floor(m.at_ms) } : {}),
      speaker: speakerOf(m),
      ...(m.past ? { past: true } : {}),
    });
  }
  return out;
}

/** The latest of a conversation that fit into one message. */
export function sharedLines(chat: readonly ChatMessage[], you: string): ChatWindowLine[] {
  const list = shareable(chat);
  return linesBefore(list, list.length, you);
}

const MOVE_INTERVAL_MS = 100;
const MOVED_M = 0.002;
const TURNED_RAD = 0.005;
/** One over a head turns to each reader on their page; one from before that is told a turn of this. */
const HANGING_TURNED_RAD = 0.4;
/** Older lines are sent once the window shows a message this near to the oldest the others have. */
const AHEAD_LINES = 20;

interface SentState {
  chat: readonly ChatMessage[];
  title: string;
  status: string;
  sharedScroll: boolean;
  over: string | undefined;
  you: string;
  pos: [number, number, number];
  yaw: number;
  size: [number, number];
  up: number;
  at: number;
  /** The id of the oldest line the others have; null when they have none. */
  oldest: number | null;
}

/** Anything but what is said in it is not as the others were told. */
function standsElsewhere(w: SharedWindow, was: SentState): boolean {
  const sharedScroll = w.sharedScroll === true;
  return (
    was.status !== (w.status ?? '') ||
    was.sharedScroll !== sharedScroll ||
    was.over !== w.over ||
    Math.hypot(w.pos[0] - was.pos[0], w.pos[1] - was.pos[1], w.pos[2] - was.pos[2]) > MOVED_M ||
    Math.abs(w.yaw - was.yaw) > (w.over === undefined ? TURNED_RAD : HANGING_TURNED_RAD) ||
    w.size[0] !== was.size[0] ||
    w.size[1] !== was.size[1] ||
    (sharedScroll && Math.abs(w.up - was.up) > 0.01)
  );
}

function baseMessage(w: SharedWindow, peerId: number): Extract<ChatWindowMessage, { open: true }> {
  const sharedScroll = w.sharedScroll === true;
  return {
    type: 'chat_window',
    peer_id: peerId,
    key: w.key,
    open: true,
    title: w.title.slice(0, CHAT_WINDOW_MAX_NAME),
    pos: w.pos,
    yaw: w.yaw,
    size: w.size,
    ...(sharedScroll ? { up: Math.round(w.up * 100) / 100 } : {}),
    ...(w.status !== undefined ? { status: w.status.slice(0, 120) } : {}),
    shared_scroll: sharedScroll,
    ...(w.over !== undefined ? { over: w.over } : {}),
  };
}

/**
 * Tells the other player of the windows that are shared: each once with its newest lines, again when what is said in
 * it changes, its place, size, status, shared scroll and (when shared scrolling is on) scroll offset as those change
 * (at most 10 times a second), older lines as it is scrolled towards them, and that it is gone when unshared or closed.
 */
export class ChatShareSender {
  private readonly sent = new Map<string, SentState>();

  /** The other player is new, or gone: they know of none. */
  reset(): void {
    this.sent.clear();
  }

  /** Serves an explicit request for lines older than `beforeId` (independent scrolling). */
  sendOlder(w: SharedWindow, beforeId: number, peerId: number, you: string, send: (message: ChatWindowMessage) => void): void {
    const list = shareable(w.chat);
    const have = list.findIndex((m) => m.id >= beforeId);
    if (have <= 0) return;
    const lines = linesBefore(list, have, you);
    if (lines.length === 0) return;
    const was = this.sent.get(w.key);
    const first = lines[0].id ?? null;
    if (was && first !== null && (was.oldest === null || first < was.oldest)) was.oldest = first;
    send({ ...baseMessage(w, peerId), lines, older: true });
  }

  tick(nowMs: number, windows: readonly SharedWindow[], peerId: number, you: string, send: (message: ChatWindowMessage) => void): void {
    for (const key of [...this.sent.keys()]) {
      if (windows.some((w) => w.key === key)) continue;
      this.sent.delete(key);
      send({ type: 'chat_window', peer_id: peerId, key, open: false });
    }
    for (const w of windows) {
      const was = this.sent.get(w.key);
      const status = w.status ?? '';
      const sharedScroll = w.sharedScroll === true;
      const said = !was || was.chat !== w.chat || was.title !== w.title || was.you !== you;
      const moved = !was || standsElsewhere(w, was);
      const due = !was || nowMs - was.at >= MOVE_INTERVAL_MS;
      const base = baseMessage(w, peerId);
      const state: Omit<SentState, 'oldest'> = { chat: w.chat, title: w.title, status, sharedScroll, over: w.over, you, pos: w.pos, yaw: w.yaw, size: w.size, up: w.up, at: nowMs };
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
      const list = sharedScroll && was.oldest !== null && w.topId !== null ? shareable(w.chat) : [];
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
