import { describe, expect, it, vi } from 'vitest';
import type { AgentLink, AgentLinkOptions } from './agentLink.ts';
import { createBridgeLink } from './bridgeLink.ts';
import type { WorldStore } from '../world/types.ts';

const MINIMAL = 'ws://127.0.0.1:47815/minimal/v1';

function options() {
  const onStatus = vi.fn();
  const store = { localPeerId: 0, subscribe: () => () => undefined } as unknown as WorldStore;
  const opts: AgentLinkOptions = { store, getPlayers: () => ({}), listEngines: () => [], onSay: () => undefined, onStatus };
  return { opts, onStatus };
}

/** A bridge client that records what is asked of it. */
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

describe('the bridge link', () => {
  it('loads the bridge client once, and holds requests until it is there', async () => {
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
