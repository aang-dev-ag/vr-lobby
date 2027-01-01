/**
 * What happened in this page that explains a surprise afterwards ("two puppets came, one went"), for a coding
 * agent on the player's computer (`lobby_debug`, minimalBridge/mcp/toolsDebug.ts). In memory only, so it starts
 * anew with every load. Recorded on changes only, never once a frame.
 *
 * An event holds ids, names of agents and puppets, and reasons: never what was said, written or kept, and no
 * link, token or variable.
 */
import { BUILD_ID } from '../live/hotUpdate.ts';

export const DEBUG_LOG_SIZE = 300;

export interface DebugEvent {
  /** Counts up from 1: what `since` names. */
  seq: number;
  at_ms: number;
  kind: string;
  [detail: string]: unknown;
}

export interface DebugEvents {
  events: DebugEvent[];
  /** To ask with as `since` for what comes after these. */
  next: number;
  /** Asked for and no longer kept. */
  dropped: number;
  /** Newer than the last of these, and left for the next call. */
  more: number;
}

const events: DebugEvent[] = [];
let seq = 0;

export function debugEvent(kind: string, detail: Record<string, unknown> = {}): void {
  events.push({ ...detail, seq: ++seq, at_ms: Date.now(), kind });
  if (events.length > DEBUG_LOG_SIZE) events.shift();
}

/** With `since`, the oldest `limit` after it; without, the newest `limit`. */
export function debugEvents(limit: number, since?: number): DebugEvents {
  const first = events[0]?.seq ?? seq + 1;
  const after = since === undefined ? events : events.filter((e) => e.seq > since);
  const out = since === undefined ? after.slice(-limit) : after.slice(0, limit);
  return {
    events: out,
    next: out.at(-1)?.seq ?? seq,
    dropped: since === undefined ? 0 : Math.max(0, first - 1 - since),
    more: since === undefined ? 0 : after.length - out.length,
  };
}

/** The parts of the page that can say how they are now. */
type View = 'bodies' | 'puppets' | 'room';
const views = new Map<View, () => unknown>();

export function provideDebugView(name: View, read: () => unknown): void {
  views.set(name, read);
}

export const debugView = (name: View): unknown => views.get(name)?.() ?? null;

debugEvent('page.load', { build: BUILD_ID });
