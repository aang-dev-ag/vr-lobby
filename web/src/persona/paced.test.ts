import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPacer, currentPace, sendPaced, type Line } from './paced.ts';

/** A channel whose queue empties at `bytesPerSec`; null once it is closed. */
function channel(bytesPerSec: number) {
  let queued = 0;
  let at = Date.now();
  let open = true;
  let most = 0;
  const sent: number[] = [];
  const look = (): number => {
    queued = Math.max(0, queued - ((Date.now() - at) * bytesPerSec) / 1000);
    at = Date.now();
    return queued;
  };
  const line: Line = { queued: () => (open ? look() : null), drained: () => new Promise<void>(() => undefined) };
  return {
    line,
    sent,
    send: (bytes: number) => (piece: number): number => {
      queued = look() + bytes;
      most = Math.max(most, queued);
      sent.push(piece);
      return bytes;
    },
    close: () => (open = false),
    get most(): number {
      return most;
    },
  };
}

const PIECE = 20 * 1024;
const outcome = (run: Promise<void>): Promise<string> => run.then(() => 'sent', (err: { reason: string }) => err.reason);

describe('sending in paced pieces', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('keeps little queued, keeps to its rate and keeps the order', async () => {
    const fast = channel(10_000_000);
    const started = Date.now();
    let took = 0;
    const run = outcome(sendPaced(64, fast.send(PIECE), fast.line)).then((how) => ((took = Date.now() - started), how));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await run).toBe('sent');
    expect(fast.sent).toEqual(Array.from({ length: 64 }, (_, i) => i));
    expect(took).toBeGreaterThan(((63 * PIECE) / currentPace().bytesPerSec) * 1000 - 600);
    expect(fast.most).toBeLessThanOrEqual(currentPace().highWaterBytes + PIECE);
  });

  it('backs off on a link slower than its rate, so that the link is not kept full', async () => {
    const slow = channel(30_000);
    const run = outcome(sendPaced(48, slow.send(PIECE), slow.line));
    await vi.advanceTimersByTimeAsync(10_000);
    const early = slow.sent.length;
    await vi.advanceTimersByTimeAsync(10_000);
    // Ten seconds could carry 14 pieces; at the least rate it hands over 10.
    expect(slow.sent.length - early).toBeGreaterThanOrEqual(9);
    expect(slow.sent.length - early).toBeLessThanOrEqual(11);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await run).toBe('sent');
    expect(slow.most).toBeLessThanOrEqual(currentPace().highWaterBytes + PIECE);
  });

  it('goes on as soon as the channel says that it drained', async () => {
    let queued = 0;
    let drained: () => void = () => undefined;
    let sent = 0;
    const line: Line = { queued: () => queued, drained: () => new Promise<void>((resolve) => (drained = resolve)) };
    void sendPaced(3, () => (sent++, (queued = currentPace().highWaterBytes + 1)), line, undefined, { ...currentPace(), bytesPerSec: 1e12 });
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toBe(1);
    queued = 0;
    drained();
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toBe(2);
  });

  it('gives up when nothing moves, when the whole takes too long, when the channel closes and when told to', async () => {
    const stuck = channel(0);
    const still = outcome(sendPaced(64, stuck.send(PIECE), stuck.line));
    await vi.advanceTimersByTimeAsync(currentPace().stallMs + 1000);
    expect(await still).toBe('slow');
    expect(stuck.sent.length).toBeLessThanOrEqual(2);

    const crawl = channel(5000);
    const long = outcome(sendPaced(64, crawl.send(PIECE), crawl.line));
    await vi.advanceTimersByTimeAsync(currentPace().maxMs + 1000);
    expect(await long).toBe('slow');

    const lost = channel(80_000);
    const dropped = outcome(sendPaced(64, lost.send(PIECE), lost.line));
    await vi.advanceTimersByTimeAsync(1000);
    lost.close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await dropped).toBe('dropped');

    const unwanted = channel(80_000);
    const gone = new AbortController();
    const cancelled = outcome(sendPaced(64, unwanted.send(PIECE), unwanted.line, gone.signal));
    await vi.advanceTimersByTimeAsync(1000);
    const after = unwanted.sent.length;
    gone.abort();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await cancelled).toBe('cancelled');
    expect(unwanted.sent.length).toBe(after);
  });

  it('paces what comes as it is made alike: a wait for more is not the link’s, and a slow link is not kept full', async () => {
    // Speech: a quarter of a second at a time, 10.7 KB each, for longer than a whole may take.
    const PART = 10_700;
    const good = channel(10_000_000);
    const pacer = createPacer(good.line);
    const send = good.send(PART);
    let failed: unknown;
    for (let part = 0; part < 800 && failed === undefined; part++) {
      try {
        await pacer.turn();
        pacer.sent(send(part));
      } catch (err) {
        failed = err;
      }
      pacer.rest();
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(failed).toBeUndefined();
    expect(good.sent).toHaveLength(800);
    expect(good.most).toBeLessThanOrEqual(PART);

    // A link slower than speech: what was said waits here and not in the channel, where it would hold up the rest.
    const slow = channel(30_000);
    const behind = createPacer(slow.line);
    const run = (async () => {
      for (let part = 0; part < 120; part++) {
        await behind.turn();
        behind.sent(slow.send(PART)(part));
      }
    })();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(slow.sent.length).toBeLessThan(60);
    await vi.advanceTimersByTimeAsync(60_000);
    await run;
    expect(slow.sent).toEqual(Array.from({ length: 120 }, (_, i) => i));
    expect(slow.most).toBeLessThanOrEqual(currentPace().highWaterBytes + PART);
  });
});
