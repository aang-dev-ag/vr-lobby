/**
 * Sending something large over the control channel without getting in the way of the two being
 * together. All data channels share one SCTP connection, and the voices the same path: what is queued
 * holds up every later control message and crowds out poses. So a piece is handed over only when
 * little is waiting, at no more than a set rate, and the whole is given up when the link cannot take it.
 */
import { netLimit } from '../net/limits.ts';

/** The channel pieces leave by. */
export interface Line {
  /** Bytes waiting to leave; null when nothing can be sent. */
  queued(): number | null;
  /** Resolves when the queue has drained to CONTROL_LOW_WATER_BYTES, which may be never. */
  drained(): Promise<void>;
}

export interface Pace {
  /** Nothing more is handed over while more than this waits. */
  highWaterBytes: number;
  /** The most that is handed over in a second, and the least it backs off to on a slow link. */
  bytesPerSec: number;
  minBytesPerSec: number;
  /** Given up when the queue has not moved for this long. */
  stallMs: number;
  /** Given up when the whole takes longer than this. */
  maxMs: number;
}

/** As the player has it set (Settings, Network). */
export function currentPace(): Pace {
  const bytesPerSec = netLimit('sendRate') * 1024;
  return {
    highWaterBytes: netLimit('sendQueue') * 1024,
    bytesPerSec,
    // A least rate above the most one would make backing off speed up.
    minBytesPerSec: Math.min(bytesPerSec, netLimit('slowRate') * 1024),
    stallMs: netLimit('sendStall') * 1000,
    maxMs: netLimit('sendTime') * 1000,
  };
}

/** How often the queue is looked at when the channel does not say by itself that it drained. */
const TICK_MS = 100;
/** How far behind its rate the sending may catch up at once, as after a tab's timers were slowed. */
const CATCH_UP_MS = 500;
/**
 * A piece still waiting when the next is due means that the link is slower than the rate, and a sender
 * that fills a link leaves the poses and the voices no room: the rate is halved, at most once in
 * BACK_OFF_MS, for as long as that goes on.
 */
const BACK_OFF_MS = 1000;

export type PaceFailure = 'dropped' | 'slow' | 'cancelled';

export class PaceError extends Error {
  readonly reason: PaceFailure;
  constructor(reason: PaceFailure) {
    super(
      reason === 'slow'
        ? 'The connection to them is too slow for that. Try saying less at once.'
        : reason === 'dropped'
          ? 'The connection to them dropped before it got there.'
          : 'It was cancelled.',
    );
    this.reason = reason;
  }
}

/** The pace of what leaves by one line, kept from one piece to the next. */
export interface Pacer {
  /**
   * Nothing when the next piece may be handed over at once; else resolves when it may. Throws a PaceError, or
   * rejects with one.
   */
  turn(): Promise<void> | undefined;
  /** A piece of so many bytes was handed over. */
  sent(bytes: number): void;
  /** There is nothing to hand over yet, as when speech is sent while it is spoken: the wait for more is not the link's. */
  rest(): void;
}

export function createPacer(line: Line, signal?: AbortSignal, pace: Pace = currentPace()): Pacer {
  let started = Date.now();
  let moved = started;
  let due = started;
  let last = Infinity;
  let rate = pace.bytesPerSec;
  let backedOff = started;
  let rested: number | null = null;
  return {
    turn() {
      if (rested !== null) {
        const now = Date.now();
        started += now - rested;
        moved = now;
        rested = null;
      }
      /** How long until it is worth looking again; null when the piece may go. */
      const look = (): { ms: number; full: boolean } | null => {
        if (signal?.aborted) throw new PaceError('cancelled');
        const queued = line.queued();
        if (queued === null) throw new PaceError('dropped');
        const now = Date.now();
        if (queued < last) moved = now;
        last = queued;
        if (now - started > pace.maxMs || now - moved > pace.stallMs) throw new PaceError('slow');
        if (queued > pace.highWaterBytes && now >= due && now - backedOff >= BACK_OFF_MS) {
          rate = Math.max(pace.minBytesPerSec, rate / 2);
          backedOff = now;
        }
        if (queued <= pace.highWaterBytes && now >= due) return null;
        return queued > pace.highWaterBytes ? { ms: TICK_MS, full: true } : { ms: Math.min(TICK_MS, due - now), full: false };
      };
      let wait = look();
      if (!wait) return undefined;
      return (async () => {
        for (; wait; wait = look()) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const tick = new Promise<void>((resolve) => (timer = setTimeout(resolve, wait!.ms)));
          await (wait.full ? Promise.race([tick, line.drained()]) : tick);
          clearTimeout(timer);
        }
      })();
    },
    sent(bytes) {
      const now = Date.now();
      due = Math.max(due, now - CATCH_UP_MS) + (bytes * 1000) / rate;
      moved = now;
      last = line.queued() ?? 0;
    },
    rest() {
      rested ??= Date.now();
    },
  };
}

/**
 * Calls `send` for the pieces `0` to `count - 1` in order, as `line` takes them; `send` says how many
 * bytes the piece was. Throws a PaceError, with the pieces from then on not sent.
 */
export async function sendPaced(count: number, send: (piece: number) => number, line: Line, signal?: AbortSignal, pace: Pace = currentPace()): Promise<void> {
  const pacer = createPacer(line, signal, pace);
  for (let piece = 0; piece < count; piece++) {
    const wait = pacer.turn();
    if (wait) await wait;
    pacer.sent(send(piece));
  }
}
