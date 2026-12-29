/**
 * What an agent thought and did, next to what it said: the thoughts and the log that a conversation's window in the
 * room can show (world/chatWindow.ts). Kept here by the key of who is talked to. The hosted agent's come from the
 * bridge (`acp.trace`); of an agent that connected by itself only what the room saw it do is known.
 */

export type TraceKind = 'thought' | 'tool' | 'note' | 'error';

export interface TraceEntry {
  /** Among those of its conversation: a later entry with the same one takes its place, or goes on from it. */
  seq: number;
  at_ms: number;
  kind: TraceKind;
  text: string;
}

export const TRACE_MAX_ENTRIES = 200;
/** Of a long thought the end is kept. */
export const TRACE_MAX_TEXT = 4000;
const KINDS: readonly string[] = ['thought', 'tool', 'note', 'error'];

/** A piece as it comes: with `append`, more of the entry `seq`; otherwise the whole of it. */
export type TracePiece = TraceEntry & { append?: true };

const clean = (text: string): string => text.replace(/[^\P{C}\n]+/gu, ' ');
const tail = (text: string): string => (text.length > TRACE_MAX_TEXT ? `…${text.slice(1 - TRACE_MAX_TEXT)}` : text);

/** The `entries` of an `acp.trace` frame. What is not usable in it is left out. */
export function readTrace(raw: unknown): TracePiece[] {
  if (!Array.isArray(raw)) return [];
  const out: TracePiece[] = [];
  for (const item of raw.slice(-TRACE_MAX_ENTRIES)) {
    const e = item as Partial<Record<string, unknown>> | null;
    if (!e || typeof e.seq !== 'number' || !Number.isFinite(e.seq) || typeof e.text !== 'string' || typeof e.kind !== 'string' || !KINDS.includes(e.kind)) continue;
    out.push({
      seq: e.seq,
      at_ms: typeof e.at_ms === 'number' && Number.isFinite(e.at_ms) ? e.at_ms : 0,
      kind: e.kind as TraceKind,
      text: tail(clean(e.text)),
      ...(e.append === true ? { append: true as const } : {}),
    });
  }
  return out;
}

const NONE: readonly TraceEntry[] = [];

export class AgentTraces {
  private readonly lists = new Map<string, readonly TraceEntry[]>();
  /** Numbers for entries made here, apart from the bridge's, which count up from 1. */
  private made = 0;

  /** A new array for each change, so that a window can tell that there is one. */
  get(key: string): readonly TraceEntry[] {
    return this.lists.get(key) ?? NONE;
  }

  /** `reset`: these are all there is of it. */
  apply(key: string, pieces: readonly TracePiece[], reset = false): void {
    const list = reset ? [] : [...this.get(key)];
    for (const { append, ...piece } of pieces) {
      const at = list.findIndex((e) => e.seq === piece.seq);
      if (at < 0) list.push(piece);
      else list[at] = append ? { ...list[at], text: tail(list[at].text + piece.text) } : { ...piece, at_ms: list[at].at_ms };
    }
    this.lists.set(key, list.slice(-TRACE_MAX_ENTRIES));
  }

  /** Something the page itself saw. A thought right after a thought goes on from it. */
  add(key: string, kind: TraceKind, text: string, atMs: number): void {
    const last = this.get(key).at(-1);
    if (kind === 'thought' && last?.kind === 'thought') this.apply(key, [{ ...last, text: clean(text), append: true }]);
    else this.apply(key, [{ seq: -++this.made, at_ms: atMs, kind, text: tail(clean(text)) }]);
  }

  clear(): void {
    this.lists.clear();
  }
}
