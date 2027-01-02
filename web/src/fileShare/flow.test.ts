import { expect, it } from 'vitest';
import { CHUNK_BYTES } from './chunk.ts';
import { createFlow } from './flow.ts';

/** Sends over a line of this speed for some seconds, between pages that look at what came once in `frameMs`; gives the bytes per second that arrived and the longest queue, in ms. */
function run(bytesPerMs: number, delayMs: number, seconds: number, frameMs = 1, laterFrameMs = frameMs): { rate: number; queueMs: number } {
  const flow = createFlow();
  const acks: Array<{ at: number; total: number }> = [];
  let sent = 0;
  let arrived = 0;
  let free = 0;
  let queueMs = 0;
  for (let now = 0; now < seconds * 1000; now++) {
    const everyMs = now < 3000 ? frameMs : laterFrameMs;
    if (now % everyMs !== 0) continue;
    while (acks[0] && acks[0].at <= now) {
      arrived = acks.shift()!.total;
      flow.acked(arrived, now);
    }
    while (flow.room) {
      sent += CHUNK_BYTES;
      flow.sent(CHUNK_BYTES, now);
      queueMs = Math.max(queueMs, free - now);
      free = Math.max(free, now) + CHUNK_BYTES / bytesPerMs;
      acks.push({ at: Math.ceil(free / everyMs) * everyMs + delayMs, total: sent });
    }
  }
  return { rate: arrived / seconds, queueMs };
}

it('uses most of a line and lets no long queue build up, whatever its speed', () => {
  const fast = run(4000, 40, 20);
  expect(fast.rate).toBeGreaterThan(2_800_000);
  expect(fast.queueMs).toBeLessThan(120);
  const home = run(1000, 60, 20);
  expect(home.rate).toBeGreaterThan(700_000);
  expect(home.queueMs).toBeLessThan(200);
  // At 768 kbit/s one part takes 170 ms.
  const slow = run(96, 60, 30);
  expect(slow.rate).toBeGreaterThan(60_000);
  expect(slow.queueMs).toBeLessThan(700);
  // Pages that are slow to draw.
  // A page that becomes slow finds its speed again.
  const later = run(1000, 40, 60, 1, 200);
  expect(later.rate).toBeGreaterThan(400_000);
  const busy = run(2000, 40, 20, 90);
  expect(busy.rate).toBeGreaterThan(1_000_000);
});
