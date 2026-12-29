import { stereoOpus } from '../audio/stereoSdp.ts';
import { DEFAULT_SCREEN_LIMITS, encodingFor, type ScreenLimits } from '../screen/shareQuality.ts';
import {
  PROTOCOL_VERSION,
  decodeAvatarPacket,
  encodeAvatarPacket,
  isControlMessage,
  type AvatarPacket,
  type ControlMessage,
  type SignalingMessage,
} from '../protocol/packets.ts';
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

/** The first protocol version in which a shared screen's sound has a track of its own (protocol/README.md). */
const SCREEN_SOUND_VERSION = 2;
/** Stereo sound that may be music: well above what a voice gets. */
const SCREEN_SOUND_MAX_BITRATE = 128_000;

/** Body states not yet on the wire beyond this are dropped: by the time they left they would be old. */
const WORLD_STATE_MAX_BUFFERED_BYTES = 65_536;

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
  /** The sound of a shared screen, which is not counted with the voice. */
  screenAudioTxPackets: number;
  screenAudioRxPackets: number;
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
  onRemoteScreenTrack?: (track: MediaStreamTrack | null, stream: MediaStream | null) => void;
  /** The sound of the friend's shared screen, stereo; null when it stops. Only from a friend of protocol 2. */
  onRemoteScreenAudioTrack?: (track: MediaStreamTrack | null) => void;
  onControlMessage?: (msg: ControlMessage) => void;
  onAvatarPacket?: (packet: AvatarPacket, recvTimeMs: number) => void;
  onRemoteHello?: (hello: Extract<SignalingMessage, { type: 'hello' }>) => void;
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
  voiceSender: RTCRtpSender | null;
  screenSender: RTCRtpSender | null;
  localVoiceTrack: MediaStreamTrack | null;
  localScreenTrack: MediaStreamTrack | null;
  /** Absent from a handoff made by a build that predates a shared screen's sound. */
  screenAudioSender?: RTCRtpSender | null;
  localScreenAudioTrack?: MediaStreamTrack | null;
  /** The friend's protocol version; a build that did not keep it leaves the connection at version 1. */
  remoteVersion?: number | null;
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
}

function preferH264OnTransceiver(transceiver: RTCRtpTransceiver): void {
  if (typeof RTCRtpReceiver.getCapabilities !== 'function' || !transceiver.setCodecPreferences) {
    return;
  }
  const caps = RTCRtpReceiver.getCapabilities('video');
  if (!caps?.codecs) return;
  const h264 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
  if (h264.length === 0) return;
  const others = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== 'video/h264');
  try {
    transceiver.setCodecPreferences([...h264, ...others]);
  } catch {
    // ignore unsupported codec preference mutation
  }
}

/**
 * Direct 2-peer RTCPeerConnection manager:
 * - Host (peer_id=0) is WebRTC offerer and opens the DataChannels ('avatar', 'control', 'world', 'world-state',
 *   'world-assets').
 * - Guest (peer_id=1) is answerer.
 * - Voice track: 48 kHz mono Opus.
 * - Screen share: dynamic video track, H.264 preferred, 'detail', 'maintain-resolution', sized to what the
 *   viewer asked for (`screen_limits`; at most 1080p, 6 Mbps @ 30 fps).
 * - A shared screen's sound: a second audio track, stereo Opus, sent only to a friend of protocol version 2.
 *   An older build takes every audio track for the voice.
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
  private worldDc: RTCDataChannel | null = null;
  private worldStateDc: RTCDataChannel | null = null;
  /** `onWorldOpen` was reported and `onWorldClose` has not followed yet. */
  private worldOpen = false;
  private worldAssetsDc: RTCDataChannel | null = null;
  /** The same for `onAssetsOpen` and `onAssetsClose`. */
  private assetsOpen = false;
  private voiceSender: RTCRtpSender | null = null;
  private screenSender: RTCRtpSender | null = null;
  private screenAudioSender: RTCRtpSender | null = null;
  /** The version the friend's `hello` named; null until it came. */
  private remoteVersion: number | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private remoteDescSet = false;
  private localVoiceTrack: MediaStreamTrack | null = null;
  private localScreenTrack: MediaStreamTrack | null = null;
  private localScreenAudioTrack: MediaStreamTrack | null = null;
  private remoteScreenTrack: MediaStreamTrack | null = null;
  private remoteScreenAudioTrack: MediaStreamTrack | null = null;
  private screenLimits: ScreenLimits = DEFAULT_SCREEN_LIMITS;
  private appliedTuning = '';
  private makingOffer = false;
  private ignoreOffer = false;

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
    if (options.adopt) this.adopt(options.adopt);
  }

  /**
   * Releases the live connection without closing it so the next build can adopt it.
   * This instance is inert afterwards.
   */
  detach(): PeerHandoff {
    const handoff: PeerHandoff = {
      pc: this.pc,
      avatarDc: this.avatarDc,
      controlDc: this.controlDc,
      worldDc: this.worldDc,
      worldStateDc: this.worldStateDc,
      worldAssetsDc: this.worldAssetsDc,
      voiceSender: this.voiceSender,
      screenSender: this.screenSender,
      localVoiceTrack: this.localVoiceTrack,
      localScreenTrack: this.localScreenTrack,
      screenAudioSender: this.screenAudioSender,
      localScreenAudioTrack: this.localScreenAudioTrack,
      remoteVersion: this.remoteVersion,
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
    if (this.remoteScreenTrack) this.remoteScreenTrack.onended = null;
    this.unbindRemoteScreenAudio();
    this.pc = null;
    this.avatarDc = null;
    this.controlDc = null;
    this.worldDc = null;
    this.worldStateDc = null;
    this.worldOpen = false;
    this.worldAssetsDc = null;
    this.assetsOpen = false;
    this.voiceSender = null;
    this.screenSender = null;
    this.screenAudioSender = null;
    this.remoteScreenTrack = null;
    this.pendingIce = [];
    return handoff;
  }

  private adopt(h: PeerHandoff): void {
    this.iceServers = h.iceServers?.length ? h.iceServers : this.iceServers;
    this.localVoiceTrack = h.localVoiceTrack;
    this.localScreenTrack = h.localScreenTrack;
    this.voiceSender = h.voiceSender;
    this.screenSender = h.screenSender;
    this.localScreenAudioTrack = h.localScreenAudioTrack ?? null;
    this.screenAudioSender = h.screenAudioSender ?? null;
    this.remoteVersion = h.remoteVersion ?? null;
    this.pendingIce = h.pendingIce ?? [];
    this.remoteDescSet = h.remoteDescSet;
    const pc = h.pc;
    if (!pc || pc.connectionState === 'closed') return;
    this.pc = pc;
    this.bindPeerConnection(pc);
    if (h.avatarDc) this.bindAvatarChannel(h.avatarDc);
    if (h.controlDc) this.bindControlChannel(h.controlDc);
    if (h.worldDc) this.bindWorldChannel(h.worldDc);
    if (h.worldStateDc) this.bindWorldStateChannel(h.worldStateDc);
    if (h.worldAssetsDc) this.bindWorldAssetsChannel(h.worldAssetsDc);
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
      if (!track || track.readyState !== 'live' || !receiving) continue;
      this.deliverRemoteTrack(track, new MediaStream([track]), tr);
    }
    // A channel that opened or closed before it was adopted fires no event here.
    if (this.worldDc?.readyState === 'open') this.reportWorldOpen();
    else if (this.worldDc && this.worldDc.readyState !== 'connecting') this.callbacks.onWorldClose?.();
    if (this.worldAssetsDc?.readyState === 'open') this.reportAssetsOpen();
  }

  get connectionState(): RTCPeerConnectionState {
    return this.pc?.connectionState ?? 'new';
  }

  /**
   * The protocol version this connection runs at: the lower of ours and the friend's. It is the oldest we
   * speak until the friend has said theirs, so that nothing is sent that an older build would misread.
   */
  get version(): number {
    return Math.max(1, Math.min(PROTOCOL_VERSION, this.remoteVersion ?? 1));
  }

  /**
   * The transceiver of the voice: the one we send our voice on, else the first audio one that is not our
   * screen's sound. The host makes it before any other, and a guest gets it with the host's first offer.
   */
  private voiceTransceiver(): RTCRtpTransceiver | undefined {
    const all = this.pc?.getTransceivers() ?? [];
    return (
      (this.voiceSender ? all.find((t) => t.sender === this.voiceSender) : undefined) ??
      all.find((t) => t.receiver.track.kind === 'audio' && t.sender !== this.screenAudioSender)
    );
  }

  /**
   * `sdp`, a description of ours, with stereo asked for in every audio section but the voice's. Both sides
   * do this to their own description: a browser plays Opus as stereo only if its own says so, and sends it
   * as stereo only if the other side's does.
   */
  private withScreenSound(sdp: string): string {
    if (this.version < SCREEN_SOUND_VERSION) return sdp;
    const voice = this.voiceTransceiver();
    // In our first offer the voice has no mid yet; it is the first audio section, having been made first.
    const voiceMid = voice ? (voice.mid ?? /^m=audio[^]*?^a=mid:(.*?)\r?$/m.exec(sdp)?.[1]) : undefined;
    return stereoOpus(sdp, (mid) => mid !== voiceMid);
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

  async setScreenShareTrack(track: MediaStreamTrack | null): Promise<void> {
    this.localScreenTrack = track;
    if (track) {
      try {
        track.contentHint = 'detail';
      } catch {
        // ignore read-only contentHint
      }
    }
    if (!this.pc) return;

    if (track) {
      if (!this.screenSender) {
        const transceiver = this.pc.addTransceiver(track, {
          direction: 'sendonly',
          streams: [new MediaStream([track])],
        });
        preferH264OnTransceiver(transceiver);
        this.screenSender = transceiver.sender;
        await this.tuneScreenSender(this.screenSender);
      } else {
        await this.screenSender.replaceTrack(track);
        const tr = this.pc.getTransceivers().find((t) => t.sender === this.screenSender);
        if (tr) {
          tr.direction = 'sendonly';
          preferH264OnTransceiver(tr);
        }
        await this.tuneScreenSender(this.screenSender);
      }
    } else if (this.screenSender) {
      await this.screenSender.replaceTrack(null);
      const tr = this.pc.getTransceivers().find((t) => t.sender === this.screenSender);
      if (tr) tr.direction = 'inactive';
    }
    await this.renegotiate();
  }

  /**
   * The sound that goes with the shared screen, or none. It is sent only at protocol version 2: until the
   * friend has said they speak it the track is kept, and offered once they have.
   */
  async setScreenAudioTrack(track: MediaStreamTrack | null): Promise<void> {
    if (track === this.localScreenAudioTrack) return;
    this.localScreenAudioTrack = track;
    if (await this.applyScreenAudio()) await this.renegotiate();
  }

  /** Puts the screen's sound on its transceiver. True when that needs an offer. */
  private async applyScreenAudio(): Promise<boolean> {
    const pc = this.pc;
    const track = this.localScreenAudioTrack;
    if (!pc || this.version < SCREEN_SOUND_VERSION) return false;
    const sending = this.screenAudioSender ? pc.getTransceivers().find((t) => t.sender === this.screenAudioSender) : undefined;
    if (!track) {
      if (!sending || sending.direction === 'inactive') return false;
      await sending.sender.replaceTrack(null);
      sending.direction = 'inactive';
      return true;
    }
    try {
      // Not speech: no noise gate, the full band.
      track.contentHint = 'music';
    } catch {
      // ignore read-only contentHint
    }
    if (sending) {
      await sending.sender.replaceTrack(track);
      if (sending.direction === 'sendonly') return false;
      sending.direction = 'sendonly';
      return true;
    }
    const transceiver = pc.addTransceiver(track, { direction: 'sendonly', streams: [new MediaStream([track])] });
    this.screenAudioSender = transceiver.sender;
    try {
      const params = transceiver.sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      params.encodings[0].maxBitrate = SCREEN_SOUND_MAX_BITRATE;
      await transceiver.sender.setParameters(params);
    } catch (err) {
      console.warn('[WebRTCPeer] Unable to set the bitrate of the screen sound:', err);
    }
    return true;
  }

  /** What the friend can take of our screen. */
  setScreenLimits(limits: ScreenLimits): void {
    this.screenLimits = limits;
    this.refreshScreenTuning();
  }

  /** Re-fits the encoder when the limits or the shared window's size changed; cheap to call often. */
  refreshScreenTuning(): void {
    if (this.screenSender && this.localScreenTrack && this.tuningKey() !== this.appliedTuning) {
      void this.tuneScreenSender(this.screenSender);
    }
  }

  private screenEncoding(): ReturnType<typeof encodingFor> {
    const { width = 0, height = 0 } = this.localScreenTrack?.getSettings() ?? {};
    return encodingFor(width, height, this.screenLimits);
  }

  private tuningKey(): string {
    return JSON.stringify(this.screenEncoding());
  }

  private async tuneScreenSender(sender: RTCRtpSender): Promise<void> {
    this.appliedTuning = this.tuningKey();
    try {
      const params = sender.getParameters();
      params.degradationPreference = 'maintain-resolution';
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      Object.assign(params.encodings[0], this.screenEncoding());
      await sender.setParameters(params);
    } catch (err) {
      console.warn('[WebRTCPeer] Unable to apply full screen-share sender tuning:', err);
    }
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
      this.ensurePeerConnection();
      this.setupHostDataChannels();
      await this.renegotiate();
    }
  }

  async handleSignalingMessage(msg: SignalingMessage): Promise<void> {
    switch (msg.type) {
      case 'hello':
        this.remoteVersion = msg.version;
        this.callbacks.onRemoteHello?.(msg);
        // What waited for the friend to say they take it.
        if ((await this.applyScreenAudio()) && this.pc?.signalingState === 'stable') await this.renegotiate();
        break;

      case 'ice_servers':
        if (this.role === 'guest') {
          this.iceServers = msg.iceServers.length > 0 ? msg.iceServers : DEFAULT_ICE_SERVERS;
          if (!this.pc) this.ensurePeerConnection();
        }
        break;

      case 'sdp': {
        const pc = this.ensurePeerConnection();
        if (msg.sdp_type === 'offer') {
          const offerCollision = this.makingOffer || pc.signalingState !== 'stable';
          const polite = this.role === 'guest';
          this.ignoreOffer = !polite && offerCollision;
          if (this.ignoreOffer) return;
          if (polite && offerCollision) {
            await pc.setLocalDescription({ type: 'rollback' });
          }
          await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
          this.remoteDescSet = true;
          await this.flushPendingIce();
          const voice = this.voiceTransceiver();
          if (voice) {
            this.voiceSender = voice.sender;
            if (this.localVoiceTrack) {
              await voice.sender.replaceTrack(this.localVoiceTrack);
              voice.direction = 'sendrecv';
            }
          }
          const answer = await pc.createAnswer();
          await pc.setLocalDescription({ type: 'answer', sdp: this.withScreenSound(answer.sdp ?? '') });
          await this.sendSignaling({
            type: 'sdp',
            sdp_type: 'answer',
            sdp: pc.localDescription?.sdp ?? answer.sdp ?? '',
          });
          await this.offerUnsentMedia();
        } else {
          if (pc.signalingState !== 'have-local-offer') return;
          await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
          this.remoteDescSet = true;
          await this.flushPendingIce();
          await this.offerUnsentMedia();
        }
        break;
      }

      case 'ice': {
        if (this.ignoreOffer) return;
        const init: RTCIceCandidateInit = {
          candidate: msg.candidate,
          sdpMid: msg.sdpMid,
          sdpMLineIndex: msg.sdpMLineIndex,
        };
        if (this.pc && this.remoteDescSet) {
          try {
            await this.pc.addIceCandidate(init);
          } catch (err) {
            console.warn('[WebRTCPeer] addIceCandidate failed:', err);
          }
        } else {
          this.pendingIce.push(init);
        }
        break;
      }

      case 'bye':
        this.callbacks.onStatus?.(msg.reason ? `Peer left (${msg.reason})` : 'Peer left');
        this.close();
        break;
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

    if (this.localScreenTrack) {
      const tr = pc.addTransceiver(this.localScreenTrack, {
        direction: 'sendonly',
        streams: [new MediaStream([this.localScreenTrack])],
      });
      preferH264OnTransceiver(tr);
      this.screenSender = tr.sender;
      void this.tuneScreenSender(tr.sender);
    }
    // Its offer follows: the host's first, or the one `offerUnsentMedia` makes.
    void this.applyScreenAudio();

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
      this.callbacks.onStatus?.(`WebRTC: ${pc.connectionState}`);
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
      }
    };

    pc.ontrack = (ev) => {
      this.deliverRemoteTrack(ev.track, ev.streams[0] ?? new MediaStream([ev.track]), ev.transceiver);
    };
  }

  private unbindRemoteScreenAudio(): void {
    const track = this.remoteScreenAudioTrack;
    this.remoteScreenAudioTrack = null;
    if (track) {
      track.onended = null;
      track.onmute = null;
      track.onunmute = null;
    }
  }

  private deliverRemoteTrack(track: MediaStreamTrack, stream: MediaStream, transceiver: RTCRtpTransceiver): void {
    if (track.kind === 'audio' && transceiver !== this.voiceTransceiver()) {
      // A second audio track is the sound of the friend's screen. It stays when they stop: it goes quiet.
      this.unbindRemoteScreenAudio();
      this.remoteScreenAudioTrack = track;
      const tell = (playing: boolean) => () => {
        if (this.remoteScreenAudioTrack === track) this.callbacks.onRemoteScreenAudioTrack?.(playing ? track : null);
      };
      track.onended = tell(false);
      track.onmute = tell(false);
      track.onunmute = tell(true);
      this.callbacks.onRemoteScreenAudioTrack?.(track);
    } else if (track.kind === 'audio') {
      this.voiceSender ??= transceiver.sender;
      this.callbacks.onRemoteVoiceTrack?.(track, stream);
    } else if (track.kind === 'video') {
      this.remoteScreenTrack = track;
      this.callbacks.onRemoteScreenTrack?.(track, stream);
      track.onended = () => {
        if (this.remoteScreenTrack === track) {
          this.remoteScreenTrack = null;
          this.callbacks.onRemoteScreenTrack?.(null, null);
        }
      };
    }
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
    dc.onopen = () => {
      this.sendControl({
        type: 'peer_info',
        peer_id: this.peerId,
        display_name: this.displayName,
        platform: 'web',
        seat_index: this.role === 'host' ? 0 : 1,
      });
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
          this.callbacks.onControlMessage?.(parsed);
        }
      } catch {
        // ignore malformed control JSON
      }
    };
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
    if (!pc || this.makingOffer) return;
    // The friend's offer is being answered: what is new here is offered after the answer (`offerUnsentMedia`).
    if (pc.signalingState === 'have-remote-offer') return;
    try {
      this.makingOffer = true;
      const offer = await pc.createOffer();
      await pc.setLocalDescription({ type: 'offer', sdp: this.withScreenSound(offer.sdp ?? '') });
      await this.sendSignaling({
        type: 'sdp',
        sdp_type: 'offer',
        sdp: pc.localDescription?.sdp ?? offer.sdp ?? '',
      });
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
    if (unsent) await this.renegotiate();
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
    if (!dc || dc.readyState !== 'open' || dc.bufferedAmount > WORLD_STATE_MAX_BUFFERED_BYTES) return;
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
      screenAudioTxPackets: 0,
      screenAudioRxPackets: 0,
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
      const voiceMid = this.voiceTransceiver()?.mid;
      // Without a `mid` in the report it is counted as before, with the voice.
      const ofScreen = (report: Record<string, unknown>): boolean =>
        typeof report.mid === 'string' && typeof voiceMid === 'string' && report.mid !== voiceMid;
      stats.forEach((report: Record<string, unknown>) => {
        if (report.type === 'codec' && typeof report.id === 'string' && typeof report.mimeType === 'string') {
          codecMap.set(report.id, report.mimeType);
        }
      });
      stats.forEach((report: Record<string, unknown>) => {
        if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
          if (typeof report.currentRoundTripTime === 'number') {
            base.rttMs = Math.round(report.currentRoundTripTime * 1000);
          }
          const local = stats.get(report.localCandidateId as string) as Record<string, unknown> | undefined;
          const remote = stats.get(report.remoteCandidateId as string) as Record<string, unknown> | undefined;
          if (local && remote) {
            base.candidatePair = `${String(local.candidateType ?? '?')}→${String(remote.candidateType ?? '?')}`;
          }
        }
        if ((report.type === 'inbound-rtp' || report.type === 'outbound-rtp') && report.kind === 'audio' && ofScreen(report)) {
          if (typeof report.packetsReceived === 'number') base.screenAudioRxPackets = report.packetsReceived;
          if (typeof report.packetsSent === 'number') base.screenAudioTxPackets = report.packetsSent;
          return;
        }
        if (report.type === 'inbound-rtp' && report.kind === 'audio') {
          if (typeof report.packetsReceived === 'number') base.audioRxPackets = report.packetsReceived;
          if (typeof report.audioLevel === 'number') base.audioRxLevel = report.audioLevel;
          if (typeof report.codecId === 'string') base.audioCodec = codecMap.get(report.codecId) ?? 'audio';
        }
        if (report.type === 'outbound-rtp' && report.kind === 'audio') {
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
    this.pc = null;
    this.voiceSender = null;
    this.screenSender = null;
    this.screenAudioSender = null;
    this.unbindRemoteScreenAudio();
    this.pendingIce = [];
    this.remoteDescSet = false;
    this.reportWorldClosed();
    this.reportAssetsClosed();
  }
}
