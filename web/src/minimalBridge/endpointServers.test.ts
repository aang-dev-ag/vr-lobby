import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MinimalStream, MinimalTransport } from './contracts.ts';
import { createEndpointServers } from './endpointServers.ts';
import type { BridgeFrame, Manifest } from './wire.ts';

const MANIFEST: Manifest = {
  executables: [
    { id: 'glados-tts', kind: 'stdio-bytes' },
    { id: 'kokoro', kind: 'stdio-bytes' },
  ],
  endpoints: [
    { id: 'glados-tts', protocol: 'tcp' },
    { id: 'kokoro', protocol: 'http' },
    { id: 'piper-tts', protocol: 'tcp' },
  ],
  video: [],
  features: { web_fetch: false, open_url: false, file_read: false },
};

const refused = (message: string): Error => Object.assign(new Error(message), { code: 'failed' });
const DOWN = 'could not connect to the endpoint';

/** A bridge with one computer behind it: which servers listen, and which processes it runs. */
function fakeBridge() {
  const listening = new Set<string>();
  const running = new Map<string, string>();
  const frames: Array<Record<string, unknown> & { type: string }> = [];
  const streams: MinimalStream[] = [];
  const frameListeners = new Set<(frame: BridgeFrame) => void>();
  const stateListeners = new Set<(state: string) => void>();
  let handles = 0;
  /** What a spawned program does: by default it listens at once. */
  const world = { state: 'connected', onSpawn: (id: string): void => void listening.add(id), spawnError: null as string | null };
  const emit = (frame: Record<string, unknown>): void => frameListeners.forEach((listener) => listener(frame as unknown as BridgeFrame));
  const exit = (id: string): void => {
    for (const [handle, of] of running) {
      if (of !== id) continue;
      running.delete(handle);
      listening.delete(id);
      emit({ type: 'exec.exited', handle_id: handle, code: 1 });
    }
  };
  const transport = {
    get state() {
      return world.state;
    },
    get manifest() {
      return MANIFEST;
    },
    send(frame: { type: string; handle_id: string }) {
      frames.push(frame);
      if (frame.type === 'exec.close') exit(running.get(frame.handle_id) ?? '');
      return true;
    },
    async request(frame: Record<string, unknown> & { type: string; id: string }) {
      frames.push(frame);
      if (frame.type === 'exec.list') return { type: 'exec.listed', handles: [...running].map(([handle_id, id]) => ({ handle_id, id, cwd: '' })) };
      if (frame.type === 'exec.attach') return { type: 'exec.attached', handle_id: frame['handle_id'], cwd: '', truncated: false };
      if (frame.type === 'exec.spawn') {
        if (world.spawnError !== null) throw refused(world.spawnError);
        const handle = `h${++handles}`;
        running.set(handle, frame.id);
        world.onSpawn(frame.id);
        return { type: 'exec.spawned', handle_id: handle, cwd: '' };
      }
      if (frame.type === 'http.request') return listening.has(frame.id) ? { type: 'http.response', ok: true, status: 200 } : { type: 'http.response', ok: false, error: DOWN };
      throw new Error(`unexpected ${frame.type}`);
    },
    async openStream(open: { id: string }) {
      frames.push({ type: 'stream.open', ...open });
      if (!listening.has(open.id)) throw refused(DOWN);
      const stream: MinimalStream = { id: `s${streams.length}`, send: () => {}, close: () => {}, onmessage: null, onclose: null };
      streams.push(stream);
      return stream;
    },
    onFrame(listener: (frame: BridgeFrame) => void) {
      frameListeners.add(listener);
      return () => void frameListeners.delete(listener);
    },
    onState(listener: (state: string) => void) {
      stateListeners.add(listener);
      return () => void stateListeners.delete(listener);
    },
  } as unknown as MinimalTransport;
  const count = (type: string): number => frames.filter((frame) => frame.type === type).length;
  const setState = (state: string): void => {
    world.state = state;
    stateListeners.forEach((listener) => listener(state));
  };
  return { transport, listening, running, frames, streams, world, emit, exit, count, setState };
}

describe('a server that runs only while its endpoint is used', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('is used as it is when it already answers, and is never ended by the page', async () => {
    const bridge = fakeBridge();
    bridge.listening.add('glados-tts');
    const servers = createEndpointServers(bridge.transport);
    await vi.advanceTimersByTimeAsync(0);
    const stream = await servers.transport.openStream({ id: 'glados-tts' });
    stream.close();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(bridge.count('exec.spawn')).toBe(0);
    expect(bridge.count('exec.close')).toBe(0);
  });

  it('is started when nothing answers, and what was asked for waits for it instead of being lost', async () => {
    const bridge = fakeBridge();
    // It takes a while to load before it listens.
    bridge.world.onSpawn = (id) => void setTimeout(() => bridge.listening.add(id), 900);
    const started = vi.fn();
    const servers = createEndpointServers(bridge.transport, { onStarted: started });
    const opening = servers.transport.openStream({ id: 'glados-tts' });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await opening).id).toBe('s0');
    expect(bridge.frames.filter((f) => f.type === 'exec.spawn')).toEqual([{ type: 'exec.spawn', id: 'glados-tts' }]);
    expect(started).toHaveBeenCalledWith('glados-tts', expect.any(Number));
  });

  it('is started once for several things asked at the same time', async () => {
    const bridge = fakeBridge();
    bridge.world.onSpawn = (id) => void setTimeout(() => bridge.listening.add(id), 500);
    const servers = createEndpointServers(bridge.transport);
    const both = Promise.all([servers.transport.openStream({ id: 'glados-tts' }), servers.transport.openStream({ id: 'glados-tts' })]);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await both).length).toBe(2);
    expect(bridge.count('exec.spawn')).toBe(1);
  });

  it('says why when its program cannot be started', async () => {
    const bridge = fakeBridge();
    bridge.world.spawnError = 'the program "glados-wyoming.exe" was not found';
    const servers = createEndpointServers(bridge.transport);
    await expect(servers.transport.openStream({ id: 'glados-tts' })).rejects.toThrow(
      'the program of "glados-tts" could not be started: the program "glados-wyoming.exe" was not found',
    );
  });

  it('says what its program wrote when that ends as it starts', async () => {
    const bridge = fakeBridge();
    bridge.world.onSpawn = (id) =>
      void setTimeout(() => {
        bridge.emit({ type: 'exec.stderr', handle_id: 'h1', text: 'OSError: address already in use\n' });
        bridge.exit(id);
      }, 100);
    const servers = createEndpointServers(bridge.transport);
    const opening = servers.transport.openStream({ id: 'glados-tts' });
    const failed = expect(opening).rejects.toThrow('the program of "glados-tts" ended as it started: OSError: address already in use');
    await vi.advanceTimersByTimeAsync(1000);
    await failed;
  });

  it('gives up on a program that never answers', async () => {
    const bridge = fakeBridge();
    bridge.world.onSpawn = () => {};
    const servers = createEndpointServers(bridge.transport, { readyMs: 5000 });
    const failed = expect(servers.transport.openStream({ id: 'glados-tts' })).rejects.toThrow('the program of "glados-tts" did not answer within 5 s');
    await vi.advanceTimersByTimeAsync(6000);
    await failed;
  });

  it('is ended when unused for a while, but not while a stream to it is open', async () => {
    const bridge = fakeBridge();
    const servers = createEndpointServers(bridge.transport, { idleMs: 300_000 });
    const stream = await servers.transport.openStream({ id: 'glados-tts' });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(bridge.count('exec.close')).toBe(0);
    stream.close();
    await vi.advanceTimersByTimeAsync(299_000);
    // Used again in time: the wait starts over.
    (await servers.transport.openStream({ id: 'glados-tts' })).close();
    await vi.advanceTimersByTimeAsync(299_000);
    expect(bridge.count('exec.close')).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(bridge.frames.at(-1)).toEqual({ type: 'exec.close', handle_id: 'h1' });
    expect(bridge.running.size).toBe(0);
  });

  it('counts a stream the server closed as done with', async () => {
    const bridge = fakeBridge();
    const servers = createEndpointServers(bridge.transport, { idleMs: 1000 });
    const stream = await servers.transport.openStream({ id: 'glados-tts' });
    const closed = vi.fn();
    stream.onclose = closed;
    bridge.streams[0]!.onclose?.(1000);
    expect(closed).toHaveBeenCalledWith(1000);
    await vi.advanceTimersByTimeAsync(1500);
    expect(bridge.count('exec.close')).toBe(1);
  });

  it('is started again on the next use after it was ended or died', async () => {
    const bridge = fakeBridge();
    const servers = createEndpointServers(bridge.transport, { idleMs: 1000 });
    (await servers.transport.openStream({ id: 'glados-tts' })).close();
    await vi.advanceTimersByTimeAsync(1500);
    expect(bridge.running.size).toBe(0);
    const before = bridge.count('stream.open');
    (await servers.transport.openStream({ id: 'glados-tts' })).close();
    expect(bridge.count('exec.spawn')).toBe(2);
    // Known to be stopped, so it was started without asking the dead port first.
    expect(bridge.count('stream.open')).toBe(before + 1);
    bridge.exit('glados-tts');
    (await servers.transport.openStream({ id: 'glados-tts' })).close();
    expect(bridge.count('exec.spawn')).toBe(3);
  });

  it('is taken up again by a reloaded page, and rests from there', async () => {
    const bridge = fakeBridge();
    bridge.running.set('h9', 'glados-tts');
    bridge.listening.add('glados-tts');
    createEndpointServers(bridge.transport, { idleMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.frames.find((f) => f.type === 'exec.attach')).toEqual({ type: 'exec.attach', handle_id: 'h9' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(bridge.frames.at(-1)).toEqual({ type: 'exec.close', handle_id: 'h9' });
    expect(bridge.count('exec.spawn')).toBe(0);
  });

  it('forgets its handles when the bridge goes, and ends nothing after being disposed', async () => {
    const bridge = fakeBridge();
    const servers = createEndpointServers(bridge.transport, { idleMs: 1000 });
    (await servers.transport.openStream({ id: 'glados-tts' })).close();
    bridge.setState('reconnecting');
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.count('exec.close')).toBe(0);
    bridge.setState('connected');
    await vi.advanceTimersByTimeAsync(0);
    servers.dispose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.count('exec.close')).toBe(0);
  });

  it('starts the server of an http endpoint too, and leaves an endpoint without a program alone', async () => {
    const bridge = fakeBridge();
    const servers = createEndpointServers(bridge.transport);
    const answer = await servers.transport.request<'http.request'>({ type: 'http.request', id: 'kokoro', method: 'POST' });
    expect(answer.ok).toBe(true);
    expect(bridge.frames.filter((f) => f.type === 'exec.spawn')).toEqual([{ type: 'exec.spawn', id: 'kokoro' }]);
    await expect(servers.transport.openStream({ id: 'piper-tts' })).rejects.toThrow(DOWN);
    expect(bridge.count('exec.spawn')).toBe(1);
    expect(servers.transport.state).toBe('connected');
  });
});
