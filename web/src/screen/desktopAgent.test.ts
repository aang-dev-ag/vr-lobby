import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopAgentClient, waitForHelper, type AgentBridgeAnswer } from './desktopAgent';

describe('waitForHelper', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('keeps probing until a slowly starting helper answers', async () => {
    let probes = 0;
    const result = waitForHelper(async () => ++probes === 4, 20_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBe(true);
    expect(probes).toBe(4);
  });

  it('gives up when the helper never answers', async () => {
    const result = waitForHelper(async () => false, 3_000);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await result).toBe(false);
  });

  it('stops when cancelled', async () => {
    let cancelled = false;
    const probe = vi.fn(async () => false);
    const result = waitForHelper(probe, 20_000, () => cancelled);
    await vi.advanceTimersByTimeAsync(600);
    cancelled = true;
    await vi.advanceTimersByTimeAsync(600);
    expect(await result).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);
  });
});

describe('the lobby bridge', () => {
  let sockets: FakeSocket[] = [];

  class FakeSocket {
    static readonly OPEN = 1;
    readyState = 1;
    sent: unknown[] = [];
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(readonly url: string) {
      sockets.push(this);
    }
    send(data: string): void {
      this.sent.push(JSON.parse(data));
    }
    close(): void {
      this.readyState = 3;
    }
    say(msg: object): void {
      this.onmessage?.({ data: JSON.stringify(msg) });
    }
  }

  beforeEach(() => {
    sockets = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('window', globalThis);
  });
  afterEach(() => void vi.unstubAllGlobals());

  function connect(hello: object): { client: DesktopAgentClient; socket: FakeSocket; answers: AgentBridgeAnswer[] } {
    const answers: AgentBridgeAnswer[] = [];
    const client = new DesktopAgentClient(() => {}, undefined, undefined, (a) => answers.push(a));
    client.connect('ws://localhost:47800', '');
    const socket = sockets[0]!;
    socket.say({ t: 'hello', ...hello });
    socket.sent = [];
    return { client, socket, answers };
  }

  it('is asked for by nothing but on and off, and the answer is passed on', () => {
    const { client, socket, answers } = connect({ version: 7, bridge: true });
    expect(client.bridgeLinked).toBe(true);
    expect(client.requestBridge(true)).toBe(true);
    expect(client.requestBridge(false)).toBe(true);
    expect(socket.sent).toEqual([{ t: 'bridge', on: true }, { t: 'bridge', on: false }]);
    const answer = { on: true, ok: true, running: true, started: true, url: 'ws://127.0.0.1:47810/page', token: 'x', message: '' };
    socket.say({ t: 'bridge', ...answer });
    socket.say({ t: 'bridge', on: true });
    expect(answers).toEqual([answer, { on: true, ok: false, running: false, started: false, url: '', token: '', message: '' }]);
  });

  it('is not asked of a helper that does not know it', () => {
    const { client, socket } = connect({ version: 6 });
    expect(client.bridgeReady).toBe(false);
    expect(client.bridgeLinked).toBe(false);
    expect(client.requestBridge(true)).toBe(false);
    expect(socket.sent).toEqual([]);
  });

  it('is stopped before the helper is told to quit', () => {
    const { client, socket } = connect({ version: 7, bridge: true });
    client.requestBridge(false);
    client.disconnect(true);
    expect(socket.sent).toEqual([{ t: 'bridge', on: false }, { t: 'quit' }]);
    expect(client.requestBridge(true)).toBe(false);
  });
});
