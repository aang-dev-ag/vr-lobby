import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFederationManager } from './federation.ts';
import { createMinimalTransport } from './transport.ts';
import type { RemoteBridge } from './contracts.ts';
import type { BridgeFrame, Manifest } from './wire.ts';

const MANIFEST: Manifest = {
  executables: [],
  endpoints: [{ id: 'mac-bridge', protocol: 'ws' }],
  video: [],
  features: { web_fetch: false, open_url: false, file_read: false },
};
const WELCOME: BridgeFrame = { type: 'welcome', protocol: 'minimal', version: 1, server_version: 't', manifest: MANIFEST };

type Sent = Record<string, unknown>;
/** Frames of a control socket are JSON; what goes over a stream is kept as it is. */
const sentValue = (data: string): Sent => (data.startsWith('{') ? (JSON.parse(data) as Sent) : { raw: data });

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = 'blob';
  sent: Sent[] = [];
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

  send(data: string): void {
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

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  end(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const last = (): FakeSocket => FakeSocket.all[FakeSocket.all.length - 1]!;
const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);
const TUNNELED: RemoteBridge = { id: 'mac', kind: 'tunneled', endpoint_id: 'mac-bridge', token: 'remote-token' };
const DIRECT: RemoteBridge = { id: 'ts', kind: 'direct', url: 'wss://mac.example.ts.net:47815/minimal/v1', token: 'ts-token' };

function setup() {
  const primary = createMinimalTransport({ WebSocket: FakeSocket });
  const federation = createFederationManager(primary, { transport: { WebSocket: FakeSocket } });
  const changes: string[] = [];
  federation.onChange((all) => changes.push(all.map((t) => `${t.id}:${t.transport.state}`).join(' ')));
  return { primary, federation, changes };
}

function connectPrimary(primary: ReturnType<typeof setup>['primary']): FakeSocket {
  primary.connect('ws://127.0.0.1:47815/minimal/v1', 'local-token');
  const socket = last();
  socket.open();
  socket.receive(WELCOME);
  return socket;
}

/** The primary bridge opens the stream the page asked for, and its socket. */
async function openTunnelSocket(control: FakeSocket, streamId: string): Promise<FakeSocket> {
  const asked = control.sent.filter((frame) => frame.type === 'stream.open').at(-1)!;
  control.receive({ type: 'stream.opened', req_id: asked.req_id, stream_id: streamId });
  await flush();
  const socket = last();
  socket.open();
  await flush();
  return socket;
}

beforeEach(() => {
  FakeSocket.all = [];
  vi.useFakeTimers();
});
afterEach(() => void vi.useRealTimers());

describe('direct remotes', () => {
  it('dials its address and tells of changes', () => {
    const { primary, federation, changes } = setup();
    federation.add(DIRECT);
    expect(last().url).toBe(DIRECT.url);
    expect(last().protocols).toEqual(['token', 'ts-token']);
    last().open();
    last().receive(WELCOME);
    expect(federation.transport('ts')?.state).toBe('connected');
    expect(federation.transport('')).toBe(primary);
    expect(federation.transport('nobody')).toBeNull();
    expect(federation.remotes).toEqual([DIRECT]);
    expect(changes.at(-1)).toBe(':off ts:connected');
    federation.remove('ts');
    expect(last().closed).toBe(true);
    expect(federation.remotes).toEqual([]);
    expect(changes.at(-1)).toBe(':off');
    const count = changes.length;
    federation.remove('ts');
    expect(changes).toHaveLength(count);
  });

  it('leaves an unchanged remote alone, replaces a changed one and refuses the primary id', () => {
    const { federation } = setup();
    federation.add(DIRECT);
    federation.add({ ...DIRECT });
    federation.add({ ...DIRECT, id: '' });
    expect(FakeSocket.all).toHaveLength(1);
    federation.add({ ...DIRECT, token: 'new' });
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[0]!.closed).toBe(true);
    expect(federation.remotes).toHaveLength(1);
    federation.dispose();
    expect(last().closed).toBe(true);
    federation.add(DIRECT);
    expect(FakeSocket.all).toHaveLength(2);
  });
});

describe('tunneled remotes', () => {
  it('speaks the protocol inside a stream of the primary bridge', async () => {
    const { primary, federation } = setup();
    federation.add(TUNNELED);
    expect(FakeSocket.all).toHaveLength(0);
    const control = connectPrimary(primary);
    expect(control.sent.at(-1)).toMatchObject({ type: 'stream.open', id: 'mac-bridge', subprotocols: ['token', 'remote-token'] });
    const tunnel = await openTunnelSocket(control, 't1');
    expect(tunnel.url).toBe('ws://127.0.0.1:47815/minimal/v1/stream/t1');
    expect(tunnel.protocols).toEqual(['token', 'local-token']);
    expect(tunnel.sent).toEqual([{ type: 'hello', protocol: 'minimal', version: 2 }]);
    tunnel.receive(WELCOME);
    const remote = federation.transport('mac')!;
    expect(remote.state).toBe('connected');

    // A call of an agent on the other computer, and its answer, go the same way.
    const seen: BridgeFrame[] = [];
    remote.onFrame((frame) => seen.push(frame));
    tunnel.receive({ type: 'mcp.request', session_id: 's', call_id: 3, payload: {} });
    expect(seen.map((frame) => frame.type)).toEqual(['mcp.request']);
    remote.send({ type: 'mcp.response', call_id: 3, payload: {} });
    expect(tunnel.sent.at(-1)).toEqual({ type: 'mcp.response', call_id: 3, payload: {} });

    // Its own streams are reached through the same endpoint.
    const opening = remote.openStream({ id: 'whisper' });
    expect(tunnel.sent.at(-1)).toMatchObject({ type: 'stream.open', id: 'whisper' });
    tunnel.receive({ type: 'stream.opened', req_id: tunnel.sent.at(-1)!.req_id, stream_id: 'r9' });
    await flush();
    expect(control.sent.at(-1)).toMatchObject({ type: 'stream.open', id: 'mac-bridge', path_suffix: 'stream/r9' });
    const inner = await openTunnelSocket(control, 't2');
    const stream = await opening;
    expect(stream.id).toBe('r9');
    stream.send('audio');
    expect(inner.sent).toEqual([{ raw: 'audio' }]);
  });

  it('goes with the primary connection and comes back with it', async () => {
    const { primary, federation, changes } = setup();
    const control = connectPrimary(primary);
    federation.add(TUNNELED);
    const tunnel = await openTunnelSocket(control, 't1');
    tunnel.receive(WELCOME);
    control.end();
    expect(tunnel.closed).toBe(true);
    expect(federation.transport('mac')?.state).toBe('off');
    expect(changes.at(-1)).toBe(':connecting mac:off');

    await vi.advanceTimersByTimeAsync(1_000);
    const again = last();
    again.open();
    again.receive(WELCOME);
    const rebuilt = await openTunnelSocket(again, 't3');
    rebuilt.receive(WELCOME);
    expect(federation.transport('mac')?.state).toBe('connected');
    expect(changes.at(-1)).toBe(':connected mac:connected');
  });

  it.each([
    [4401, 'unauthorized'],
    [4409, 'off'],
  ])('stops when the far bridge closes with %i', async (code, state) => {
    const { primary, federation } = setup();
    const control = connectPrimary(primary);
    federation.add(TUNNELED);
    const tunnel = await openTunnelSocket(control, 't1');
    tunnel.receive(WELCOME);
    tunnel.end(1000);
    control.receive({ type: 'stream.closed', stream_id: 't1', code });
    expect(federation.transport('mac')?.state).toBe(state);
    const count = FakeSocket.all.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(count);
  });

  it('asks again after a while when its stream drops, and closes it when removed', async () => {
    const { primary, federation } = setup();
    const control = connectPrimary(primary);
    federation.add(TUNNELED);
    const tunnel = await openTunnelSocket(control, 't1');
    tunnel.receive(WELCOME);
    tunnel.end(1006);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(control.sent.filter((frame) => frame.type === 'stream.open')).toHaveLength(2);
    const second = await openTunnelSocket(control, 't2');
    federation.remove('mac');
    expect(second.closed).toBe(true);
  });
});
