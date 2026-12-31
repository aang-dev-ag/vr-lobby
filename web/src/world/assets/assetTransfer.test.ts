import { NET_LIMITS } from '../../net/limits.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORLD_ASSET_CHUNK_BYTES, type WorldAssetMessage, type WorldAssetMime } from '../types.ts';
import {
  ASSETS_LOW_WATER_BYTES,
  ASSET_MAX_ATTEMPTS,
  ASSET_TIMEOUT_MS,
  createAssetTransfer,
  type AssetTransfer,
} from './assetTransfer.ts';

const mime: WorldAssetMime = 'image/png';
const hashOf = (n: number): string => n.toString(16).padStart(64, '0');
const bytesOf = (n: number, size: number): Uint8Array => new Uint8Array(size).map((_, i) => (i * 13 + n) & 255);

let time = 0;
/** Lets promises of any depth settle. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

interface Side {
  transfer: AssetTransfer;
  has: Map<string, Uint8Array>;
  messages: WorldAssetMessage[];
  /** In the channel's buffer. */
  chunks: Uint8Array[];
  peakBuffered: number;
  canAsk: boolean;
  verdict: (bytes: Uint8Array) => { problem: string; retry: boolean } | null;
}

function makeSide(): Side {
  const buffered = (): number => side.chunks.reduce((n, c) => n + c.length, 0);
  const side: Side = {
    has: new Map(),
    messages: [],
    chunks: [],
    peakBuffered: 0,
    canAsk: true,
    verdict: () => null,
    transfer: createAssetTransfer({
      send: (msg) => side.messages.push(msg),
      sendChunk: (bytes) => {
        side.chunks.push(bytes.slice());
        side.peakBuffered = Math.max(side.peakBuffered, buffered());
        return true;
      },
      bufferedAmount: buffered,
      canAsk: () => side.canAsk,
      load: async (hash) => (side.has.has(hash) ? { mime, bytes: side.has.get(hash)! } : null),
      accept: async (hash, _mime, bytes) => {
        const bad = side.verdict(bytes);
        if (!bad) side.has.set(hash, bytes);
        return bad;
      },
      changed: () => {},
      now: () => time,
    }),
  };
  return side;
}

/** Delivers messages at once and one chunk per round, as a slow link does. `chunksFirst`: the other order. */
async function run(a: Side, b: Side, { rounds = 5000, chunksFirst = false } = {}): Promise<void> {
  const messages = (from: Side, to: Side): void => from.messages.splice(0).forEach((m) => to.transfer.handleMessage(m));
  const chunk = (from: Side, to: Side): void => {
    const next = from.chunks.shift();
    if (!next) return;
    to.transfer.handleChunk(next);
    if (from.chunks.reduce((n, c) => n + c.length, 0) <= ASSETS_LOW_WATER_BYTES) from.transfer.drained();
  };
  for (let i = 0; i < rounds; i++) {
    const steps = [messages, chunk];
    if (chunksFirst) steps.reverse();
    for (const step of steps) {
      step(a, b);
      step(b, a);
    }
    await settle();
    if (!a.messages.length && !b.messages.length && !a.chunks.length && !b.chunks.length) return;
  }
}

let a: Side;
let b: Side;
beforeEach(() => {
  time = 0;
  a = makeSide();
  b = makeSide();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('asset transfer', () => {
  it('moves an asset of several chunks without filling the channel', async () => {
    const bytes = bytesOf(1, 1_000_001);
    a.has.set(hashOf(1), bytes);
    b.transfer.want(hashOf(1));
    await run(a, b);
    expect(b.has.get(hashOf(1))).toEqual(bytes);
    expect(b.transfer.stateOf(hashOf(1))).toBeNull();
    expect(a.peakBuffered).toBeGreaterThan(ASSETS_LOW_WATER_BYTES);
    expect(a.peakBuffered).toBeLessThan(NET_LIMITS.assetQueue.value * 1024 + WORLD_ASSET_CHUNK_BYTES + 100);
    expect([a.transfer.bytesSent, b.transfer.bytesReceived]).toEqual([bytes.length, bytes.length]);
    expect(a.transfer.active || b.transfer.active).toBe(false);
  });

  it('does not depend on the order of the two channels', async () => {
    a.has.set(hashOf(1), bytesOf(1, 40_000));
    b.transfer.want(hashOf(1));
    b.messages.splice(0).forEach((m) => a.transfer.handleMessage(m));
    await settle();
    // All the bytes, and only then the meta.
    a.chunks.splice(0).forEach((c) => b.transfer.handleChunk(c));
    await settle();
    expect(b.has.size).toBe(0);
    expect(b.transfer.stateOf(hashOf(1))).toMatchObject({ state: 'loading', received: 40_000, size: 40_000 });
    await run(a, b, { chunksFirst: true });
    expect(b.has.size).toBe(1);
  });

  it('asks for two at a time and gets all, both ways at once', async () => {
    for (let n = 0; n < 7; n++) {
      a.has.set(hashOf(n), bytesOf(n, 20_000 + n));
      b.has.set(hashOf(100 + n), bytesOf(n, 100));
    }
    for (let n = 0; n < 7; n++) {
      b.transfer.want(hashOf(n));
      a.transfer.want(hashOf(100 + n));
    }
    expect(b.messages).toHaveLength(2);
    await run(a, b);
    expect(a.has.size).toBe(14);
    expect(b.has.size).toBe(14);
  });

  it('waits until the friend can be asked', async () => {
    a.has.set(hashOf(1), bytesOf(1, 10));
    b.canAsk = false;
    b.transfer.want(hashOf(1));
    b.transfer.poll();
    expect(b.messages).toEqual([]);
    expect(b.transfer.stateOf(hashOf(1))!.state).toBe('waiting');
    b.canAsk = true;
    b.transfer.poll();
    await run(a, b);
    expect(b.has.size).toBe(1);
  });

  it('takes no for an answer, and a later yes', async () => {
    b.transfer.want(hashOf(1));
    await run(a, b);
    expect(b.transfer.stateOf(hashOf(1))!.state).toBe('missing');
    expect(b.transfer.active).toBe(false);
    a.has.set(hashOf(1), bytesOf(1, 10));
    a.transfer.arrived(hashOf(1));
    await settle();
    await run(a, b);
    expect(b.has.size).toBe(1);
  });

  it('asks again for what was damaged, a bounded number of times', async () => {
    const good = bytesOf(1, 30_000);
    a.has.set(hashOf(1), good);
    let damaged = 1;
    b.verdict = () => (damaged-- > 0 ? { problem: 'it was damaged on the way', retry: true } : null);
    b.transfer.want(hashOf(1));
    await run(a, b);
    expect(b.has.get(hashOf(1))).toEqual(good);
    expect(a.transfer.bytesSent).toBe(60_000);

    b.has.clear();
    b.verdict = () => ({ problem: 'it was damaged on the way', retry: true });
    b.transfer.want(hashOf(1));
    await run(a, b);
    expect(b.transfer.stateOf(hashOf(1))).toMatchObject({ state: 'failed', problem: 'it was damaged on the way' });
    expect(a.transfer.bytesSent).toBe(60_000 + ASSET_MAX_ATTEMPTS * 30_000);
  });

  it('does not ask again for what will never be good', async () => {
    a.has.set(hashOf(1), bytesOf(1, 10));
    b.verdict = () => ({ problem: 'too many triangles', retry: false });
    b.transfer.want(hashOf(1));
    await run(a, b);
    expect(b.transfer.stateOf(hashOf(1))).toMatchObject({ state: 'failed', problem: 'too many triangles' });
    expect(a.transfer.bytesSent).toBe(10);
  });

  it('starts over when a chunk is lost or silence lasts too long', async () => {
    const bytes = bytesOf(1, 100_000);
    a.has.set(hashOf(1), bytes);
    b.transfer.want(hashOf(1));
    b.messages.splice(0).forEach((m) => a.transfer.handleMessage(m));
    await settle();
    a.chunks.splice(1, 1);
    await run(a, b);
    expect(b.transfer.stateOf(hashOf(1))!.received).toBe(WORLD_ASSET_CHUNK_BYTES);
    time += ASSET_TIMEOUT_MS - 1;
    b.transfer.poll();
    expect(b.messages).toEqual([]);
    time += 1;
    b.transfer.poll();
    await run(a, b);
    expect(b.has.get(hashOf(1))).toEqual(bytes);
  });

  it('gives up on a friend who never answers, without holding up the next', async () => {
    b.transfer.want(hashOf(1));
    for (let i = 0; i < ASSET_MAX_ATTEMPTS; i++) {
      expect(b.transfer.stateOf(hashOf(1))!.state).toBe('loading');
      time += ASSET_TIMEOUT_MS;
      b.transfer.poll();
    }
    expect(b.transfer.stateOf(hashOf(1))!.state).toBe('failed');
    expect(b.transfer.active).toBe(false);
  });

  it('carries on after a reconnect, also with what it had given up', async () => {
    const bytes = bytesOf(1, 200_000);
    a.has.set(hashOf(1), bytes);
    b.transfer.want(hashOf(1));
    await run(a, b, { rounds: 4 });
    expect(b.transfer.stateOf(hashOf(1))!.received).toBeGreaterThan(0);
    for (const side of [a, b]) {
      side.transfer.closed();
      side.messages.length = side.chunks.length = 0;
    }
    expect(b.transfer.stateOf(hashOf(1))).toMatchObject({ state: 'waiting', received: 0 });
    expect(a.transfer.serving()).toEqual([]);
    for (const side of [a, b]) side.transfer.opened();
    await run(a, b);
    expect(b.has.get(hashOf(1))).toEqual(bytes);
  });

  it('hands what it was sending to the next build of the page', async () => {
    const bytes = bytesOf(1, 200_000);
    a.has.set(hashOf(1), bytes);
    b.transfer.want(hashOf(1));
    await run(a, b, { rounds: 4 });
    const next = makeSide();
    next.has = a.has;
    next.chunks = a.chunks; // the channel lives on, and so does what is in it
    next.transfer.resume(a.transfer.serving());
    await settle();
    await run(next, b);
    expect(b.has.get(hashOf(1))).toEqual(bytes);
  });

  it('ignores what it did not ask for', async () => {
    a.has.set(hashOf(1), bytesOf(1, 10));
    b.transfer.handleMessage({ type: 'world_asset_meta', hash: hashOf(1), size: 10, mime });
    a.transfer.handleMessage({ type: 'world_asset_need', hash: hashOf(1) });
    await settle();
    a.chunks.forEach((c) => b.transfer.handleChunk(c));
    b.transfer.handleChunk(new Uint8Array(3));
    await settle();
    expect(b.has.size).toBe(0);
    expect(b.transfer.stateOf(hashOf(1))).toBeNull();
  });

  it('drops what nobody needs any more', async () => {
    a.has.set(hashOf(1), bytesOf(1, 100_000));
    a.has.set(hashOf(2), bytesOf(2, 10));
    b.transfer.want(hashOf(1));
    await run(a, b, { rounds: 2 });
    b.transfer.forget(hashOf(1));
    b.transfer.want(hashOf(2));
    await run(a, b);
    expect([...b.has.keys()]).toEqual([hashOf(2)]);
  });

  it('bounds the requests it takes', async () => {
    for (let n = 0; n < 100; n++) a.transfer.handleMessage({ type: 'world_asset_need', hash: hashOf(n) });
    expect(a.transfer.serving().length).toBeLessThanOrEqual(16);
  });
});
