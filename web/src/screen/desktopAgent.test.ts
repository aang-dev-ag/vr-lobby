import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopAgentClient, waitForHelper } from './desktopAgent';
import { readHelperMessage } from './helperMessages';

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

describe('typing through the helper', () => {
  afterEach(() => void vi.unstubAllGlobals());

  function connected(version: number) {
    const sent: string[] = [];
    const sockets: Array<{ onmessage: (ev: { data: string }) => void }> = [];
    class Socket {
      static readonly OPEN = 1;
      readyState = 1;
      onmessage: (ev: { data: string }) => void = () => {};
      constructor() {
        sockets.push(this);
      }
      send(data: string): void {
        sent.push(data);
      }
      close(): void {}
    }
    vi.stubGlobal('WebSocket', Socket);
    const agent = new DesktopAgentClient(() => {});
    agent.connect('ws://localhost:47800', '');
    sockets[0].onmessage({ data: JSON.stringify({ t: 'hello', version }) });
    agent.setTarget({ surface: 'monitor', nativeId: null, width: 100, height: 100 });
    sent.length = 0;
    return { agent, sent };
  }

  it('sends text, backspaces and clearing to a helper that types', () => {
    const { agent, sent } = connected(8);
    expect(agent.type('hi')).toBe(true);
    agent.erase(2);
    agent.clearField();
    expect(sent.map((s) => JSON.parse(s))).toEqual([{ t: 'text', text: 'hi' }, { t: 'erase', count: 2 }, { t: 'clear' }]);
  });

  it('sends an older helper nothing of it', () => {
    const { agent, sent } = connected(7);
    expect(agent.typeable()).toBe(false);
    expect(agent.type('hi')).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe('what the helper says', () => {
  it('is read with what an older one leaves out filled in', () => {
    const read = (message: object) => readHelperMessage(JSON.stringify(message));
    expect(read({ t: 'hello' })).toEqual({ t: 'hello', version: 1, canUpdate: false });
    expect(read({ t: 'library', games: [{ id: 1, name: 'A' }] })).toEqual({ t: 'library', steam: true, games: [{ id: 1, name: 'A' }], problem: '', hidden: 0 });
    expect(read({ t: 'updated', ok: true, version: 11 })).toEqual({ t: 'updated', ok: true, message: '' });
  });

  it('is nothing where it is not known, and no cover where it is not a picture', () => {
    for (const data of ['{', '7', '{"t":"later"}', '{"t":"launched"}', new ArrayBuffer(2)]) expect(readHelperMessage(data)).toBeNull();
    for (const data of [null, '', '"><script>']) expect(readHelperMessage(JSON.stringify({ t: 'art', id: 5, data }))).toEqual({ t: 'art', id: 5, data: '' });
  });
});
