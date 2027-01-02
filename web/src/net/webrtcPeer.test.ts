import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBodyStates } from '../world/stateCodec.ts';
import { WORLD_MAX_MESSAGE_BYTES } from '../world/types.ts';
import type { SignalingTransport } from './signaling.ts';
import { WebRTCPeer, sortH264Codecs, type PeerHandoff, type WebRTCPeerCallbacks } from './webrtcPeer.ts';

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
    onAssetsOpen: vi.fn(),
    onAssetsClose: vi.fn(),
    onAssetChunk: vi.fn(),
    onAssetsDrained: vi.fn(),
  } satisfies WebRTCPeerCallbacks;
  const signaling = { send: async () => {} } as unknown as SignalingTransport;
  const peer = new WebRTCPeer({ role, peerId: role === 'host' ? 0 : 1, displayName: 'P', signaling, callbacks, ...(adopt !== undefined ? { adopt } : {}) });
  return { peer, callbacks };
}

async function makeHost() {
  const made = makePeer('host');
  await made.peer.onSignalingConnected();
  const pc = FakePeerConnection.last;
  const channel = (label: string): FakeChannel => pc.channels.find((c) => c.label === label)!;
  return { ...made, pc, world: channel('world'), state: channel('world-state') };
}

interface FakeTransceiver {
  mid: string | null;
  direction: string;
  sender: { getParameters: () => object; setParameters: () => Promise<void>; replaceTrack?: () => Promise<void> };
  receiver: { track: { kind: string } };
}

/** Tracks which transceivers an offer of ours has carried, and the signaling state. */
class MediaPeerConnection extends FakePeerConnection {
  static lastMedia: MediaPeerConnection;
  transceivers: FakeTransceiver[] = [];
  localDescription: { type: string; sdp: string } | null = null;
  addedIce: RTCIceCandidateInit[] = [];
  iceError: Error | null = null;
  offerTransceiverCounts: number[] = [];
  remoteDescHook: ((desc: { type: string }) => Promise<void> | void) | null = null;
  createAnswerHook: (() => Promise<void> | void) | null = null;
  constructor() {
    super();
    MediaPeerConnection.lastMedia = this;
  }
  override addTransceiver(_track?: unknown, init?: { direction?: string }) {
    const tr: FakeTransceiver = {
      mid: null,
      direction: init?.direction ?? 'sendrecv',
      sender: { getParameters: () => ({}), setParameters: async () => {}, replaceTrack: async () => {} },
      receiver: { track: { kind: typeof _track === 'string' ? _track : 'video' } },
    };
    this.transceivers.push(tr);
    return tr;
  }
  override getTransceivers() {
    return this.transceivers as never[];
  }
  override async createOffer() {
    this.offerTransceiverCounts.push(this.transceivers.length);
    return { type: 'offer', sdp: 'x' };
  }
  async createAnswer() {
    await this.createAnswerHook?.();
    return { type: 'answer', sdp: 'a' };
  }
  override async setLocalDescription(desc?: { type: string; sdp: string }) {
    if (!desc) return;
    if (desc.type === 'rollback') {
      this.signalingState = 'stable';
      return;
    }
    this.localDescription = desc;
    if (desc.type === 'offer') {
      this.transceivers.forEach((t, i) => (t.mid ??= String(i)));
      this.signalingState = 'have-local-offer';
    } else this.signalingState = 'stable';
  }
  async setRemoteDescription(desc: { type: string }) {
    await this.remoteDescHook?.(desc);
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
  }
  async addIceCandidate(init: RTCIceCandidateInit) {
    this.addedIce.push(init);
    if (this.iceError) throw this.iceError;
  }
}

const STATE = { peer_id: 1, seq: 4, bodies: [] };

beforeEach(() => vi.stubGlobal('RTCPeerConnection', FakePeerConnection));
afterEach(() => vi.unstubAllGlobals());

describe('a screen shared before the friend (re)connects', () => {
  beforeEach(() => {
    vi.stubGlobal('RTCPeerConnection', MediaPeerConnection);
    vi.stubGlobal('MediaStream', class {});
    vi.stubGlobal('RTCRtpReceiver', {});
  });

  function makeSharingGuest() {
    const sent: { type: string; sdp_type?: string }[] = [];
    const signaling = { send: async (m: { type: string }) => void sent.push(m) } as unknown as SignalingTransport;
    const peer = new WebRTCPeer({ role: 'guest', peerId: 1, displayName: 'G', signaling, callbacks: {} });
    return { peer, sent };
  }

  it('is offered by the guest once the host’s offer is answered', async () => {
    const { peer, sent } = makeSharingGuest();
    const track = { kind: 'video', getSettings: () => ({}) } as unknown as MediaStreamTrack;
    await peer.setScreens([{ id: 'c1', track, forwarded: false, label: 'x', width: 0, height: 0, placement: { pos: [0, 1, 0], yaw: 0, pitch: 0, size: 2 } }]);
    await peer.handleSignalingMessage({ type: 'sdp', sdp_type: 'offer', sdp: 'o' });
    expect(sent.map((m) => m.sdp_type)).toEqual(['answer', 'offer']);
    // Carried now: the host's answer starts nothing more.
    await peer.handleSignalingMessage({ type: 'sdp', sdp_type: 'answer', sdp: 'a' });
    expect(sent).toHaveLength(2);
  });

  it('adds no offer when nothing is shared', async () => {
    const { peer, sent } = makeSharingGuest();
    await peer.handleSignalingMessage({ type: 'sdp', sdp_type: 'offer', sdp: 'o' });
    expect(sent.map((m) => m.sdp_type)).toEqual(['answer']);
  });
});

describe('signaling serialization and glare handling', () => {
  beforeEach(() => {
    vi.stubGlobal('RTCPeerConnection', MediaPeerConnection);
    vi.stubGlobal('MediaStream', class {});
    vi.stubGlobal('RTCRtpReceiver', {});
  });

  function makeMediaPeer(role: 'host' | 'guest') {
    const sent: { type: string; sdp_type?: string }[] = [];
    const signaling = { send: async (m: { type: string }) => void sent.push(m) } as unknown as SignalingTransport;
    const peer = new WebRTCPeer({ role, peerId: role === 'host' ? 0 : 1, displayName: role, signaling, callbacks: {} });
    return { peer, sent };
  }

  function fakeScreen(id: string) {
    const track = { kind: 'video', getSettings: () => ({}) } as unknown as MediaStreamTrack;
    return { id, track, forwarded: false, label: id, width: 0, height: 0, placement: { pos: [0, 1, 0] as [number, number, number], yaw: 0, pitch: 0, size: 2 } };
  }

  it('keeps applying ICE during an impolite offer collision, silences errors only while ignoring, and clears on answer', async () => {
    const { peer, sent } = makeMediaPeer('host');
    await peer.onSignalingConnected();
    const pc = MediaPeerConnection.lastMedia;
    await peer.handleSignalingMessage({ type: 'sdp', sdp_type: 'answer', sdp: 'a1' });

    await peer.setScreens([fakeScreen('c1')]);
    expect(pc.signalingState).toBe('have-local-offer');
    const offersBefore = sent.filter((m) => m.sdp_type === 'offer').length;

    await peer.handleSignalingMessage({ type: 'sdp', sdp_type: 'offer', sdp: 'colliding' });
    expect(sent.filter((m) => m.sdp_type === 'answer')).toHaveLength(0);
    expect(sent.filter((m) => m.sdp_type === 'offer')).toHaveLength(offersBefore);

    await peer.handleSignalingMessage({ type: 'ice', candidate: 'c1', sdpMid: '0', sdpMLineIndex: 0 });
    expect(pc.addedIce).toEqual([{ candidate: 'c1', sdpMid: '0', sdpMLineIndex: 0 }]);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    pc.iceError = new Error('unknown mid');
    await peer.handleSignalingMessage({ type: 'ice', candidate: 'c2', sdpMid: '9', sdpMLineIndex: 9 });
    expect(pc.addedIce).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();

    await peer.handleSignalingMessage({ type: 'sdp', sdp_type: 'answer', sdp: 'a2' });
    await peer.handleSignalingMessage({ type: 'ice', candidate: 'c3', sdpMid: '9', sdpMLineIndex: 9 });
    expect(pc.addedIce).toHaveLength(3);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('serializes back-to-back answer and offer messages so the follow-up offer is answered', async () => {
    const { peer, sent } = makeMediaPeer('host');
    await peer.onSignalingConnected();
    const pc = MediaPeerConnection.lastMedia;

    let releaseAnswer!: () => void;
    const answerGate = new Promise<void>((resolve) => {
      releaseAnswer = resolve;
    });
    pc.remoteDescHook = async (desc) => {
      if (desc.type === 'answer') await answerGate;
    };

    const pAnswer = peer.handleSignalingMessage({ type: 'sdp', sdp_type: 'answer', sdp: 'a1' });
    const pOffer = peer.handleSignalingMessage({ type: 'sdp', sdp_type: 'offer', sdp: 'o2' });
    await Promise.resolve();
    releaseAnswer();
    await Promise.all([pAnswer, pOffer]);

    expect(sent.filter((m) => m.type === 'sdp').map((m) => m.sdp_type)).toEqual(['offer', 'answer']);
    expect(pc.signalingState).toBe('stable');
  });

  it('includes pre-existing host screens in the single initial offer', async () => {
    const { peer, sent } = makeMediaPeer('host');
    await peer.setScreens([fakeScreen('c1')]);
    await peer.onSignalingConnected();
    const pc = MediaPeerConnection.lastMedia;

    expect(sent.filter((m) => m.type === 'sdp').map((m) => m.sdp_type)).toEqual(['offer']);
    expect(pc.offerTransceiverCounts).toEqual([2]);
  });

  it('defers renegotiation requested during have-remote-offer until signaling returns to stable', async () => {
    const { peer, sent } = makeMediaPeer('guest');
    let enteredAnswer!: () => void;
    const inAnswer = new Promise<void>((resolve) => {
      enteredAnswer = resolve;
    });
    let releaseAnswer!: () => void;
    const answerGate = new Promise<void>((resolve) => {
      releaseAnswer = resolve;
    });

    const handleOffer = peer.handleSignalingMessage({ type: 'sdp', sdp_type: 'offer', sdp: 'o1' });
    await Promise.resolve();
    const pc = MediaPeerConnection.lastMedia;
    pc.createAnswerHook = async () => {
      enteredAnswer();
      await answerGate;
    };
    await inAnswer;
    expect(pc.signalingState).toBe('have-remote-offer');

    await peer.setScreens([fakeScreen('c1')]);
    expect(sent.filter((m) => m.type === 'sdp')).toEqual([]);

    releaseAnswer();
    await handleOffer;
    expect(sent.filter((m) => m.type === 'sdp').map((m) => m.sdp_type)).toEqual(['answer', 'offer']);
  });

  it('offers after its answer when the friend’s offer is taken while its own is being made', async () => {
    const { peer, sent } = makeMediaPeer('host');
    await peer.onSignalingConnected();
    await peer.handleSignalingMessage({ type: 'sdp', sdp_type: 'answer', sdp: 'a1' });
    const pc = MediaPeerConnection.lastMedia;
    sent.length = 0;
    const make = pc.createOffer.bind(pc);
    pc.createOffer = async () => {
      pc.createOffer = make;
      pc.signalingState = 'have-remote-offer';
      throw new DOMException('not now', 'InvalidStateError');
    };
    await expect(peer.setScreens([fakeScreen('c1')])).resolves.toBeUndefined();
    expect(sent.filter((m) => m.type === 'sdp')).toEqual([]);
    pc.signalingState = 'stable';
    await peer.handleSignalingMessage({ type: 'sdp', sdp_type: 'offer', sdp: 'o2' });
    expect(sent.filter((m) => m.type === 'sdp').map((m) => m.sdp_type)).toEqual(['answer', 'offer']);
  });
});

describe('world channels', () => {
  it('are opened by the host next to the others', async () => {
    const { pc } = await makeHost();
    expect(pc.channels.map((c) => [c.label, c.init])).toEqual([
      ['avatar', { ordered: false, maxRetransmits: 0 }],
      ['control', { ordered: true }],
      ['world', { ordered: true }],
      ['world-state', { ordered: false, maxRetransmits: 0 }],
      ['world-assets', { ordered: true }],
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

  it('carry assets on one of their own, through a live update too', async () => {
    const old = await makeHost();
    const assets = old.pc.channels.find((c) => c.label === 'world-assets')! as FakeChannel & { onbufferedamountlow: () => void };
    const bytes = new Uint8Array([1, 2, 3]);
    expect(assets.binaryType).toBe('arraybuffer');
    expect(old.peer.canSendAssets).toBe(false);
    expect(old.peer.sendAssetChunk(bytes)).toBe(false);
    assets.open();
    expect(old.callbacks.onAssetsOpen).toHaveBeenCalledTimes(1);
    expect(old.peer.sendAssetChunk(bytes)).toBe(true);
    expect(old.peer.canSendAssets).toBe(false); // the messages about assets go over `world`
    old.world.open();
    expect(old.peer.canSendAssets).toBe(true);
    assets.bufferedAmount = 77;
    expect(old.peer.assetsBufferedAmount).toBe(77);
    assets.onbufferedamountlow();
    expect(old.callbacks.onAssetsDrained).toHaveBeenCalledTimes(1);

    const next = makePeer('host', old.peer.detach());
    next.peer.announceAdopted();
    assets.onmessage!({ data: bytes.slice().buffer });
    expect(next.callbacks.onAssetChunk).toHaveBeenCalledWith(bytes);
    expect(old.callbacks.onAssetChunk).not.toHaveBeenCalled();
    expect(next.peer.canSendAssets).toBe(true);
    next.peer.close();
    expect(next.callbacks.onAssetsClose).toHaveBeenCalledTimes(1);
  });

  it('are simply missing after a handoff from a build without them', async () => {
    const old = await makeHost();
    const { worldDc: _w, worldStateDc: _s, worldAssetsDc: _a, ...handoff } = old.peer.detach();
    const next = makePeer('host', handoff);
    next.peer.announceAdopted();
    next.peer.sendWorld({ type: 'world_remove', rev: 1, id: 'a' });
    next.peer.sendWorldState(encodeBodyStates(STATE));
    expect(next.peer.canSendAssets).toBe(false);
    expect(next.peer.sendAssetChunk(new Uint8Array(1))).toBe(false);
    next.peer.close();
    expect(next.callbacks.onAssetsClose).not.toHaveBeenCalled();
    expect(next.callbacks.onWorldOpen).not.toHaveBeenCalled();
    expect(next.callbacks.onWorldClose).not.toHaveBeenCalled();
  });
});

describe('linked', () => {
  beforeEach(() => vi.stubGlobal('RTCPeerConnection', FakePeerConnection));
  afterEach(() => vi.unstubAllGlobals());

  it('holds only while the connection is up and the avatar channel open', async () => {
    const { peer, pc } = await makeHost();
    const avatar = pc.channels.find((c) => c.label === 'avatar')!;
    expect(peer.linked).toBe(false);
    pc.connectionState = 'connected';
    avatar.open();
    expect(peer.linked).toBe(true);
    pc.connectionState = 'disconnected';
    expect(peer.linked).toBe(false);
    pc.connectionState = 'connected';
    expect(peer.linked).toBe(true);
    // The friend closed their page: the channels shut before the connection notices.
    avatar.close();
    expect(peer.linked).toBe(false);
  });
});

describe('sortH264Codecs', () => {
  it('prefers H.264 High > Main > Baseline ahead of other codecs', () => {
    const codecs = [
      { mimeType: 'video/VP8' },
      { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f' },
      { mimeType: 'video/AV1' },
      { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=4d002a' },
      { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=640032' },
    ];
    expect(sortH264Codecs(codecs)).toEqual([
      codecs[4],
      codecs[3],
      codecs[1],
      codecs[0],
      codecs[2],
    ]);
  });
});
