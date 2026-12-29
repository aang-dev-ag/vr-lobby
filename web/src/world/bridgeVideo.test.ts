import { describe, expect, it, vi } from 'vitest';
import { createBridgeVideo, type BridgeVideoState } from './bridgeVideo.ts';
import type { PageMessage } from './bridgeV2.ts';

class FakePeer {
  closed = false;
  connectionState = 'new';
  localDescription: { sdp: string } | null = null;
  remote: unknown = null;
  ontrack: ((ev: unknown) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  async setRemoteDescription(d: unknown): Promise<void> {
    this.remote = d;
  }
  async createAnswer(): Promise<{ type: 'answer'; sdp: string }> {
    return { type: 'answer', sdp: 'answer-sdp' };
  }
  async setLocalDescription(d: { sdp: string }): Promise<void> {
    this.localDescription = d;
  }
  close(): void {
    this.closed = true;
  }
}

const SOURCES = { type: 'video.sources', sources: [{ id: 'mac', label: 'MacBook', width: 1920, height: 1080, fps: 60, state: 'idle', pointer: false }] };

function setup() {
  const sent: PageMessage[] = [];
  const peers: FakePeer[] = [];
  const states: BridgeVideoState[] = [];
  const video = createBridgeVideo({
    send: (m) => (sent.push(m), true),
    onChange: (s) => states.push(s),
    createPeer: () => {
      const peer = new FakePeer();
      peers.push(peer);
      return peer as unknown as RTCPeerConnection;
    },
  });
  vi.stubGlobal(
    'MediaStream',
    class {
      constructor(readonly tracks: unknown[]) {}
    },
  );
  video.frame(SOURCES);
  return { video, sent, peers, states };
}

const soon = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

describe('a forwarded screen', () => {
  it('is asked for, answered, shown and stopped', async () => {
    const { video, sent, peers } = setup();
    expect(video.start('nope')).toBe(false);
    expect(video.start('mac')).toBe(true);
    video.frame({ type: 'video.offer', source_id: 'mac', sdp: 'offer-sdp' });
    await soon();
    expect(peers[0].remote).toEqual({ type: 'offer', sdp: 'offer-sdp' });
    expect(sent).toEqual([
      { type: 'video.start', source_id: 'mac' },
      { type: 'video.answer', source_id: 'mac', sdp: 'answer-sdp' },
    ]);
    const track = { contentHint: '' };
    const receiver = {};
    peers[0].ontrack?.({ track, receiver });
    expect(receiver).toEqual({ playoutDelayHint: 0 });
    expect(video.state.pictures[0]).toMatchObject({ track: { contentHint: 'detail' }, source: { id: 'mac', width: 1920 } });
    video.stop();
    expect(sent.at(-1)).toEqual({ type: 'video.stop', source_id: 'mac' });
    expect(peers[0].closed).toBe(true);
    expect(video.state).toMatchObject({ wanted: [], pictures: [] });
  });

  it('ends with the source’s word, and says why', async () => {
    const { video, peers } = setup();
    video.start('mac');
    // The answer to an earlier stop is not the end of this one.
    video.frame({ type: 'video.state', source_id: 'mac', state: 'idle' });
    expect(video.state.wanted).toEqual(['mac']);
    video.frame({ type: 'video.offer', source_id: 'mac', sdp: 'o' });
    await soon();
    video.frame({ type: 'video.state', source_id: 'mac', state: 'error', detail: 'not paired\u0007' });
    expect(video.state).toMatchObject({ wanted: [], pictures: [], problem: 'not paired' });
    expect(peers[0].closed).toBe(true);
    video.start('mac');
    expect(video.state.problem).toBeUndefined();
  });

  it('turns down an offer nobody asked for, and ignores nonsense', () => {
    const { video, sent, peers } = setup();
    video.frame({ type: 'video.offer', source_id: 'mac', sdp: 'o' });
    expect(sent).toEqual([{ type: 'video.stop', source_id: 'mac' }]);
    video.frame({ type: 'video.offer', source_id: 7 });
    video.frame({ type: 'video.state', source_id: 'mac', state: 'melting' });
    video.frame({ type: 'video.sources', sources: [null, { id: '' }, { id: 'a', width: -1 }] });
    expect(video.state.sources).toEqual([{ id: 'a', label: 'a', width: 0, height: 0, fps: 0, state: 'idle', pointer: false, keyboard: false }]);
    expect(peers).toHaveLength(0);
  });

  it('plays beside another, and each ends by itself', async () => {
    const { video, peers, sent } = setup();
    video.frame({ type: 'video.sources', sources: [{ id: 'mac' }, { id: 'pc' }] });
    video.start('mac');
    video.start('pc');
    video.frame({ type: 'video.offer', source_id: 'mac', sdp: 'm' });
    video.frame({ type: 'video.offer', source_id: 'pc', sdp: 'p' });
    await soon();
    for (const peer of peers) peer.ontrack?.({ track: { contentHint: '' }, receiver: {} });
    expect(video.state.pictures.map((p) => p.source.id)).toEqual(['mac', 'pc']);
    video.stop('mac');
    expect(sent.at(-1)).toEqual({ type: 'video.stop', source_id: 'mac' });
    expect(peers.map((p) => p.closed)).toEqual([true, false]);
    expect(video.state.wanted).toEqual(['pc']);
    expect(video.state.pictures.map((p) => p.source.id)).toEqual(['pc']);
  });

  it('is gone with the bridge', async () => {
    const { video, peers } = setup();
    video.start('mac');
    video.frame({ type: 'video.offer', source_id: 'mac', sdp: 'o' });
    await soon();
    video.reset();
    expect(peers[0].closed).toBe(true);
    expect(video.state).toEqual({ sources: [], wanted: [], pictures: [] });
  });
});
