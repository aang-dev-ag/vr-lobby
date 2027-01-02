import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentLinkState } from '../agents/agentLink.ts';
import {
  createMinimalTransport,
  createStreamSocket,
  MinimalBridgeError,
  REQUEST_TIMEOUT_MS,
  RUN_TIMEOUT_MS,
  STREAM_CLOSE_GRACE_MS,
  STREAM_OPEN_TIMEOUT_MS,
  WELCOME_TIMEOUT_MS,
} from './transport.ts';
import type { MinimalTransportOptions } from './transport.ts';
import type { MinimalStream } from './contracts.ts';
import type { BridgeFrame, Manifest } from './wire.ts';

const URL_ = 'ws://127.0.0.1:47815/minimal/v1';
const MANIFEST: Manifest = {
  executables: [],
  endpoints: [{ id: 'mac', protocol: 'ws' }],
  video: [],
  features: { web_fetch: false, open_url: false, file_read: false },
};

/** Frames of the control socket are JSON; what goes over a stream is kept as it is. */
const sentValue = (data: unknown): unknown => (typeof data === 'string' && data.startsWith('{') ? (JSON.parse(data) as unknown) : data);

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = 'blob';
  sent: unknown[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocols?: string[],
  ) {
    FakeSocket.all.push(this);
  }

  send(data: unknown): void {
    this.sent.push(sentValue(data));
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  receive(frame: BridgeFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  accept(): void {
    this.open();
    this.receive({ type: 'welcome', protocol: 'minimal', version: 2, server_version: 't', manifest: MANIFEST });
  }

  end(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const last = (): FakeSocket => FakeSocket.all[FakeSocket.all.length - 1]!;
const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

function setup(options: MinimalTransportOptions = {}) {
  const transport = createMinimalTransport({ WebSocket: FakeSocket, ...options });
  const states: AgentLinkState[] = [];
  transport.onState((state) => states.push(state));
  return { transport, states };
}

function connected(options: MinimalTransportOptions = {}) {
  const ctx = setup(options);
  ctx.transport.connect(URL_, 'secret');
  last().accept();
  return { ...ctx, socket: last() };
}

/** Opens a stream as far as an open stream socket. */
async function openedStream() {
  const ctx = connected();
  const promise = ctx.transport.openStream({ id: 'mac' });
  ctx.socket.receive({ type: 'stream.opened', req_id: 1, stream_id: 's1' });
  await flush();
  const data = last();
  data.open();
  return { ...ctx, data, stream: await promise };
}

beforeEach(() => {
  FakeSocket.all = [];
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('handshake', () => {
  it('sends hello with the token as a subprotocol and takes the manifest of welcome', () => {
    const { transport, states } = setup({ clientVersion: '9' });
    transport.connect(`${URL_}?token=in-the-address`, ' secret ');
    expect(last().url).toBe(URL_);
    expect(last().protocols).toEqual(['token', 'secret']);
    expect(transport.send({ type: 'exec.close', handle_id: 'x' })).toBe(false);
    last().open();
    expect(last().sent).toEqual([{ type: 'hello', protocol: 'minimal', version: 3, client_version: '9' }]);
    expect(transport.manifest).toBeNull();
    last().accept();
    expect(transport.state).toBe('connected');
    expect(transport.manifest).toEqual(MANIFEST);
    expect(states).toEqual(['connecting', 'connected']);
    expect(transport.send({ type: 'exec.close', handle_id: 'x' })).toBe(true);
  });

  it('passes every frame to the listeners until they are taken away', () => {
    const { transport, socket } = connected();
    const seen: string[] = [];
    transport.onFrame(() => {
      throw new Error('one bad listener');
    });
    const off = transport.onFrame((frame) => seen.push(frame.type));
    socket.receive({ type: 'exec.stdout', handle_id: 'h', seq: 0, line: 'a' });
    socket.onmessage?.({ data: 'not json' });
    off();
    socket.receive({ type: 'exec.stdout', handle_id: 'h', seq: 1, line: 'b' });
    expect(seen).toEqual(['exec.stdout']);
  });

  it('gives up on a welcome of another protocol', () => {
    const { transport } = setup();
    transport.connect(URL_, 'secret');
    last().open();
    last().receive({ type: 'welcome', protocol: 'other', version: 1, server_version: 't', manifest: MANIFEST });
    expect(transport.state).toBe('unreachable');
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('tries again when no welcome comes', () => {
    const { transport } = setup();
    transport.connect(URL_, 'secret');
    last().open();
    vi.advanceTimersByTime(WELCOME_TIMEOUT_MS);
    expect(last().closed).toBe(true);
    expect(transport.state).toBe('unreachable');
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('does not retry an address that is none', () => {
    const { transport } = setup();
    transport.connect('not an address', 'secret');
    expect(transport.state).toBe('unreachable');
    expect(FakeSocket.all).toHaveLength(0);
  });
});

describe('closing and reconnecting', () => {
  it.each([
    [4400, 'unreachable'],
    [4401, 'unauthorized'],
    [4409, 'off'],
  ])('stops on close code %i', (code, state) => {
    const { transport, socket } = connected();
    socket.end(code);
    expect(transport.state).toBe(state);
    expect(transport.manifest).toBeNull();
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('waits twice as long each time, up to 30 s, and starts over after a welcome', () => {
    const { transport, socket } = connected();
    socket.end();
    expect(transport.state).toBe('connecting');
    for (const wait of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      const before = FakeSocket.all.length;
      vi.advanceTimersByTime(wait - 1);
      expect(FakeSocket.all).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(FakeSocket.all).toHaveLength(before + 1);
      last().end();
    }
    expect(transport.state).toBe('unreachable');
    vi.advanceTimersByTime(30_000);
    last().accept();
    last().end();
    const before = FakeSocket.all.length;
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.all).toHaveLength(before + 1);
  });

  it('stays off after disconnect and dispose', () => {
    const { transport, socket } = connected();
    socket.end();
    transport.disconnect();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(transport.state).toBe('off');
    transport.dispose();
    transport.connect(URL_, 'secret');
    expect(FakeSocket.all).toHaveLength(1);
  });
});

describe('requests', () => {
  it('numbers them and matches each answer to its own', async () => {
    const { transport, socket } = connected();
    const first = transport.request<'exec.list'>({ type: 'exec.list' });
    const second = transport.request<'url.open'>({ type: 'url.open', url: 'https://example.com' });
    expect(socket.sent.slice(1)).toEqual([
      { type: 'exec.list', req_id: 1 },
      { type: 'url.open', url: 'https://example.com', req_id: 2 },
    ]);
    socket.receive({ type: 'url.opened', req_id: 2 });
    socket.receive({ type: 'exec.listed', req_id: 1, handles: [] });
    await expect(first).resolves.toMatchObject({ type: 'exec.listed', handles: [] });
    await expect(second).resolves.toMatchObject({ type: 'url.opened' });
  });

  it('rejects with the code of an error frame', async () => {
    const { transport, socket } = connected();
    const result = transport.request<'fs.read'>({ type: 'fs.read', path: '/x' }).catch((error: unknown) => error);
    socket.receive({ type: 'error', req_id: 1, code: 'disabled', message: 'file_read is off' });
    const error = await result;
    expect(error).toBeInstanceOf(MinimalBridgeError);
    expect(error).toMatchObject({ code: 'disabled', message: 'file_read is off' });
  });

  it('rejects when the connection goes, and when there is none', async () => {
    const { transport, socket } = connected();
    const waiting = expect(transport.request<'exec.list'>({ type: 'exec.list' })).rejects.toMatchObject({ code: 'disconnected' });
    socket.end();
    await waiting;
    await expect(transport.request<'exec.list'>({ type: 'exec.list' })).rejects.toMatchObject({ code: 'disconnected' });
  });

  it('times out, and lets go of what a late answer opened', async () => {
    const { transport, socket } = connected();
    const spawn = expect(transport.request<'exec.spawn'>({ type: 'exec.spawn', id: 'a' })).rejects.toMatchObject({ code: 'timeout' });
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS);
    await spawn;
    socket.receive({ type: 'exec.spawned', req_id: 1, handle_id: 'h', cwd: '/' });
    socket.receive({ type: 'stream.opened', req_id: 2, stream_id: 's' });
    expect(socket.sent.slice(2)).toEqual([
      { type: 'exec.close', handle_id: 'h' },
      { type: 'stream.close', stream_id: 's' },
    ]);
  });

  it('waits longer for a run and for a request with its own timeout', async () => {
    const { transport } = connected();
    const failed: string[] = [];
    void transport.request<'exec.run'>({ type: 'exec.run', id: 'stt' }).catch(() => failed.push('run'));
    void transport.request<'http.request'>({ type: 'http.request', id: 'a', method: 'GET', timeout_ms: 60_000 }).catch(() => failed.push('http'));
    await vi.advanceTimersByTimeAsync(64_999);
    expect(failed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toEqual(['http']);
    await vi.advanceTimersByTimeAsync(RUN_TIMEOUT_MS);
    expect(failed).toEqual(['http', 'run']);
  });
});

describe('streams', () => {
  it('opens a binary socket for the stream id with the token', async () => {
    const { data, stream } = await openedStream();
    expect(data.url).toBe('ws://127.0.0.1:47815/minimal/v1/stream/s1');
    expect(data.protocols).toEqual(['token', 'secret']);
    expect(data.binaryType).toBe('arraybuffer');
    expect(stream.id).toBe('s1');
    const got: unknown[] = [];
    stream.onmessage = (message) => got.push(message);
    const buffer = new ArrayBuffer(2);
    data.onmessage?.({ data: buffer });
    data.onmessage?.({ data: 'text' });
    expect(got).toEqual([buffer, 'text']);
    const codes: number[] = [];
    stream.onclose = (code) => codes.push(code);
    stream.send('out');
    expect(data.sent).toEqual(['out']);
    stream.close();
    stream.close();
    expect(data.closed).toBe(true);
    expect(codes).toEqual([1000]);
  });

  it('reports the close code of the far end, which comes by either way', async () => {
    const first = await openedStream();
    const codes: number[] = [];
    first.stream.onclose = (code) => codes.push(code);
    first.data.end(1000);
    expect(codes).toEqual([]);
    first.socket.receive({ type: 'stream.closed', stream_id: 's1', code: 4409 });
    expect(codes).toEqual([4409]);

    const second = await openedStream();
    second.stream.onclose = (code) => codes.push(code);
    second.socket.receive({ type: 'stream.closed', stream_id: 's1', code: 4401 });
    second.data.end(1000);
    const third = await openedStream();
    third.stream.onclose = (code) => codes.push(code);
    third.data.end(1001);
    vi.advanceTimersByTime(STREAM_CLOSE_GRACE_MS);
    expect(codes).toEqual([4409, 4401, 1001]);
  });

  it('closes its streams when the control connection goes', async () => {
    const { socket, data, stream } = await openedStream();
    const codes: number[] = [];
    stream.onclose = (code) => codes.push(code);
    socket.end();
    expect(data.closed).toBe(true);
    expect(codes).toEqual([1006]);
  });

  it('rejects a stream that does not open, and a refused one', async () => {
    const { transport, socket } = connected();
    const unopened = expect(transport.openStream({ id: 'mac' })).rejects.toMatchObject({ code: 'failed' });
    socket.receive({ type: 'stream.opened', req_id: 1, stream_id: 's1' });
    await flush();
    await vi.advanceTimersByTimeAsync(STREAM_OPEN_TIMEOUT_MS);
    await unopened;
    expect(socket.sent).toContainEqual({ type: 'stream.close', stream_id: 's1' });

    const refused = expect(transport.openStream({ id: 'no' })).rejects.toMatchObject({ code: 'unknown_id' });
    socket.receive({ type: 'error', req_id: 2, code: 'unknown_id', message: 'no such endpoint' });
    await refused;
  });
});

describe('createStreamSocket', () => {
  const stream = (): MinimalStream & { closed: boolean } => ({
    id: 's',
    closed: false,
    onmessage: null,
    onclose: null,
    send: vi.fn(),
    close() {
      this.closed = true;
    },
  });

  it('closes a stream that arrives after it was given up', async () => {
    const late = stream();
    const socket = createStreamSocket(() => Promise.resolve(late));
    socket.close();
    await flush();
    expect(late.closed).toBe(true);
    expect(socket.readyState).toBe(3);
  });

  it('closes as abnormal when the stream is refused', async () => {
    const socket = createStreamSocket(() => Promise.reject(new Error('no')));
    const codes: number[] = [];
    socket.onclose = (ev) => codes.push(ev.code);
    await flush();
    expect(codes).toEqual([1006]);
  });
});
