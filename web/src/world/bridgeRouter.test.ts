import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentLink, AgentLinkOptions, AgentSocket } from './agentLink.ts';
import { createBridgeLink, isMinimalBridgeUrl } from './bridgeRouter.ts';
import type { WorldStore } from './types.ts';

const LEGACY = 'ws://127.0.0.1:47810/v2/page';
const MINIMAL = 'ws://127.0.0.1:47815/minimal/v1';

class Socket implements AgentSocket {
  static all: Socket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  constructor(readonly url: string) {
    Socket.all.push(this);
  }
  send(): void {}
  close(): void {}
}

function options() {
  const onStatus = vi.fn();
  const store = { localPeerId: 0, subscribe: () => () => undefined } as unknown as WorldStore;
  const opts: AgentLinkOptions = { store, getPlayers: () => ({}), listEngines: () => [], onSay: () => undefined, onStatus, WebSocket: Socket };
  return { opts, onStatus };
}

/** A Minimal Bridge client that records what is asked of it. */
function fakeAdapter() {
  const calls: string[] = [];
  let given: AgentLinkOptions | null = null;
  const link = {
    state: 'connecting',
    connect: vi.fn((url: string) => calls.push(`connect ${url}`)),
    sendRequest: vi.fn((text: string) => (calls.push(`request ${text}`), true)),
    disconnect: vi.fn(() => given?.onStatus('off', 0)),
    dispose: vi.fn(() => given?.onStatus('off', 0)),
  };
  const create = vi.fn((opts: AgentLinkOptions) => {
    given = opts;
    return link as unknown as AgentLink;
  });
  const load = vi.fn(async () => ({ createMinimalAgentLink: create }));
  return { link, create, load, calls };
}

afterEach(() => {
  Socket.all = [];
});

describe('the bridge router', () => {
  it('knows a Minimal Bridge by its path or its query', () => {
    expect(isMinimalBridgeUrl(MINIMAL)).toBe(true);
    expect(isMinimalBridgeUrl('wss://pc.example/minimal/v1')).toBe(true);
    expect(isMinimalBridgeUrl('ws://127.0.0.1:47815/?bridge=minimal')).toBe(true);
    expect(isMinimalBridgeUrl(LEGACY)).toBe(false);
    expect(isMinimalBridgeUrl('not a url')).toBe(false);
    expect(isMinimalBridgeUrl('')).toBe(false);
  });

  it('uses the legacy link at once and loads nothing', () => {
    const { opts } = options();
    const adapter = fakeAdapter();
    const link = createBridgeLink(opts, adapter.load);
    link.connect(LEGACY, 't');
    expect(Socket.all.map((s) => s.url)).toEqual([LEGACY]);
    expect(link.state).toBe('connecting');
    expect(link.sendRequest('hi')).toBe(true);
    expect(adapter.load).not.toHaveBeenCalled();
    link.dispose();
    expect(link.state).toBe('off');
  });

  it('loads the Minimal Bridge client once, and holds requests until it is there', async () => {
    const { opts, onStatus } = options();
    const adapter = fakeAdapter();
    const link = createBridgeLink(opts, adapter.load);
    link.connect(MINIMAL, 't');
    expect(link.state).toBe('connecting');
    expect(link.sendRequest('hi')).toBe(true);
    await vi.waitFor(() => expect(adapter.calls).toEqual([`connect ${MINIMAL}`, 'request hi']));
    link.connect(MINIMAL, 't');
    expect(adapter.load).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenCalledWith('connecting', 0);
    expect(Socket.all).toEqual([]);
  });

  it('does not tell the page that it is off when it changes from one bridge to the other', async () => {
    const { opts, onStatus } = options();
    const adapter = fakeAdapter();
    const link = createBridgeLink(opts, adapter.load);
    link.connect(LEGACY, 't');
    link.connect(MINIMAL, 't');
    await vi.waitFor(() => expect(adapter.link.connect).toHaveBeenCalled());
    link.connect(LEGACY, 't');
    expect(adapter.link.disconnect).toHaveBeenCalled();
    expect(onStatus.mock.calls.map(([state]) => state)).not.toContain('off');
  });

  it('makes no client when disposed while it is loading', async () => {
    const { opts, onStatus } = options();
    const adapter = fakeAdapter();
    const link = createBridgeLink(opts, adapter.load);
    link.connect(MINIMAL, 't');
    link.dispose();
    await Promise.resolve();
    await Promise.resolve();
    expect(adapter.create).not.toHaveBeenCalled();
    expect(onStatus).toHaveBeenLastCalledWith('off', 0);
    expect(link.sendRequest('hi')).toBe(false);
  });

  it('does not connect what was turned off while loading', async () => {
    const { opts } = options();
    const adapter = fakeAdapter();
    const link = createBridgeLink(opts, adapter.load);
    link.connect(MINIMAL, 't');
    link.disconnect();
    expect(link.state).toBe('off');
    await vi.waitFor(() => expect(adapter.create).toHaveBeenCalled());
    expect(adapter.link.connect).not.toHaveBeenCalled();
  });

  it('says that the bridge is unreachable when the client cannot be loaded', async () => {
    const { opts, onStatus } = options();
    const link = createBridgeLink(opts, () => Promise.reject(new Error('offline')));
    link.connect(MINIMAL, 't');
    await vi.waitFor(() => expect(onStatus).toHaveBeenLastCalledWith('unreachable', 0));
    expect(link.sendRequest('hi')).toBe(false);
  });
});
