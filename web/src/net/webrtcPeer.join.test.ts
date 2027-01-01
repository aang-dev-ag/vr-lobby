/**
 * Joining, with things already shared. The property: nothing of the optional media (screens, their sound,
 * panels) may keep the base link (data channels, pose, voice) from coming up. On 2026-12-30 it did: the host
 * ignored the guest's colliding offer and then dropped every ICE candidate of the guest's, which one machine
 * hides (the guest's checks reach the host anyway) and two home networks do not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignalingMessage } from '../protocol/signalingMessages.ts';
import type { SharedScreen } from './screenChannel.ts';
import type { SignalingTransport } from './signaling.ts';
import { WebRTCPeer } from './webrtcPeer.ts';

interface Transceiver {
  mid: string | null;
  direction: string;
  currentDirection: string | null;
  sender: { track: unknown; replaceTrack: (t: unknown) => Promise<void>; getParameters: () => object; setParameters: () => Promise<void> };
  receiver: { track: { kind: string; readyState: string } };
}

/** What a fake offer or answer says: the media sections that send something. */
type Sections = Array<{ mid: string; kind: string; sends: boolean }>;

/** A real browser takes a while over a description; messages that arrive meanwhile must cope. */
const slow = (): Promise<void> => new Promise((done) => setTimeout(done, 1));

/** Enough of RTCPeerConnection to negotiate with another of its kind, with the errors that matter. */
class FakePC {
  static all: FakePC[] = [];
  static setParameters: () => Promise<void> = async () => {};

  connectionState = 'new';
  signalingState = 'stable';
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  transceivers: Transceiver[] = [];
  gathered: string[] = [];
  added: string[] = [];
  private mids = 0;
  private gathering = false;
  private readonly name: number;
  onicecandidate: ((ev: { candidate: object }) => void) | null = null;
  ontrack: ((ev: object) => void) | null = null;
  ondatachannel: unknown = null;
  onconnectionstatechange: unknown = null;

  constructor() {
    this.name = FakePC.all.push(this);
  }

  createDataChannel() {
    return { readyState: 'connecting', close: () => {} };
  }

  addTransceiver(track: unknown, init?: { direction?: string }): Transceiver {
    const kind = typeof track === 'string' ? track : (track as { kind: string }).kind;
    const sender: Transceiver['sender'] = {
      track: typeof track === 'string' ? null : track,
      replaceTrack: async (t) => void (sender.track = t),
      getParameters: () => ({}),
      setParameters: () => FakePC.setParameters(),
    };
    const tr = { mid: null, direction: init?.direction ?? 'sendrecv', currentDirection: null, sender, receiver: { track: { kind, readyState: 'live' } } };
    this.transceivers.push(tr);
    return tr;
  }

  getTransceivers(): Transceiver[] {
    return this.transceivers;
  }

  private sections(): string {
    const all: Sections = this.transceivers.flatMap((t) =>
      t.mid === null ? [] : [{ mid: t.mid, kind: t.receiver.track.kind, sends: t.direction === 'sendonly' || t.direction === 'sendrecv' }],
    );
    return JSON.stringify(all);
  }

  async createOffer() {
    return { type: 'offer', sdp: '' };
  }

  async createAnswer() {
    return { type: 'answer', sdp: '' };
  }

  async setLocalDescription(desc: { type: string }) {
    if (desc.type === 'rollback') {
      if (this.signalingState === 'stable') throw new Error('InvalidStateError: rollback in stable');
      this.signalingState = 'stable';
      return;
    }
    if (desc.type === 'offer') {
      if (this.signalingState === 'have-remote-offer') throw new Error('InvalidStateError: offer over an offer');
      for (const t of this.transceivers) t.mid ??= `${this.name}-${this.mids++}`;
      this.signalingState = 'have-local-offer';
    } else {
      if (this.signalingState !== 'have-remote-offer') throw new Error('InvalidStateError: nothing to answer');
      this.signalingState = 'stable';
    }
    this.localDescription = { type: desc.type, sdp: this.sections() };
    // Candidates trail the description that started gathering, as in a browser.
    if (!this.gathering) setTimeout(() => this.gather(), 0);
    this.gathering = true;
  }

  async setRemoteDescription(desc: { type: string; sdp: string }) {
    await slow();
    if (desc.type === 'answer' && this.signalingState !== 'have-local-offer') throw new Error('InvalidStateError: no offer of ours');
    for (const s of JSON.parse(desc.sdp) as Sections) {
      let tr = this.transceivers.find((t) => t.mid === s.mid);
      if (!tr) {
        tr = this.addTransceiver(s.kind, { direction: 'recvonly' });
        tr.mid = s.mid;
      }
      if (s.sends && tr.currentDirection !== 'recvonly') {
        tr.currentDirection = 'recvonly';
        this.ontrack?.({ track: tr.receiver.track, streams: [{}], transceiver: tr });
      }
    }
    this.remoteDescription = desc;
    // Over an offer of our own this takes ours back (the browser's implicit rollback).
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
  }

  async addIceCandidate(init: { candidate: string }) {
    if (!this.remoteDescription) throw new Error('InvalidStateError: no remote description');
    this.added.push(init.candidate);
  }

  private gather(): void {
    for (const n of [1, 2, 3]) {
      const candidate = `candidate:${this.name}-${n}`;
      this.gathered.push(candidate);
      this.onicecandidate?.({ candidate: { candidate, sdpMid: '0', sdpMLineIndex: 0 } as object });
    }
  }

  close(): void {
    this.connectionState = 'closed';
  }
}

function screen(id: string): SharedScreen {
  const track = { kind: 'video', readyState: 'live', getSettings: () => ({}) } as unknown as MediaStreamTrack;
  return { id, track, forwarded: false, label: id, width: 0, height: 0, placement: { pos: [0, 1, 0], yaw: 0, pitch: 0, size: 2 } };
}

const mic = (): MediaStreamTrack => ({ kind: 'audio', readyState: 'live' }) as unknown as MediaStreamTrack;

beforeEach(() => {
  FakePC.all = [];
  FakePC.setParameters = async () => {};
  vi.stubGlobal('RTCPeerConnection', FakePC);
  vi.stubGlobal('MediaStream', class {});
  vi.stubGlobal('RTCRtpReceiver', {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The host and the guest of one lobby, each message arriving as a task of its own. */
function lobby() {
  const log: string[] = [];
  const peers: Partial<Record<'host' | 'guest', WebRTCPeer>> = {};
  const open = (role: 'host' | 'guest', screens: string[] = []): WebRTCPeer => {
    const other = role === 'host' ? 'guest' : 'host';
    const send = async (msg: SignalingMessage): Promise<void> => {
      if (msg.type === 'sdp') log.push(`${role} ${msg.sdp_type}`);
      const wire = structuredClone(msg);
      setTimeout(() => void peers[other]?.handleSignalingMessage(wire), 0);
    };
    const peer = new WebRTCPeer({
      role,
      peerId: role === 'host' ? 0 : 1,
      displayName: role,
      signaling: { send } as unknown as SignalingTransport,
      callbacks: {},
    });
    peers[role] = peer;
    peer.attachLocalVoiceTrack(mic());
    if (screens.length > 0) void peer.setScreens(screens.map(screen));
    // The guest says hello, which tells the host its version: an older one is sent one screen only.
    if (role === 'guest') void peer.onSignalingConnected();
    return peer;
  };
  return { open, log };
}

/** Until nothing is in flight. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 60; i++) await slow();
};

/** The newest connection of each side. */
function ends(host: WebRTCPeer, guest: WebRTCPeer) {
  const of = (peer: WebRTCPeer): FakePC => (peer as unknown as { pc: FakePC }).pc;
  return [of(host), of(guest)] as const;
}

const videosIn = (pc: FakePC): number => pc.transceivers.filter((t) => t.receiver.track.kind === 'video' && t.currentDirection === 'recvonly').length;

/** Negotiated to the end, every candidate of each side added by the other, and each side's screens there. */
function expectTogether(host: WebRTCPeer, guest: WebRTCPeer, shared: { host: number; guest: number }): void {
  const [h, g] = ends(host, guest);
  expect([h.signalingState, g.signalingState]).toEqual(['stable', 'stable']);
  expect(g.gathered).toHaveLength(3);
  expect(h.gathered).toHaveLength(3);
  expect(h.added).toEqual(g.gathered);
  expect(g.added).toEqual(h.gathered);
  expect({ host: videosIn(g), guest: videosIn(h) }).toEqual(shared);
}

describe('joining with things already shared', () => {
  const variants = [
    { name: 'both share', host: ['h'], guest: ['g'] },
    { name: 'both share several', host: ['h1', 'h2'], guest: ['g1', 'g2'] },
    { name: 'only the host shares', host: ['h'], guest: [] },
    { name: 'only the guest shares', host: [], guest: ['g'] },
    { name: 'neither shares', host: [], guest: [] },
  ];
  for (const v of variants) {
    it(`comes up with every candidate when ${v.name}`, async () => {
      const room = lobby();
      const host = room.open('host', v.host);
      const guest = room.open('guest', v.guest);
      await host.onSignalingConnected();
      await settle();
      expectTogether(host, guest, { host: v.host.length, guest: v.guest.length });
    });
  }

  for (const steps of [0, 1, 2, 3, 4, 6]) {
    it(`comes up when the guest starts sharing ${steps} ms into the join`, async () => {
      const room = lobby();
      const host = room.open('host', ['h']);
      const guest = room.open('guest');
      await host.onSignalingConnected();
      for (let i = 0; i < steps; i++) await slow();
      await guest.setScreens([screen('g')]);
      await settle();
      expectTogether(host, guest, { host: 1, guest: 1 });
    });
  }

  it('comes up again after the guest’s page is reloaded, both sharing', async () => {
    const room = lobby();
    const first = room.open('host', ['h']);
    const gone = room.open('guest', ['g']);
    await first.onSignalingConnected();
    await settle();
    gone.close();
    first.close();
    // The host's page replaces its peer for a friend who came back (main.ts resetPeer).
    const host = room.open('host', ['h']);
    const guest = room.open('guest', ['g']);
    await host.onSignalingConnected();
    await settle();
    expectTogether(host, guest, { host: 1, guest: 1 });
  });
});

describe('colliding offers', () => {
  it('keeps the candidates that arrive while the host ignores the guest’s offer, and finishes', async () => {
    const sent: SignalingMessage[] = [];
    const signaling = { send: async (m: SignalingMessage) => void sent.push(m) } as unknown as SignalingTransport;
    const host = new WebRTCPeer({ role: 'host', peerId: 0, displayName: 'H', signaling, callbacks: {} });
    await host.onSignalingConnected();
    const pc = FakePC.all[0]!;
    // Ice for an answered connection needs a remote description: the guest's offer collides before that.
    await host.handleSignalingMessage({ type: 'sdp', sdp_type: 'offer', sdp: '[]' });
    expect(sent.filter((m) => m.type === 'sdp' && m.sdp_type === 'answer')).toEqual([]);
    for (const candidate of ['a', 'b']) await host.handleSignalingMessage({ type: 'ice', candidate, sdpMid: '0', sdpMLineIndex: 0 });
    await host.handleSignalingMessage({ type: 'sdp', sdp_type: 'answer', sdp: '[]' });
    await host.handleSignalingMessage({ type: 'ice', candidate: 'c', sdpMid: '0', sdpMLineIndex: 0 });
    expect(pc.added).toEqual(['a', 'b', 'c']);
    expect(pc.signalingState).toBe('stable');
  });

  it('keeps them too when the collision comes after the host has the answer', async () => {
    const room = lobby();
    const host = room.open('host');
    const guest = room.open('guest');
    await host.onSignalingConnected();
    await settle();
    const [h] = ends(host, guest);
    await host.setScreens([screen('h')]);
    expect(h.signalingState).toBe('have-local-offer');
    await host.handleSignalingMessage({ type: 'sdp', sdp_type: 'offer', sdp: '[]' });
    await host.handleSignalingMessage({ type: 'ice', candidate: 'late', sdpMid: '0', sdpMLineIndex: 0 });
    expect(h.added).toContain('late');
    await settle();
    expect(h.signalingState).toBe('stable');
  });

  for (const steps of [0, 1, 2, 3]) {
    it(`gets both screens through when both start sharing ${steps} ms apart, again and again`, async () => {
      const room = lobby();
      const host = room.open('host');
      const guest = room.open('guest');
      await host.onSignalingConnected();
      await settle();
      for (let round = 1; round <= 3; round++) {
        const ids = (side: string): SharedScreen[] => Array.from({ length: round }, (_, i) => screen(`${side}${i}`));
        const shared = host.setScreens(ids('h'));
        for (let i = 0; i < steps; i++) await slow();
        await guest.setScreens(ids('g'));
        await shared;
        await settle();
        expectTogether(host, guest, { host: round, guest: round });
      }
    });
  }

  it('lets the guest’s own offer give way while it is still being made', async () => {
    const room = lobby();
    const host = room.open('host');
    const guest = room.open('guest');
    await host.onSignalingConnected();
    await settle();
    const [, g] = ends(host, guest);
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    g.createOffer = async () => (await held, { type: 'offer', sdp: '' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sharing = guest.setScreens([screen('g')]);
    await settle();
    // The guest has nothing to take back yet when the host's offer arrives.
    const answered = guest.handleSignalingMessage({ type: 'sdp', sdp_type: 'offer', sdp: '[]' });
    await settle();
    release();
    await expect(answered).resolves.toBeUndefined();
    await sharing;
    await settle();
    expectTogether(host, guest, { host: 0, guest: 1 });
    warn.mockRestore();
  });
});

describe('optional media never holds the base link back', () => {
  const offers = (log: string[]): number => log.filter((l) => l === 'host offer').length;

  const broken = [
    { name: 'the encoder settings are refused', setParameters: () => Promise.reject(new Error('refused')) },
    { name: 'the encoder settings never come back', setParameters: () => new Promise<void>(() => {}) },
  ];
  for (const b of broken) {
    it(`offers and connects when ${b.name}`, async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.useFakeTimers();
      FakePC.setParameters = b.setParameters;
      const room = lobby();
      const host = room.open('host', ['h']);
      const guest = room.open('guest', ['g']);
      const joined = host.onSignalingConnected();
      await vi.advanceTimersByTimeAsync(5000);
      await joined;
      expect(offers(room.log)).toBeGreaterThan(0);
      const [h, g] = ends(host, guest);
      expect(h.added).toEqual(g.gathered);
      expect(g.added).toEqual(h.gathered);
      expect(h.added).toHaveLength(3);
      vi.restoreAllMocks();
    });
  }
});
