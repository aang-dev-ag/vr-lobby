import { netLimit } from './limits.ts';
import { stereoScreenSound } from './stereoSdp.ts';
import { ScreenChannel, type FriendScreen, type ScreenHandoff, type SharedScreen } from './screenChannel.ts';
import type { ShareBitrateProfile } from '../screen/shareQuality.ts';
import { CONTROL_LOW_WATER_BYTES, isControlMessage, type ControlMessage, type PcSoundClaim } from '../protocol/controlMessages.ts';
import { PROTOCOL_VERSION, type SignalingMessage } from '../protocol/signalingMessages.ts';
import { decodeAvatarPacket, encodeAvatarPacket, type AvatarPacket } from '../protocol/packets.ts';
import { utf8Length } from '../world/messages.ts';
import { decodeBodyStates } from '../world/stateCodec.ts';
import { ASSETS_LOW_WATER_BYTES } from '../world/assets/assetTransfer.ts';
import {
  WORLD_ASSETS_CHANNEL,
  WORLD_CHANNEL,
  WORLD_MAX_MESSAGE_BYTES,
  WORLD_STATE_CHANNEL,
  type BodyStatePacket,
  type WorldMessage,
} from '../world/types.ts';
import type { SignalingRole, SignalingTransport } from './signaling.ts';

export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] },
];

/** Body states not yet on the wire beyond this are dropped: by the time they left they would be old. */

export interface PeerTelemetry {
  connectionState: RTCPeerConnectionState;
  iceState: RTCIceConnectionState;
  rttMs: number | null;
  candidatePair: string;
  avatarTxPps: number;
  avatarRxPps: number;
  avatarTxBytes: number;
  avatarRxBytes: number;
  audioTxPackets: number;
  audioRxPackets: number;
  audioCodec: string;
  audioRxLevel: number | null;
  videoRxFps: number | null;
  videoRxKbps: number | null;
  videoTxKbps: number | null;
  videoCodec: string;
  /** Received shared-screen size, and average time to decode one frame of it. */
  videoWidth: number | null;
  videoHeight: number | null;
  videoDecodeMs: number | null;
}

export interface WebRTCPeerCallbacks {
  onStatus?: (status: string) => void;
  onConnectionState?: (state: RTCPeerConnectionState) => void;
  onRemoteVoiceTrack?: (track: MediaStreamTrack, stream: MediaStream) => void;
  /** Every screen the friend shares now. */
  onRemoteScreens?: (screens: FriendScreen[]) => void;
  onControlMessage?: (msg: ControlMessage) => void;
  onAvatarPacket?: (packet: AvatarPacket, recvTimeMs: number) => void;
  onRemoteHello?: (hello: Extract<SignalingMessage, { type: 'hello' }>) => void;
  /** The other side said it is leaving. */
  onRemoteBye?: () => void;
  /** The `world` channel is open. Never called when the friend runs a build without the world. */
  onWorldOpen?: () => void;
  onWorldClose?: () => void;
  /** Parsed JSON of acceptable size and nothing more: the world store validates it. */
  onWorldMessage?: (msg: unknown) => void;
  onWorldState?: (packet: BodyStatePacket) => void;
  /** The `world-assets` channel is open. Never called when the friend runs a build without it. */
  onAssetsOpen?: () => void;
  onAssetsClose?: () => void;
  /** One message as received; the asset codec checks it. */
  onAssetChunk?: (bytes: Uint8Array) => void;
  /** There is room for more asset chunks. */
  onAssetsDrained?: () => void;
}

/**
 * Live connection state passed from one build's WebRTCPeer to the next during a live update.
 * Only platform objects and plain data: nothing here depends on a particular build's classes.
 */
export interface PeerHandoff {
  pc: RTCPeerConnection | null;
  avatarDc: RTCDataChannel | null;
  controlDc: RTCDataChannel | null;
  /** Absent from a handoff made by a build that predates the world. */
  worldDc?: RTCDataChannel | null;
  worldStateDc?: RTCDataChannel | null;
  worldAssetsDc?: RTCDataChannel | null;
  /** Absent from a handoff made by a build that shared no files. */
  filesDc?: RTCDataChannel | null;
  voiceSender: RTCRtpSender | null;
  /** From a build that shared one screen. */
  screenSender?: RTCRtpSender | null;
  localVoiceTrack: MediaStreamTrack | null;
  /** Absent from a handoff made by a build that shared one screen. */
  screens?: ScreenHandoff;
  remoteDescSet: boolean;
  pendingIce: RTCIceCandidateInit[];
  iceServers: RTCIceServer[];
}

export interface WebRTCPeerOptions {
  role: SignalingRole;
  peerId: number;
  displayName: string;
  signaling: SignalingTransport;
  iceServers?: RTCIceServer[];
  callbacks: WebRTCPeerCallbacks;
  /** Adopt an already-established connection instead of negotiating a new one. */
  adopt?: PeerHandoff;
  /** Outgoing shared-screen bitrate profile. */
  shareBitrate?: ShareBitrateProfile;
}

function h264ProfileRank(sdpFmtpLine = ''): number {
  const match = /profile-level-id=([0-9a-f]{2})/i.exec(sdpFmtpLine);
  const id = match?.[1]?.toLowerCase();
  if (id === '64') return 0; // High profile
  if (id === '4d') return 1; // Main profile
  if (id === '42') return 2; // Baseline / Constrained Baseline
  return 3;
}

/** Places H.264 codecs first, ranked High > Main > Baseline, preserving relative order inside each tier. */
export function sortH264Codecs<T extends { mimeType: string; sdpFmtpLine?: string }>(codecs: readonly T[]): T[] {
  const h264 = codecs
    .filter((c) => c.mimeType.toLowerCase() === 'video/h264')
    .sort((a, b) => h264ProfileRank(a.sdpFmtpLine) - h264ProfileRank(b.sdpFmtpLine));
  if (h264.length === 0) return [...codecs];
  const others = codecs.filter((c) => c.mimeType.toLowerCase() !== 'video/h264');
  return [...h264, ...others];
}

function preferH264OnTransceiver(transceiver: RTCRtpTransceiver): void {
  if (typeof RTCRtpReceiver.getCapabilities !== 'function' || !transceiver.setCodecPreferences) {
    return;
  }
  const caps = RTCRtpReceiver.getCapabilities('video');
  if (!caps?.codecs) return;
  const sorted = sortH264Codecs(caps.codecs);
  if (sorted[0]?.mimeType.toLowerCase() !== 'video/h264') return;
  try {
    transceiver.setCodecPreferences(sorted);
  } catch {
    // ignore unsupported codec preference mutation
  }
}

/** An audio report of the section `mid`; a browser that names none is taken to mean it. */
function isAudioOf(report: Record<string, unknown>, mid: string | null | undefined): boolean {
  return report.kind === 'audio' && (report.mid === undefined || report.mid === mid);
}

/**
 * Direct 2-peer RTCPeerConnection manager:
 * - Host (peer_id=0) is WebRTC offerer and opens the DataChannels ('avatar', 'control', 'world', 'world-state',
 *   'world-assets').
 * - Guest (peer_id=1) is answerer.
 * - Voice track: 48 kHz mono Opus.
 * - Screen share: dynamic video-only track, H.264 preferred, 'detail', 'maintain-resolution', sized to what the
 *   viewer asked for (`screen_limits`; at most 1080p @ 30 fps, 6 Mbps, or 12 for a picture the bridge forwards).
 */
export class WebRTCPeer {
  readonly role: SignalingRole;
  readonly peerId: number;
  readonly displayName: string;

  private readonly signaling: SignalingTransport;
  private readonly callbacks: WebRTCPeerCallbacks;
  private iceServers: RTCIceServer[];
  private pc: RTCPeerConnection | null = null;
  private avatarDc: RTCDataChannel | null = null;
  private controlDc: RTCDataChannel | null = null;
  private controlWaiting: Array<() => void> = [];
  private worldDc: RTCDataChannel | null = null;
  private worldStateDc: RTCDataChannel | null = null;
  /** `onWorldOpen` was reported and `onWorldClose` has not followed yet. */
  private worldOpen = false;
  private worldAssetsDc: RTCDataChannel | null = null;
  /** The same for `onAssetsOpen` and `onAssetsClose`. */
  private assetsOpen = false;
  /** For shared files (fileShare/), which bind it themselves; made once the friend's page says it takes them. */
  filesDc: RTCDataChannel | null = null;
  private friendTakesFiles = false;
  private voiceSender: RTCRtpSender | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private remoteDescSet = false;
  private localVoiceTrack: MediaStreamTrack | null = null;
  private readonly screens: ScreenChannel;
  /** An offer is owed: it was asked for while another was under way. */
  private offerPending = false;
  private makingOffer = false;
  private ignoreOffer = false;
  private signalQueue: Promise<void> = Promise.resolve();
  private hostOffered = false;
  private inactive = false;

  // Counters for HUD telemetry
  private txPackets = 0;
  private rxPackets = 0;
  private txBytes = 0;
  private rxBytes = 0;
  private lastRateSampleMs = performance.now();
  private lastTxCount = 0;
  private lastRxCount = 0;
  private lastVideoRxBytes = 0;
  private lastVideoTxBytes = 0;
  private lastFramesDecoded = 0;
  private lastDecodeSec = 0;
  private lastVideoSampleMs = performance.now();
  private txPps = 0;
  private rxPps = 0;

  constructor(options: WebRTCPeerOptions) {
    this.role = options.role;
    this.peerId = options.peerId;
    this.displayName = options.displayName;
    this.signaling = options.signaling;
    this.iceServers = options.iceServers?.length ? options.iceServers : DEFAULT_ICE_SERVERS;
    this.callbacks = options.callbacks;
    this.screens = new ScreenChannel({
      peerId: options.peerId,
      pc: () => this.pc,
      send: (msg) => this.sendControl(msg),
      // Before the host's first offer or the guest's first answer, media waits for that exchange.
      renegotiate: () =>
        (this.role === 'guest' && !this.remoteDescSet) || (this.role === 'host' && !this.hostOffered)
          ? Promise.resolve()
          : this.renegotiate(),
      prepare: preferH264OnTransceiver,
      onFriendScreens: (screens) => this.callbacks.onRemoteScreens?.(screens),
      voice: () => this.voiceTransceiver(),
    });
    if (options.shareBitrate) this.screens.setBitrateProfile(options.shareBitrate);
    if (options.adopt) this.adopt(options.adopt);
  }

  /**
   * Releases the live connection without closing it so the next build can adopt it.
   * This instance is inert afterwards.
   */
  /** The connection's two session descriptions, which name both ends' DTLS certificates; empty until both are set. */
  descriptions(): string[] {
    const local = this.pc?.localDescription?.sdp;
    const remote = this.pc?.remoteDescription?.sdp;
    return local && remote ? [local, remote] : [];
  }

  detach(): PeerHandoff {
    const handoff: PeerHandoff = {
      pc: this.pc,
      avatarDc: this.avatarDc,
      controlDc: this.controlDc,
      worldDc: this.worldDc,
      worldStateDc: this.worldStateDc,
      worldAssetsDc: this.worldAssetsDc,
      filesDc: this.filesDc,
      voiceSender: this.voiceSender,
      localVoiceTrack: this.localVoiceTrack,
      screens: this.screens.detach(),
      remoteDescSet: this.remoteDescSet,
      pendingIce: this.pendingIce,
      iceServers: this.iceServers,
    };
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.onconnectionstatechange = null;
      this.pc.ondatachannel = null;
      this.pc.ontrack = null;
    }
    for (const dc of [this.avatarDc, this.controlDc, this.worldDc, this.worldStateDc, this.worldAssetsDc]) {
      if (dc) {
        dc.onmessage = null;
        dc.onopen = null;
        dc.onclose = null;
        dc.onbufferedamountlow = null;
      }
    }
    this.pc = null;
    this.avatarDc = null;
    this.controlDc = null;
    this.worldDc = null;
    this.worldStateDc = null;
    this.worldOpen = false;
    this.worldAssetsDc = null;
    this.filesDc = null;
    this.assetsOpen = false;
    this.voiceSender = null;
    this.pendingIce = [];
    this.inactive = true;
    return handoff;
  }

  private adopt(h: PeerHandoff): void {
    this.iceServers = h.iceServers?.length ? h.iceServers : this.iceServers;
    this.localVoiceTrack = h.localVoiceTrack;
    this.voiceSender = h.voiceSender;
    if (h.screens) this.screens.adopt(h.screens);
    // The one window such a build captured is our first capture now (screen/localScreens.ts).
    else this.screens.adoptSingle('c1', h.screenSender ?? null);
    this.pendingIce = h.pendingIce ?? [];
    this.remoteDescSet = h.remoteDescSet;
    const pc = h.pc;
    if (!pc || pc.connectionState === 'closed') return;
    this.pc = pc;
    this.hostOffered = true;
    this.bindPeerConnection(pc);
    if (h.avatarDc) this.bindAvatarChannel(h.avatarDc);
    if (h.controlDc) this.bindControlChannel(h.controlDc);
    if (h.worldDc) this.bindWorldChannel(h.worldDc);
    if (h.worldStateDc) this.bindWorldStateChannel(h.worldStateDc);
    if (h.worldAssetsDc) this.bindWorldAssetsChannel(h.worldAssetsDc);
    this.filesDc = h.filesDc ?? null;
  }

  /**
   * Replays the adopted connection's current state (connection state, remote tracks, whether the
   * world channel is open) through the callbacks. Call once the owner is ready to receive them.
   */
  announceAdopted(): void {
    const pc = this.pc;
    if (!pc) return;
    this.callbacks.onConnectionState?.(pc.connectionState);
    for (const tr of pc.getTransceivers()) {
      const track = tr.receiver.track;
      const receiving = tr.currentDirection === 'recvonly' || tr.currentDirection === 'sendrecv';
      if (tr !== this.voiceTransceiver() || track.readyState !== 'live' || !receiving) continue;
      this.callbacks.onRemoteVoiceTrack?.(track, new MediaStream([track]));
    }
    this.screens.announceAdopted();
    // The friend may have heard an older version from the build before this one.
    this.sendPeerInfo();
    // A channel that opened or closed before it was adopted fires no event here.
    if (this.worldDc?.readyState === 'open') this.reportWorldOpen();
    else if (this.worldDc && this.worldDc.readyState !== 'connecting') this.callbacks.onWorldClose?.();
    if (this.worldAssetsDc?.readyState === 'open') this.reportAssetsOpen();
  }

  get connectionState(): RTCPeerConnectionState {
    return this.pc?.connectionState ?? 'new';
  }

  /**
   * The friend is reachable now. A friend who closes their page shuts the channels at once, while the connection
   * itself goes on saying `connected` for some seconds; one who just drops off shows only in the connection.
   */
  get linked(): boolean {
    return this.connectionState === 'connected' && this.avatarDc?.readyState === 'open';
  }

  /** Each data channel's state by its name, `none` for one that is not there: for the page's connection log. */
  channelStates(): Record<string, string> {
    const state = (dc: RTCDataChannel | null): string => dc?.readyState ?? 'none';
    return { avatar: state(this.avatarDc), control: state(this.controlDc), world: state(this.worldDc), 'world-state': state(this.worldStateDc), 'world-assets': state(this.worldAssetsDc), files: state(this.filesDc) };
  }

  setIceServers(servers: RTCIceServer[]): void {
    this.iceServers = servers.length > 0 ? servers : DEFAULT_ICE_SERVERS;
  }

  private async sendSignaling(msg: SignalingMessage): Promise<void> {
    if (this.controlDc?.readyState === 'open' && (msg.type === 'sdp' || msg.type === 'ice')) {
      this.sendControl({ type: 'rtc_signal', signal: msg });
      return;
    }
    await this.signaling.send(msg);
  }

  /** The audio section of the voice: the host offers it first, and a screen's sound comes after it. */
  private voiceTransceiver(): RTCRtpTransceiver | undefined {
    const all = this.pc?.getTransceivers() ?? [];
    return all.find((t) => t.receiver.track.kind === 'audio' && !this.screens.carriesSound(t.sender));
  }

  attachLocalVoiceTrack(track: MediaStreamTrack | null): void {
    this.localVoiceTrack = track;
    if (!this.pc) return;
    const existingAudioTr = this.voiceTransceiver();
    if (existingAudioTr) {
      this.voiceSender = existingAudioTr.sender;
      void existingAudioTr.sender.replaceTrack(track);
      if (track && (existingAudioTr.direction === 'recvonly' || existingAudioTr.direction === 'inactive')) {
        existingAudioTr.direction = 'sendrecv';
        void this.renegotiate();
      }
    } else if (track) {
      const transceiver = this.pc.addTransceiver(track, {
        direction: 'sendrecv',
        streams: [new MediaStream([track])],
      });
      this.voiceSender = transceiver.sender;
      void this.renegotiate();
    }
  }

  /** Every screen we share now, in order; the first is the one a friend on version 1 gets. */
  setScreens(screens: readonly SharedScreen[], pcSound?: PcSoundClaim): Promise<void> {
    return this.screens.set(screens, pcSound);
  }

  /** What the friend's page last said of its PC's sound; null from one that says nothing. */
  get friendPcSound(): PcSoundClaim | null {
    return this.screens.friendPcSound;
  }

  /**
   * The way to the friend and back, for what is heard twice (audio/pcSound.ts): the round trip, and how long
   * sound that arrives waits here before it is played. And how many bytes of screens' sound have gone out and
   * come in, for saying whether the connection carries any; null where the browser does not tell them from the voice.
   */
  async echoPath(): Promise<{ rttMs: number | null; bufferMs: number | null; sentBytes: number | null; gotBytes: number | null } | null> {
    if (!this.pc) return null;
    const path: { rttMs: number | null; bufferMs: number | null; sentBytes: number | null; gotBytes: number | null } = { rttMs: null, bufferMs: null, sentBytes: null, gotBytes: null };
    const voice = this.voiceTransceiver()?.mid;
    try {
      (await this.pc.getStats()).forEach((report: Record<string, unknown>) => {
        if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated && typeof report.currentRoundTripTime === 'number') {
          path.rttMs = report.currentRoundTripTime * 1000;
        }
        const { jitterBufferDelay: delay, jitterBufferEmittedCount: count } = report;
        if (report.type === 'inbound-rtp' && report.kind === 'audio' && typeof delay === 'number' && typeof count === 'number' && count > 0) {
          path.bufferMs = Math.max(path.bufferMs ?? 0, (delay / count) * 1000);
        }
        if (report.kind !== 'audio' || typeof report.mid !== 'string') return;
        const { bytesSent: sent, bytesReceived: got } = report;
        if (report.type === 'outbound-rtp') path.sentBytes = (path.sentBytes ?? 0) + (report.mid !== voice && typeof sent === 'number' ? sent : 0);
        if (report.type === 'inbound-rtp') path.gotBytes = (path.gotBytes ?? 0) + (report.mid !== voice && typeof got === 'number' ? got : 0);
      });
    } catch {
      return null;
    }
    return path;
  }

  /** Re-fits the encoders when a shared window's size changed; cheap to call often. */
  refreshScreenTuning(): void {
    this.screens.refreshTuning();
  }

  /** Updates the outgoing shared-screen bitrate profile live. */
  setShareBitrateProfile(profile: ShareBitrateProfile): void {
    this.screens.setBitrateProfile(profile);
  }

  async onSignalingConnected(): Promise<void> {
    await this.signaling.send({
      type: 'hello',
      version: PROTOCOL_VERSION,
      peer_id: this.peerId,
      display_name: this.displayName,
      platform: 'web',
    });

    if (this.role === 'host') {
      await this.signaling.send({
        type: 'ice_servers',
        iceServers: this.iceServers,
      });
      if (this.inactive) return;
      this.ensurePeerConnection();
      this.setupHostDataChannels();
      // Screens go in the first offer, but must not hold it back: whatever is late follows in another.
      await new Promise((done) => {
        void this.screens.refresh().then(done);
        setTimeout(done, 1000);
      });
      if (this.inactive) return;
      this.hostOffered = true;
      await this.renegotiate();
    }
  }

  handleSignalingMessage(msg: SignalingMessage): Promise<void> {
    const run = this.signalQueue.then(() => this.processSignalingMessage(msg));
    this.signalQueue = run.catch((err) => {
      console.warn('[WebRTCPeer] signaling message failed:', err);
    });
    return run;
  }

  private async processSignalingMessage(msg: SignalingMessage): Promise<void> {
    if (this.inactive) return;
    switch (msg.type) {
      case 'hello':
        this.screens.setFriendVersion(msg.version);
        this.callbacks.onRemoteHello?.(msg);
        break;

      case 'ice_servers':
        if (this.role === 'guest') {
          this.iceServers = msg.iceServers.length > 0 ? msg.iceServers : DEFAULT_ICE_SERVERS;
          if (!this.pc) this.ensurePeerConnection();
        }
        break;

      case 'sdp':
        await this.handleSdp(msg);
        break;

      case 'ice':
        await this.handleIce(msg);
        break;

      case 'bye':
        this.callbacks.onRemoteBye?.();
        this.callbacks.onStatus?.(msg.reason ? `Peer left (${msg.reason})` : 'Peer left');
        this.close();
        break;
    }
  }

  private async handleSdp(msg: Extract<SignalingMessage, { type: 'sdp' }>): Promise<void> {
    const pc = this.ensurePeerConnection();
    if (msg.sdp_type === 'offer') {
      const offerCollision = this.makingOffer || pc.signalingState !== 'stable';
      // The host is the impolite side.
      this.ignoreOffer = this.role === 'host' && offerCollision;
      if (this.ignoreOffer) return;
      // Ours gives way: applying theirs takes it back, also while it is still being made, when an explicit
      // rollback would throw and leave their offer unanswered. It is made again after our answer.
      this.offerPending ||= offerCollision;
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      this.remoteDescSet = true;
      await this.flushPendingIce();
      if (this.localVoiceTrack) {
        const tr = this.voiceTransceiver();
        if (tr) {
          await tr.sender.replaceTrack(this.localVoiceTrack);
          tr.direction = 'sendrecv';
          this.voiceSender = tr.sender;
        }
      }
      const answer = await pc.createAnswer();
      await pc.setLocalDescription({ type: 'answer', sdp: stereoScreenSound(answer.sdp ?? '') });
      if (this.inactive || this.pc !== pc) return;
      await this.sendSignaling({
        type: 'sdp',
        sdp_type: 'answer',
        sdp: pc.localDescription?.sdp ?? answer.sdp ?? '',
      });
      await this.offerUnsentMedia();
      this.screens.announce();
      return;
    }
    if (pc.signalingState !== 'have-local-offer') return;
    this.ignoreOffer = false;
    await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
    this.remoteDescSet = true;
    await this.flushPendingIce();
    await this.offerUnsentMedia();
    this.screens.announce();
  }

  private async handleIce(msg: Extract<SignalingMessage, { type: 'ice' }>): Promise<void> {
    const init: RTCIceCandidateInit = {
      candidate: msg.candidate,
      sdpMid: msg.sdpMid,
      sdpMLineIndex: msg.sdpMLineIndex,
    };
    if (this.pc && this.remoteDescSet) {
      try {
        await this.pc.addIceCandidate(init);
      } catch (err) {
        if (!this.ignoreOffer) {
          console.warn('[WebRTCPeer] addIceCandidate failed:', err);
        }
      }
    } else {
      this.pendingIce.push(init);
    }
  }

  private ensurePeerConnection(): RTCPeerConnection {
    if (this.pc) return this.pc;
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pc = pc;
    this.remoteDescSet = false;

    if (this.role === 'host') {
      if (this.localVoiceTrack) {
        const tr = pc.addTransceiver(this.localVoiceTrack, {
          direction: 'sendrecv',
          streams: [new MediaStream([this.localVoiceTrack])],
        });
        this.voiceSender = tr.sender;
      } else {
        const tr = pc.addTransceiver('audio', { direction: 'recvonly' });
        this.voiceSender = tr.sender;
      }
    }

    // Screens chosen before there was a connection (the host awaits them before its first offer).
    if (this.role === 'guest') queueMicrotask(() => void this.screens.refresh());
    this.bindPeerConnection(pc);
    return pc;
  }

  private bindPeerConnection(pc: RTCPeerConnection): void {
    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      void this.sendSignaling({
        type: 'ice',
        candidate: ev.candidate.candidate,
        sdpMid: ev.candidate.sdpMid,
        sdpMLineIndex: ev.candidate.sdpMLineIndex,
      }).catch(() => {});
    };

    pc.onconnectionstatechange = () => {
      this.callbacks.onConnectionState?.(pc.connectionState);
    };

    pc.ondatachannel = (ev) => {
      if (ev.channel.label === 'avatar') {
        this.bindAvatarChannel(ev.channel);
      } else if (ev.channel.label === 'control') {
        this.bindControlChannel(ev.channel);
      } else if (ev.channel.label === WORLD_CHANNEL) {
        this.bindWorldChannel(ev.channel);
      } else if (ev.channel.label === WORLD_STATE_CHANNEL) {
        this.bindWorldStateChannel(ev.channel);
      } else if (ev.channel.label === WORLD_ASSETS_CHANNEL) {
        this.bindWorldAssetsChannel(ev.channel);
      } else if (ev.channel.label === 'files') {
        this.filesDc = ev.channel;
      }
    };

    pc.ontrack = (ev) => {
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      if (ev.track.kind !== 'audio') this.screens.friendTrack(ev.transceiver.mid, ev.track, stream);
      else if (ev.transceiver === this.voiceTransceiver()) this.callbacks.onRemoteVoiceTrack?.(ev.track, stream);
      else this.screens.friendSound(ev.transceiver.mid, ev.track);
    };
  }

  private setupHostDataChannels(): void {
    const pc = this.ensurePeerConnection();
    this.bindAvatarChannel(pc.createDataChannel('avatar', { ordered: false, maxRetransmits: 0 }));
    this.bindControlChannel(pc.createDataChannel('control', { ordered: true }));
    this.bindWorldChannel(pc.createDataChannel(WORLD_CHANNEL, { ordered: true }));
    this.bindWorldStateChannel(pc.createDataChannel(WORLD_STATE_CHANNEL, { ordered: false, maxRetransmits: 0 }));
    this.bindWorldAssetsChannel(pc.createDataChannel(WORLD_ASSETS_CHANNEL, { ordered: true }));
  }

  private bindAvatarChannel(dc: RTCDataChannel): void {
    dc.binaryType = 'arraybuffer';
    this.avatarDc = dc;
    dc.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const packet = decodeAvatarPacket(new Uint8Array(ev.data));
      if (!packet) return;
      this.rxPackets++;
      this.rxBytes += ev.data.byteLength;
      this.callbacks.onAvatarPacket?.(packet, performance.now());
    };
  }

  private bindControlChannel(dc: RTCDataChannel): void {
    this.controlDc = dc;
    dc.bufferedAmountLowThreshold = CONTROL_LOW_WATER_BYTES;
    dc.onbufferedamountlow = () => {
      for (const resolve of this.controlWaiting.splice(0)) resolve();
    };
    dc.onopen = () => {
      this.sendPeerInfo();
      this.screens.opened();
    };
    dc.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      try {
        const parsed: unknown = JSON.parse(ev.data);
        if (isControlMessage(parsed)) {
          if (parsed.type === 'rtc_signal') {
            void this.handleSignalingMessage(parsed.signal);
            return;
          }
          // A friend whose version is news may not know ours either: either page may have updated itself.
          if (parsed.type === 'peer_info') {
            const version = this.screens.setFriendVersion(parsed.version);
            const hears = this.screens.setFriendHears(parsed.screen_sound === true);
            const files = parsed.files === true && !this.friendTakesFiles;
            if (files) this.friendTakesFiles = true;
            if (version || hears || files) this.sendPeerInfo();
            // Not before: a build without files would drop the channel, and be without one after its live update.
            if (parsed.files && this.role === 'host' && /^clos|^$/.test(this.filesDc?.readyState ?? '')) this.filesDc = this.pc?.createDataChannel('files') ?? null;
          }
          if (this.screens.handle(parsed)) return;
          this.callbacks.onControlMessage?.(parsed);
        }
      } catch {
        // ignore malformed control JSON
      }
    };
  }

  private sendPeerInfo(): void {
    this.sendControl({
      type: 'peer_info',
      peer_id: this.peerId,
      display_name: this.displayName,
      platform: 'web',
      seat_index: this.role === 'host' ? 0 : 1,
      version: PROTOCOL_VERSION,
      screen_sound: true,
      files: true,
    });
  }

  private bindWorldChannel(dc: RTCDataChannel): void {
    this.reportWorldClosed();
    this.worldDc = dc;
    dc.onopen = () => {
      if (this.worldDc === dc) this.reportWorldOpen();
    };
    dc.onclose = () => {
      if (this.worldDc === dc) this.reportWorldClosed();
    };
    dc.onmessage = (ev) => {
      if (typeof ev.data !== 'string' || utf8Length(ev.data) > WORLD_MAX_MESSAGE_BYTES) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(ev.data);
      } catch {
        return; // ignore malformed world JSON
      }
      this.callbacks.onWorldMessage?.(parsed);
    };
  }

  private reportWorldOpen(): void {
    if (this.worldOpen) return;
    this.worldOpen = true;
    this.callbacks.onWorldOpen?.();
  }

  private reportWorldClosed(): void {
    if (!this.worldOpen) return;
    this.worldOpen = false;
    this.callbacks.onWorldClose?.();
  }

  private bindWorldStateChannel(dc: RTCDataChannel): void {
    dc.binaryType = 'arraybuffer';
    this.worldStateDc = dc;
    dc.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const packet = decodeBodyStates(new Uint8Array(ev.data));
      if (packet) this.callbacks.onWorldState?.(packet);
    };
  }

  private bindWorldAssetsChannel(dc: RTCDataChannel): void {
    this.reportAssetsClosed();
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = ASSETS_LOW_WATER_BYTES;
    this.worldAssetsDc = dc;
    dc.onopen = () => {
      if (this.worldAssetsDc === dc) this.reportAssetsOpen();
    };
    dc.onclose = () => {
      if (this.worldAssetsDc === dc) this.reportAssetsClosed();
    };
    dc.onbufferedamountlow = () => this.callbacks.onAssetsDrained?.();
    dc.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) this.callbacks.onAssetChunk?.(new Uint8Array(ev.data));
    };
  }

  private reportAssetsOpen(): void {
    if (this.assetsOpen) return;
    this.assetsOpen = true;
    this.callbacks.onAssetsOpen?.();
  }

  private reportAssetsClosed(): void {
    if (!this.assetsOpen) return;
    this.assetsOpen = false;
    this.callbacks.onAssetsClose?.();
  }

  private async renegotiate(): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    if (this.makingOffer || pc.signalingState !== 'stable') {
      this.offerPending = true;
      return;
    }
    this.offerPending = false;
    try {
      this.makingOffer = true;
      const offer = await pc.createOffer();
      await pc.setLocalDescription({ type: 'offer', sdp: stereoScreenSound(offer.sdp ?? '') });
      await this.sendSignaling({
        type: 'sdp',
        sdp_type: 'offer',
        sdp: pc.localDescription?.sdp ?? offer.sdp ?? '',
      });
    } catch (err) {
      // The friend's offer was taken just before, and the state says so only now: ours follows our answer to it.
      if ((pc.signalingState as RTCSignalingState) !== 'have-remote-offer') throw err;
      this.offerPending = true;
    } finally {
      this.makingOffer = false;
    }
  }

  /**
   * Offers what no exchange has carried yet. An answer cannot add media, so a screen that was already
   * shared when the friend's offer arrived (they came back, and we are the guest) is in none; neither is a
   * track added while an offer of ours was on its way.
   */
  private async offerUnsentMedia(): Promise<void> {
    const pc = this.pc;
    if (!pc || pc.signalingState !== 'stable') return;
    const unsent = pc.getTransceivers().some((t) => t.mid === null && t.direction !== 'inactive');
    if (unsent || this.offerPending) await this.renegotiate();
  }

  private async flushPendingIce(): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    const queued = this.pendingIce.splice(0, this.pendingIce.length);
    for (const c of queued) {
      try {
        await pc.addIceCandidate(c);
      } catch {
        // ignore late/stale candidates
      }
    }
  }

  sendAvatarPacket(packet: AvatarPacket): void {
    const dc = this.avatarDc;
    if (!dc || dc.readyState !== 'open') return;
    const encoded = encodeAvatarPacket(packet);
    try {
      dc.send(encoded as Uint8Array<ArrayBuffer>);
      this.txPackets++;
      this.txBytes += encoded.byteLength;
    } catch {
      // drop quietly on backpressure/close
    }
  }

  sendControl(msg: ControlMessage): void {
    const dc = this.controlDc;
    if (!dc || dc.readyState !== 'open') return;
    try {
      dc.send(JSON.stringify(msg));
    } catch {
      // ignore send failure during teardown
    }
  }

  /** Bytes of control messages that are waiting to leave; null when the channel cannot take any. */
  get controlQueued(): number | null {
    const dc = this.controlDc;
    return dc?.readyState === 'open' ? dc.bufferedAmount : null;
  }

  /** Resolves when the control channel's queue has drained to CONTROL_LOW_WATER_BYTES. */
  controlDrained(): Promise<void> {
    return new Promise((resolve) => this.controlWaiting.push(resolve));
  }

  sendWorld(msg: WorldMessage): void {
    const dc = this.worldDc;
    if (!dc || dc.readyState !== 'open') return;
    try {
      dc.send(JSON.stringify(msg));
    } catch {
      // ignore send failure during teardown
    }
  }

  /** Sends one packet made by the world's state codec. */
  sendWorldState(bytes: Uint8Array): void {
    const dc = this.worldStateDc;
    if (!dc || dc.readyState !== 'open' || dc.bufferedAmount > netLimit('stateQueue') * 1024) return;
    try {
      dc.send(bytes as Uint8Array<ArrayBuffer>);
    } catch {
      // drop quietly on backpressure/close
    }
  }

  /** Sends one chunk made by the asset codec. False when the channel cannot take it now. */
  sendAssetChunk(bytes: Uint8Array): boolean {
    const dc = this.worldAssetsDc;
    if (!dc || dc.readyState !== 'open') return false;
    try {
      dc.send(bytes as Uint8Array<ArrayBuffer>);
      return true;
    } catch {
      return false; // its buffer is full, or it is closing
    }
  }

  /** Bytes of assets that are waiting to leave. */
  get assetsBufferedAmount(): number {
    return this.worldAssetsDc?.bufferedAmount ?? 0;
  }

  /** Both channels that assets need are open. */
  get canSendAssets(): boolean {
    return this.assetsOpen && this.worldOpen;
  }

  /** The browser's own reports about this connection, as they are; empty when there is none. */
  async getStatsReports(): Promise<Record<string, unknown>[]> {
    const reports: Record<string, unknown>[] = [];
    try {
      (await this.pc?.getStats())?.forEach((report: Record<string, unknown>) => reports.push(report));
    } catch {
      // a closed connection has nothing to tell
    }
    return reports;
  }

  async getTelemetry(): Promise<PeerTelemetry> {
    const now = performance.now();
    const elapsedSec = Math.max(0.25, (now - this.lastRateSampleMs) / 1000);
    this.txPps = (this.txPackets - this.lastTxCount) / elapsedSec;
    this.rxPps = (this.rxPackets - this.lastRxCount) / elapsedSec;
    this.lastTxCount = this.txPackets;
    this.lastRxCount = this.rxPackets;
    this.lastRateSampleMs = now;

    const base: PeerTelemetry = {
      connectionState: this.pc?.connectionState ?? 'new',
      iceState: this.pc?.iceConnectionState ?? 'new',
      rttMs: null,
      candidatePair: '—',
      avatarTxPps: this.txPps,
      avatarRxPps: this.rxPps,
      avatarTxBytes: this.txBytes,
      avatarRxBytes: this.rxBytes,
      audioTxPackets: 0,
      audioRxPackets: 0,
      audioCodec: '—',
      audioRxLevel: null,
      videoRxFps: null,
      videoRxKbps: null,
      videoTxKbps: null,
      videoCodec: '—',
      videoWidth: null,
      videoHeight: null,
      videoDecodeMs: null,
    };

    if (!this.pc) return base;
    try {
      const stats = await this.pc.getStats();
      const codecMap = new Map<string, string>();
      const vElapsed = Math.max(0.25, (now - this.lastVideoSampleMs) / 1000);
      stats.forEach((report: Record<string, unknown>) => {
        if (report.type === 'codec' && typeof report.id === 'string' && typeof report.mimeType === 'string') {
          codecMap.set(report.id, report.mimeType);
        }
      });
      const voiceMid = this.voiceTransceiver()?.mid;
      stats.forEach((report: Record<string, unknown>) => {
        if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
          if (typeof report.currentRoundTripTime === 'number') {
            base.rttMs = Math.round(report.currentRoundTripTime * 1000);
          }
          const local = stats.get(report.localCandidateId as string) as Record<string, unknown> | undefined;
          const remote = stats.get(report.remoteCandidateId as string) as Record<string, unknown> | undefined;
          if (local && remote) {
            base.candidatePair = `${typeof local.candidateType === 'string' ? local.candidateType : '?'}→${typeof remote.candidateType === 'string' ? remote.candidateType : '?'}`;
          }
        }
        // The voice only: a screen's sound has a section of its own.
        const voiceStats = isAudioOf(report, voiceMid);
        if (report.type === 'inbound-rtp' && voiceStats) {
          if (typeof report.packetsReceived === 'number') base.audioRxPackets = report.packetsReceived;
          if (typeof report.audioLevel === 'number') base.audioRxLevel = report.audioLevel;
          if (typeof report.codecId === 'string') base.audioCodec = codecMap.get(report.codecId) ?? 'audio';
        }
        if (report.type === 'outbound-rtp' && voiceStats) {
          if (typeof report.packetsSent === 'number') base.audioTxPackets = report.packetsSent;
          if (base.audioCodec === '—' && typeof report.codecId === 'string') {
            base.audioCodec = codecMap.get(report.codecId) ?? 'audio';
          }
        }
        if (report.type === 'inbound-rtp' && report.kind === 'video') {
          if (typeof report.framesPerSecond === 'number') base.videoRxFps = Math.round(report.framesPerSecond);
          if (typeof report.bytesReceived === 'number') {
            base.videoRxKbps = Math.round(((report.bytesReceived - this.lastVideoRxBytes) * 8) / 1000 / vElapsed);
            this.lastVideoRxBytes = report.bytesReceived;
          }
          if (typeof report.codecId === 'string') base.videoCodec = codecMap.get(report.codecId) ?? 'video';
          if (typeof report.frameWidth === 'number') base.videoWidth = report.frameWidth;
          if (typeof report.frameHeight === 'number') base.videoHeight = report.frameHeight;
          if (typeof report.totalDecodeTime === 'number' && typeof report.framesDecoded === 'number') {
            const frames = report.framesDecoded - this.lastFramesDecoded;
            if (frames > 0) base.videoDecodeMs = ((report.totalDecodeTime - this.lastDecodeSec) * 1000) / frames;
            this.lastFramesDecoded = report.framesDecoded;
            this.lastDecodeSec = report.totalDecodeTime;
          }
        }
        if (report.type === 'outbound-rtp' && report.kind === 'video') {
          if (typeof report.bytesSent === 'number') {
            base.videoTxKbps = Math.round(((report.bytesSent - this.lastVideoTxBytes) * 8) / 1000 / vElapsed);
            this.lastVideoTxBytes = report.bytesSent;
          }
          if (base.videoCodec === '—' && typeof report.codecId === 'string') {
            base.videoCodec = codecMap.get(report.codecId) ?? 'video';
          }
        }
      });
      this.lastVideoSampleMs = now;
    } catch {
      // ignore stats errors
    }
    return base;
  }

  close(): void {
    try {
      this.avatarDc?.close();
    } catch {
      // ignore
    }
    try {
      this.controlDc?.close();
    } catch {
      // ignore
    }
    try {
      this.worldDc?.close();
    } catch {
      // ignore
    }
    try {
      this.worldStateDc?.close();
    } catch {
      // ignore
    }
    try {
      this.worldAssetsDc?.close();
    } catch {
      // ignore
    }
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    this.avatarDc = null;
    this.controlDc = null;
    this.worldDc = null;
    this.worldStateDc = null;
    this.worldAssetsDc = null;
    this.filesDc = null;
    this.pc = null;
    this.voiceSender = null;
    this.screens.close();
    this.pendingIce = [];
    this.remoteDescSet = false;
    this.inactive = true;
    this.reportWorldClosed();
    this.reportAssetsClosed();
  }
}
