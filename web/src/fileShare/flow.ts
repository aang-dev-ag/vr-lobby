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
/**
 * More than `UNPROVEN_BYTES` is let out only as far as the speed seen so far brings it through in the quickest time and
 * this much. The quickest part alone does not show a full line: pages busy with frames leave it idle in between. Then
 * 256 KB went out at once on a line of 400 KB/s, and what was lost held up everything, poses included, for 1 to 3 s.
 */
const AHEAD_MS = 70;
const UNPROVEN_BYTES = 6 * CHUNK_BYTES;
/** The speed is the best of so many stretches of at least `STRETCH_MS`: in some of them little was sent. */
const STRETCHES = 8;
const STRETCH_MS = 400;
/** So many parts at least are a round: one that waited for a page busy with a frame says nothing of the path. */
const ROUND_PARTS = 4;
/** And it takes in so many moments at which something arrived, since a busy page finds many parts at once. */
const ROUND_MOMENTS = 5;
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
  let round = { from: 0, parts: 0, moments: 0, lastMs: 0, quickest: Infinity };

  /** Bytes per ms of the last stretches; the one under way began at `atMs` with `arrived` bytes there. */
  let speeds: number[] = [];
  let stretch: { arrived: number; atMs: number } | null = null;

  const measure = (nowMs: number): void => {
    stretch ??= { arrived, atMs: nowMs };
    const tookMs = nowMs - stretch.atMs;
    if (tookMs < STRETCH_MS) return;
    speeds = [...speeds, (arrived - stretch.arrived) / tookMs].slice(-STRETCHES);
    stretch = { arrived, atMs: nowMs };
  };
  const most = (): number => Math.min(MAX_BYTES, Math.max(UNPROVEN_BYTES, Math.max(0, ...speeds) * (Math.min(quickest, quickestBefore) + AHEAD_MS)));

  const judge = (): void => {
    if (round.quickest - Math.min(quickest, quickestBefore) > QUEUED_MS) {
      // One part alone waits for no queue of ours: this is how quick the path, or a busy page, is now.
      finding = size === CHUNK_BYTES;
      if (finding) quickest = quickestBefore = round.quickest;
      size = Math.max(CHUNK_BYTES, size * 0.7);
    } else {
      size = Math.min(most(), size + (finding ? size : Math.max(CHUNK_BYTES / 2, size / 8)));
    }
    round = { from: total + size, parts: 0, moments: 0, lastMs: 0, quickest: Infinity };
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
      measure(nowMs);
      if (nowMs - quickestSince > QUICKEST_MS) {
        quickestBefore = quickest;
        quickest = Infinity;
        quickestSince = nowMs;
      }
      const before = round.parts;
      while (out.length > 0 && out[0]!.total <= upTo) {
        const part = out.shift()!;
        const took = nowMs - part.atMs;
        quickest = Math.min(quickest, took);
        if (part.total <= round.from) continue;
        round.quickest = Math.min(round.quickest, took);
        round.parts++;
      }
      if (round.parts > before && nowMs > round.lastMs) {
        round.moments++;
        round.lastMs = nowMs;
      }
      if (round.moments >= ROUND_MOMENTS && round.parts >= Math.max(ROUND_PARTS, size / CHUNK_BYTES)) judge();
    },
    restart() {
      out = [];
      total = arrived = 0;
      stretch = null;
      round = { from: 0, parts: 0, moments: 0, lastMs: 0, quickest: Infinity };
    },
  };
}
