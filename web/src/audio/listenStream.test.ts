import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIP_RATE } from './clip.ts';
import { ListenStream, type ListenSocket } from './listenStream.ts';

class FakeSocket implements ListenSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  samples = 0;
  frames: number[] = [];
  finalized = false;
  closed = false;

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}

  send(data: string | ArrayBufferView<ArrayBuffer>): void {
    if (typeof data === 'string') this.finalized = JSON.parse(data).type === 'Finalize';
    else {
      this.samples += data.byteLength / 2;
      this.frames.push(data.byteLength / 2);
    }
  }
  close(): void {
    this.closed = true;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  result(transcript: string, is_final: boolean, from_finalize = false): void {
    const event = { type: 'Results', is_final, from_finalize, channel: { alternatives: [{ transcript }] } };
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  drop(code = 1006): void {
    this.onclose?.({ code });
  }
}

function start() {
  const sockets: FakeSocket[] = [];
  const texts: string[] = [];
  const stream = new ListenStream({
    url: 'ws://bridge/v1/listen',
    token: 't',
    onText: (text) => texts.push(text),
    connect: (url, protocols) => {
      sockets.push(new FakeSocket(url, protocols));
      return sockets[sockets.length - 1];
    },
  });
  return { stream, sockets, texts, socket: () => sockets[sockets.length - 1] };
}

const seconds = (n: number) => new Float32Array(Math.round(n * CLIP_RATE)).fill(0.1);

describe('ListenStream', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('sends while speaking, shows partials, and ends with the final text', async () => {
    const { stream, texts, socket } = start();
    expect(socket().protocols).toEqual(['token', 't']);
    socket().open();
    stream.push(seconds(0.05));
    expect(socket().samples).toBe(0);
    stream.push(seconds(0.05));
    expect(socket().samples).toBe(CLIP_RATE / 10);
    socket().result('hello', false);
    socket().result('Hello there.', true);
    socket().result('and', false);
    const done = stream.finish();
    expect(socket().finalized).toBe(true);
    socket().result('And you.', true, true);
    await expect(done).resolves.toBe('Hello there. And you.');
    expect(texts).toEqual(['hello', 'Hello there.', 'Hello there. and', 'Hello there. And you.']);
    expect(socket().closed).toBe(true);
  });

  it('keeps a long recording and sends all of it again after a dropped link', async () => {
    const { stream, sockets, socket } = start();
    socket().open();
    for (let i = 0; i < 90; i++) stream.push(seconds(1));
    socket().result('lost words', true);
    socket().drop();
    stream.push(seconds(1));
    await vi.advanceTimersByTimeAsync(600);
    expect(sockets).toHaveLength(2);
    const done = stream.finish();
    socket().open();
    expect(socket().samples).toBe(91 * CLIP_RATE);
    expect(Math.max(...socket().frames)).toBeLessThanOrEqual(CLIP_RATE);
    expect(socket().finalized).toBe(true);
    socket().result('all of it', true, true);
    // What the lost connection had said is not said twice.
    await expect(done).resolves.toBe('all of it');
  });

  it('tries again after a failure and can be asked again when it gives up', async () => {
    const { stream, sockets, socket } = start();
    socket().open();
    stream.push(seconds(1));
    const first = stream.finish();
    const refused = expect(first).rejects.toMatchObject({ code: 'unreachable' });
    for (let i = 0; i < 6; i++) {
      socket().drop();
      await vi.advanceTimersByTimeAsync(5000);
    }
    await refused;
    const tries = sockets.length;
    const second = stream.finish();
    expect(sockets).toHaveLength(tries + 1);
    socket().open();
    expect(socket().samples).toBe(CLIP_RATE);
    socket().result('kept', true, true);
    await expect(second).resolves.toBe('kept');
  });

  it('does not try again with a wrong token', async () => {
    const { stream, sockets, socket } = start();
    const done = stream.finish();
    socket().open();
    socket().drop(4401);
    await expect(done).rejects.toMatchObject({ code: 'bad_token' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });
});
