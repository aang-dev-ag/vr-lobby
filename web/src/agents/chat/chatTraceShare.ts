/**
 * Streams an agent's thoughts, tool calls, notes and errors (`TraceEntry`) to a friend who advertised
 * `chat_trace` in `peer_info`. Sends a chunked snapshot on first share / reconnect, then coalesced
 * deltas (including `append: true` for growing thoughts) every 250 ms.
 */
import {
  CHAT_WINDOW_MAX_CHARS,
  CHAT_WINDOW_MAX_LINES,
  CHAT_WINDOW_MAX_TEXT,
  type ControlOf,
} from '../../protocol/controlMessages.ts';
import type { TraceEntry, TraceKind } from '../agentTrace.ts';

type ChatTraceMessage = ControlOf<'chat_trace'>;
type TraceWirePiece = ChatTraceMessage['pieces'][number];

export interface TraceWindowSource {
  key: string;
  trace: readonly TraceEntry[];
}

const TRACE_INTERVAL_MS = 250;

interface SentTrace {
  bySeq: Map<number, { kind: TraceKind; text: string }>;
  sentAt: number;
}

function packPieces(peerId: number, key: string, pieces: readonly TraceWirePiece[], reset: boolean): ChatTraceMessage[] {
  const out: ChatTraceMessage[] = [];
  let chunk: TraceWirePiece[] = [];
  let chars = 0;
  let first = reset;
  const flush = (): void => {
    if (chunk.length === 0) return;
    out.push({ type: 'chat_trace', peer_id: peerId, key, ...(first ? { reset: true } : {}), pieces: chunk });
    first = false;
    chunk = [];
    chars = 0;
  };
  for (const piece of pieces) {
    const text = piece.text.length > CHAT_WINDOW_MAX_TEXT ? piece.text.slice(-CHAT_WINDOW_MAX_TEXT) : piece.text;
    const fitted = text === piece.text ? piece : { ...piece, text };
    if (chunk.length >= CHAT_WINDOW_MAX_LINES || (chunk.length > 0 && chars + fitted.text.length > CHAT_WINDOW_MAX_CHARS)) flush();
    chunk.push(fitted);
    chars += fitted.text.length;
  }
  flush();
  return out;
}

function diffEntries(prev: Map<number, { kind: TraceKind; text: string }>, current: readonly TraceEntry[]): TraceWirePiece[] {
  const pieces: TraceWirePiece[] = [];
  for (const entry of current) {
    const text = entry.text.length > CHAT_WINDOW_MAX_TEXT ? entry.text.slice(-CHAT_WINDOW_MAX_TEXT) : entry.text;
    const was = prev.get(entry.seq);
    if (!was) {
      pieces.push({ seq: entry.seq, at_ms: entry.at_ms, kind: entry.kind, text });
    } else if (was.kind !== entry.kind || was.text !== text) {
      if (was.kind === 'thought' && entry.kind === 'thought' && text.startsWith(was.text) && text.length > was.text.length) {
        pieces.push({ seq: entry.seq, at_ms: entry.at_ms, kind: entry.kind, text: text.slice(was.text.length), append: true });
      } else {
        pieces.push({ seq: entry.seq, at_ms: entry.at_ms, kind: entry.kind, text });
      }
    }
  }
  return pieces;
}

export class ChatTraceSender {
  private readonly sent = new Map<string, SentTrace>();

  reset(): void {
    this.sent.clear();
  }

  tick(
    nowMs: number,
    windows: readonly TraceWindowSource[],
    peerId: number,
    peerSupportsTrace: boolean,
    send: (message: ChatTraceMessage) => void,
  ): void {
    if (!peerSupportsTrace) return;
    for (const key of [...this.sent.keys()]) {
      if (!windows.some((w) => w.key === key)) this.sent.delete(key);
    }
    for (const w of windows) {
      const was = this.sent.get(w.key);
      if (!was) {
        const snapshot: TraceWirePiece[] = w.trace.map((e) => ({ seq: e.seq, at_ms: e.at_ms, kind: e.kind, text: e.text }));
        const messages = packPieces(peerId, w.key, snapshot, true);
        if (messages.length === 0) send({ type: 'chat_trace', peer_id: peerId, key: w.key, reset: true, pieces: [] });
        else for (const msg of messages) send(msg);
        const bySeq = new Map(w.trace.map((e) => [e.seq, { kind: e.kind, text: e.text.slice(-CHAT_WINDOW_MAX_TEXT) }]));
        this.sent.set(w.key, { bySeq, sentAt: nowMs });
        continue;
      }
      if (nowMs - was.sentAt < TRACE_INTERVAL_MS) continue;
      const pieces = diffEntries(was.bySeq, w.trace);
      if (pieces.length === 0) continue;
      for (const msg of packPieces(peerId, w.key, pieces, false)) send(msg);
      was.bySeq = new Map(w.trace.map((e) => [e.seq, { kind: e.kind, text: e.text.slice(-CHAT_WINDOW_MAX_TEXT) }]));
      was.sentAt = nowMs;
    }
  }
}
