/**
 * How much of a file may be on its way at once. The data channels and the voices share one path, and a sender that
 * fills it makes poses wait for seconds (agents/memory/sharing-the-peer-connection.md). So the time until a part is
 * acknowledged is measured: while it stays near the shortest seen, more is let out, and as soon as a queue builds up
 * somewhere on the way, less. That finds the speed of any connection without a rate being set.
 */
import { CHUNK_BYTES } from './chunk.ts';

const START_BYTES = 2 * CHUNK_BYTES;
/** On a path with 100 ms there and back this is 5 MB/s. */
const MAX_BYTES = 512 * 1024;
/** When even the quickest part of a round takes so much longer than the quickest ever, there is a queue. */
const QUEUED_MS = 60;
/** So many parts at least are a round: one that waited for a page busy with a frame says nothing of the path. */
const ROUND_PARTS = 4;
/** The quickest ever is forgotten after one to two of these: the path may have changed. */
const QUICKEST_MS = 30_000;

export interface Flow {
  /** Another part may go now. */
  readonly room: boolean;
  sent(bytes: number, nowMs: number): void;
  /** Everything up to the `total`th byte since `restart` has arrived. */
  acked(total: number, nowMs: number): void;
  /** What is on its way is given up; what is known of the path stays. */
  restart(): void;
}

export function createFlow(): Flow {
  let size = START_BYTES;
  /** It doubles from one round to the next until the first queue. */
  let finding = true;
  let quickest = Infinity;
  let quickestBefore = Infinity;
  let quickestSince = -Infinity;
  let out: Array<{ total: number; atMs: number }> = [];
  let total = 0;
  let arrived = 0;
  /** What is sent after `from`, until a whole `size` of it has arrived: what went before did not yet meet the queue this size makes. */
  let round = { from: 0, parts: 0, quickest: Infinity };

  const judge = (): void => {
    if (round.quickest - Math.min(quickest, quickestBefore) > QUEUED_MS) {
      // One part alone waits for no queue of ours: this is how quick the path, or a busy page, is now.
      finding = size === CHUNK_BYTES;
      if (finding) quickest = quickestBefore = round.quickest;
      size = Math.max(CHUNK_BYTES, size * 0.7);
    } else {
      size = Math.min(MAX_BYTES, size + (finding ? size : Math.max(CHUNK_BYTES / 2, size / 8)));
    }
    round = { from: total + size, parts: 0, quickest: Infinity };
  };

  return {
    get room() {
      const waiting = total - arrived;
      return waiting === 0 || waiting + CHUNK_BYTES <= size;
    },
    sent(bytes, nowMs) {
      total += bytes;
      out.push({ total, atMs: nowMs });
    },
    acked(upTo, nowMs) {
      if (upTo <= arrived || upTo > total) return;
      arrived = upTo;
      if (nowMs - quickestSince > QUICKEST_MS) {
        quickestBefore = quickest;
        quickest = Infinity;
        quickestSince = nowMs;
      }
      while (out.length > 0 && out[0]!.total <= upTo) {
        const part = out.shift()!;
        const took = nowMs - part.atMs;
        quickest = Math.min(quickest, took);
        if (part.total <= round.from) continue;
        round.quickest = Math.min(round.quickest, took);
        round.parts++;
      }
      if (round.parts >= Math.max(ROUND_PARTS, size / CHUNK_BYTES)) judge();
    },
    restart() {
      out = [];
      total = arrived = 0;
      round = { from: 0, parts: 0, quickest: Infinity };
    },
  };
}
