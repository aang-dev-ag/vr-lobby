import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeVideoState } from '../world/bridgeVideo.ts';
import type { MinimalStorage, VideoStreamPrefs } from './contracts.ts';
import { createMinimalVideoHost, DEFAULT_STREAM_PREFS } from './videoAdapter.ts';
import type { Manifest, PageFrame } from './wire.ts';

const manifest = (video = [{ id: 'laptop', control: true }, { id: 'tv', control: false }]): Manifest => ({
  executables: [],
  endpoints: [],
  video,
  features: { web_fetch: false, open_url: false, file_read: false },
});

class FakePeer {
  connectionState = 'new';
  localDescription: { type: string; sdp: string } | null = null;
  remote: unknown = null;
  closed = false;
  ontrack: ((ev: unknown) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  async setRemoteDescription(d: unknown): Promise<void> {
    this.remote = d;
  }
  async createAnswer(): Promise<{ type: string; sdp: string }> {
    return { type: 'answer', sdp: 'answer-sdp' };
  }
  async setLocalDescription(d: { type: string; sdp: string }): Promise<void> {
    this.localDescription = d;
  }
  close(): void {
    this.closed = true;
  }
}

beforeEach(() => {
  vi.stubGlobal(
    'MediaStream',
    class {
      constructor(readonly tracks: unknown[]) {}
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(video: Record<string, VideoStreamPrefs> = {}) {
  const sent: PageFrame[] = [];
  const peers: FakePeer[] = [];
  const states: BridgeVideoState[] = [];
  const transport = {
    state: 'connected' as 'connected' | 'off',
    send: (frame: PageFrame) => {
      sent.push(frame);
      return true;
    },
  };
  const storage = { get: async () => ({ version: 1, video, puppet_voices: {}, auto_approve: false, lend: false, remotes: [] }) } as unknown as MinimalStorage;
  const host = createMinimalVideoHost({
    transport,
    storage,
    onChange: (s) => states.push(s),
    createPeer: () => {
      const peer = new FakePeer();
      peers.push(peer);
      return peer as unknown as RTCPeerConnection;
    },
  });
  host.sources(manifest());
  const watch = async (id: string): Promise<FakePeer> => {
    expect(host.start(id)).toBe(true);
    await settle();
    host.frame({ type: 'video.offer', source_id: id, sdp: 'offer-sdp' });
    await settle();
    return peers.at(-1)!;
  };
  return { host, sent, peers, states, transport, watch };
}

describe('the sources', () => {
  it('come from the manifest, with control as pointer and keyboard', () => {
    const t = setup();
    expect(t.host.state.sources).toEqual([
      { id: 'laptop', label: 'laptop', width: 1920, height: 1080, fps: 60, state: 'idle', pointer: true, keyboard: true },
      { id: 'tv', label: 'tv', width: 1920, height: 1080, fps: 60, state: 'idle', pointer: false, keyboard: false },
    ]);
  });

  it('are asked for with the defaults, or with what is stored for that source', async () => {
    const stored = { width: 1280, height: 720, fps: 90, bitrate_kbps: 8000, app: 'Steam' };
    const t = setup({ tv: stored });
    t.host.start('laptop');
    t.host.start('tv');
    await settle();
    expect(t.sent).toEqual([
      { type: 'video.start', source_id: 'laptop', ...DEFAULT_STREAM_PREFS },
      { type: 'video.start', source_id: 'tv', ...stored },
    ]);
    expect(t.host.state.sources[1]).toMatchObject({ width: 1280, height: 720, fps: 90, state: 'starting' });
  });

  it('are not asked for without a bridge, by an unknown id, or after a stop that came first', async () => {
    const t = setup();
    expect(t.host.start('nowhere')).toBe(false);
    t.transport.state = 'off';
    expect(t.host.start('laptop')).toBe(false);
    t.transport.state = 'connected';
    t.host.start('laptop');
    t.host.stop('laptop');
    await settle();
    expect(t.sent).toEqual([{ type: 'video.stop', source_id: 'laptop' }]);
  });
});

describe('the connection', () => {
  it('answers an offer and shows the picture', async () => {
    const t = setup();
    const peer = await t.watch('laptop');
    expect(peer.remote).toEqual({ type: 'offer', sdp: 'offer-sdp' });
    expect(t.sent.at(-1)).toEqual({ type: 'video.answer', source_id: 'laptop', sdp: 'answer-sdp' });
    const track = { contentHint: '' };
    peer.ontrack!({ receiver: {}, track });
    expect(t.host.state.pictures).toHaveLength(1);
    expect(track.contentHint).toBe('detail');
    expect(t.host.keyframe('laptop')).toBe(true);
    expect(t.sent.at(-1)).toEqual({ type: 'video.keyframe', source_id: 'laptop' });
  });

  it('stops an offer nobody asked for', () => {
    const t = setup();
    t.host.frame({ type: 'video.offer', source_id: 'laptop', sdp: 'x' });
    expect(t.sent).toEqual([{ type: 'video.stop', source_id: 'laptop' }]);
    expect(t.peers).toHaveLength(0);
  });

  it('takes the state, and ends on an error or a failed link', async () => {
    const t = setup();
    const first = await t.watch('laptop');
    t.host.frame({ type: 'video.state', source_id: 'laptop', state: 'live', width: 2560, height: 1440, pointer: true, keyboard: false });
    expect(t.host.state.sources[0]).toMatchObject({ state: 'live', width: 2560, height: 1440, pointer: true, keyboard: false });
    t.host.frame({ type: 'video.state', source_id: 'laptop', state: 'error', detail: 'no\nsidecar', pointer: false, keyboard: false });
    expect(first.closed).toBe(true);
    expect(t.host.state).toMatchObject({ wanted: [], problem: 'no sidecar' });

    const second = await t.watch('laptop');
    second.connectionState = 'failed';
    second.onconnectionstatechange!();
    expect(second.closed).toBe(true);
    expect(t.sent.at(-1)).toEqual({ type: 'video.stop', source_id: 'laptop' });
    expect(t.host.state.problem).toContain('failed');
  });

  it('is torn down by stop, by reset and when its source goes', async () => {
    const t = setup();
    const laptop = await t.watch('laptop');
    const tv = await t.watch('tv');
    t.host.stop();
    expect(laptop.closed && tv.closed).toBe(true);
    expect(t.host.state.wanted).toEqual([]);

    const again = await t.watch('laptop');
    t.host.sources(manifest([{ id: 'tv', control: false }]));
    expect(again.closed).toBe(true);
    expect(t.host.state.wanted).toEqual([]);

    const last = await t.watch('tv');
    const before = t.sent.length;
    t.host.reset();
    expect(last.closed).toBe(true);
    expect(t.host.state).toEqual({ sources: [], wanted: [], pictures: [] });
    expect(t.sent).toHaveLength(before);
    expect(t.host.start('tv')).toBe(false);
  });
});

describe('input', () => {
  it('is nested under `input`', async () => {
    const t = setup();
    await t.watch('laptop');
    expect(t.host.pointer('laptop', { action: 'down', u: 1.5, v: 0.25 })).toBe(true);
    expect(t.sent.at(-1)).toEqual({ type: 'video.pointer', source_id: 'laptop', input: { action: 'down', u: 1, v: 0.25, button: 'left' } });
    expect(t.host.pointer('laptop', { action: 'scroll', u: 0, v: 0, dy: 99 })).toBe(true);
    expect(t.sent.at(-1)).toMatchObject({ input: { action: 'scroll', dy: 10 } });
    expect(t.host.keyboard('laptop', { action: 'text', text: 'hello' })).toBe(true);
    expect(t.sent.at(-1)).toEqual({ type: 'video.keyboard', source_id: 'laptop', input: { action: 'text', text: 'hello' } });
    expect(t.host.keyboard('laptop', { action: 'erase', count: 3 })).toBe(true);
    expect(t.sent.at(-1)).toMatchObject({ input: { action: 'erase', count: 3 } });
  });

  it('is refused without control, without watching and when empty', async () => {
    const t = setup();
    expect(t.host.pointer('laptop', { action: 'move', u: 0, v: 0 })).toBe(false);
    await t.watch('tv');
    // Even if the bridge's state frame claimed otherwise.
    t.host.frame({ type: 'video.state', source_id: 'tv', state: 'live', pointer: true, keyboard: true });
    const before = t.sent.length;
    expect(t.host.pointer('tv', { action: 'move', u: 0, v: 0 })).toBe(false);
    expect(t.host.keyboard('tv', { action: 'clear' })).toBe(false);
    await t.watch('laptop');
    const after = t.sent.length;
    expect(t.host.keyboard('laptop', { action: 'text', text: '' })).toBe(false);
    expect(t.host.pointer('laptop', { action: 'move', u: Number.NaN, v: 0 })).toBe(false);
    expect(t.sent).toHaveLength(after);
    expect(before).toBeLessThan(after);
  });
});
