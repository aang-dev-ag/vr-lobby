import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBodyStates } from '../world/stateCodec.ts';
import { WORLD_MAX_MESSAGE_BYTES } from '../world/types.ts';
import type { SignalingTransport } from './signaling.ts';
import { WebRTCPeer, type PeerHandoff, type WebRTCPeerCallbacks } from './webrtcPeer.ts';

class FakeChannel {
  readyState = 'connecting';
  binaryType = 'blob';
  bufferedAmount = 0;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor(
    readonly label: string,
    readonly init?: RTCDataChannelInit,
  ) {}
  send(data: unknown): void {
    this.sent.push(data);
  }
  open(): void {
    this.readyState = 'open';
    this.onopen?.();
  }
  close(): void {
    this.readyState = 'closed';
  }
}

class FakePeerConnection {
  static last: FakePeerConnection;
  connectionState = 'new';
  signalingState = 'stable';
  channels: FakeChannel[] = [];
  ondatachannel: ((ev: { channel: FakeChannel }) => void) | null = null;
  constructor() {
    FakePeerConnection.last = this;
  }
  addTransceiver() {
    return { sender: {} };
  }
  getTransceivers() {
    return [];
  }
  createDataChannel(label: string, init?: RTCDataChannelInit): FakeChannel {
    const dc = new FakeChannel(label, init);
    this.channels.push(dc);
    return dc;
  }
  async createOffer() {
    return { type: 'offer', sdp: 'x' };
  }
  async setLocalDescription() {}
  close() {}
}

function makePeer(role: 'host' | 'guest', adopt?: PeerHandoff) {
  const callbacks = {
    onWorldOpen: vi.fn(),
    onWorldClose: vi.fn(),
    onWorldMessage: vi.fn(),
    onWorldState: vi.fn(),
  } satisfies WebRTCPeerCallbacks;
  const signaling = { send: async () => {} } as unknown as SignalingTransport;
  const peer = new WebRTCPeer({ role, peerId: role === 'host' ? 0 : 1, displayName: 'P', signaling, callbacks, adopt });
  return { peer, callbacks };
}

async function makeHost() {
  const made = makePeer('host');
  await made.peer.onSignalingConnected();
  const pc = FakePeerConnection.last;
  const channel = (label: string): FakeChannel => pc.channels.find((c) => c.label === label)!;
  return { ...made, pc, world: channel('world'), state: channel('world-state') };
}

const STATE = { peer_id: 1, seq: 4, bodies: [] };

beforeEach(() => vi.stubGlobal('RTCPeerConnection', FakePeerConnection));
afterEach(() => vi.unstubAllGlobals());

describe('world channels', () => {
  it('are opened by the host next to the others', async () => {
    const { pc } = await makeHost();
    expect(pc.channels.map((c) => [c.label, c.init])).toEqual([
      ['avatar', { ordered: false, maxRetransmits: 0 }],
      ['control', { ordered: true }],
      ['world', { ordered: true }],
      ['world-state', { ordered: false, maxRetransmits: 0 }],
    ]);
  });

  it('are bound by the guest by label', async () => {
    const { peer, callbacks } = makePeer('guest');
    await peer.handleSignalingMessage({ type: 'ice_servers', iceServers: [] });
    const world = new FakeChannel('world');
    const state = new FakeChannel('world-state');
    for (const channel of [world, state]) FakePeerConnection.last.ondatachannel!({ channel });
    expect(state.binaryType).toBe('arraybuffer');
    world.open();
    expect(callbacks.onWorldOpen).toHaveBeenCalledTimes(1);
    world.onmessage!({ data: '{"type":"anything"}' });
    expect(callbacks.onWorldMessage).toHaveBeenCalledWith({ type: 'anything' });
    state.onmessage!({ data: encodeBodyStates(STATE).buffer });
    expect(callbacks.onWorldState).toHaveBeenCalledWith(STATE);
  });

  it('drop what is malformed or too large', async () => {
    const { callbacks, world, state } = await makeHost();
    world.onmessage!({ data: '{nope' });
    world.onmessage!({ data: new ArrayBuffer(4) });
    // Under the limit in characters, over it in bytes.
    world.onmessage!({ data: JSON.stringify('é'.repeat(WORLD_MAX_MESSAGE_BYTES / 2)) });
    state.onmessage!({ data: new ArrayBuffer(4) });
    state.onmessage!({ data: 'text' });
    expect(callbacks.onWorldMessage).not.toHaveBeenCalled();
    expect(callbacks.onWorldState).not.toHaveBeenCalled();
  });

  it('send only while open, and drop body states that would pile up', async () => {
    const { peer, world, state } = await makeHost();
    const bytes = encodeBodyStates(STATE);
    peer.sendWorld({ type: 'world_remove', rev: 1, id: 'a' });
    peer.sendWorldState(bytes);
    world.open();
    state.open();
    peer.sendWorld({ type: 'world_remove', rev: 1, id: 'b' });
    peer.sendWorldState(bytes);
    state.bufferedAmount = 1_000_000;
    peer.sendWorldState(bytes);
    expect(world.sent).toEqual(['{"type":"world_remove","rev":1,"id":"b"}']);
    expect(state.sent).toEqual([bytes]);
  });

  it('report closing once, whichever side closes', async () => {
    const { peer, callbacks, world } = await makeHost();
    peer.close();
    expect(callbacks.onWorldClose).not.toHaveBeenCalled();

    const second = await makeHost();
    second.world.open();
    second.world.onclose!();
    second.peer.close();
    expect(second.callbacks.onWorldClose).toHaveBeenCalledTimes(1);

    const third = await makeHost();
    third.world.open();
    third.peer.close();
    third.world.onclose!();
    expect(third.callbacks.onWorldClose).toHaveBeenCalledTimes(1);
    expect(world.sent).toEqual([]);
  });

  it('survive a live update, open or opening in between', async () => {
    const old = await makeHost();
    old.world.open();
    old.state.open();
    const next = makePeer('host', old.peer.detach());
    expect(next.callbacks.onWorldOpen).not.toHaveBeenCalled();
    next.peer.announceAdopted();
    expect(next.callbacks.onWorldOpen).toHaveBeenCalledTimes(1);
    old.world.onmessage!({ data: '1' });
    expect(next.callbacks.onWorldMessage).toHaveBeenCalledWith(1);
    expect(old.callbacks.onWorldMessage).not.toHaveBeenCalled();
    next.peer.sendWorldState(encodeBodyStates(STATE));
    expect(old.state.sent).toHaveLength(1);

    const connecting = await makeHost();
    const later = makePeer('host', connecting.peer.detach());
    later.peer.announceAdopted();
    expect(later.callbacks.onWorldOpen).not.toHaveBeenCalled();
    connecting.world.open();
    expect(later.callbacks.onWorldOpen).toHaveBeenCalledTimes(1);

    const closed = await makeHost();
    closed.world.open();
    const handoff = closed.peer.detach();
    closed.world.close();
    const after = makePeer('host', handoff);
    after.peer.announceAdopted();
    expect(after.callbacks.onWorldClose).toHaveBeenCalledTimes(1);
  });

  it('are simply missing after a handoff from a build without them', async () => {
    const old = await makeHost();
    const { worldDc: _w, worldStateDc: _s, ...handoff } = old.peer.detach();
    const next = makePeer('host', handoff);
    next.peer.announceAdopted();
    next.peer.sendWorld({ type: 'world_remove', rev: 1, id: 'a' });
    next.peer.sendWorldState(encodeBodyStates(STATE));
    next.peer.close();
    expect(next.callbacks.onWorldOpen).not.toHaveBeenCalled();
    expect(next.callbacks.onWorldClose).not.toHaveBeenCalled();
  });
});
