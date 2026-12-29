import { CAPTURE_BITRATE, DEFAULT_SCREEN_LIMITS, encodingFor, FORWARDED_BITRATE, type ScreenLimits } from '../screen/shareQuality.ts';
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
  voiceSender: RTCRtpSender | null;
  screenSender: RTCRtpSender | null;
  localVoiceTrack: MediaStreamTrack | null;
  localScreenTrack: MediaStreamTrack | null;
  /** Absent from a handoff made by a build that predates it. */
  localScreenForwarded?: boolean;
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
  private worldDc: RTCDataChannel | null = null;
  private worldStateDc: RTCDataChannel | null = null;
  /** `onWorldOpen` was reported and `onWorldClose` has not followed yet. */
  private worldOpen = false;
  private worldAssetsDc: RTCDataChannel | null = null;
  /** The same for `onAssetsOpen` and `onAssetsClose`. */
  private assetsOpen = false;
  private voiceSender: RTCRtpSender | null = null;
  private screenSender: RTCRtpSender | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private remoteDescSet = false;
  private localVoiceTrack: MediaStreamTrack | null = null;
  private localScreenTrack: MediaStreamTrack | null = null;
  private localScreenForwarded = false;
  private remoteScreenTrack: MediaStreamTrack | null = null;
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
      localScreenForwarded: this.localScreenForwarded,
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
    this.remoteScreenTrack = null;
    this.pendingIce = [];
    return handoff;
  }

  private adopt(h: PeerHandoff): void {
    this.iceServers = h.iceServers?.length ? h.iceServers : this.iceServers;
    this.localVoiceTrack = h.localVoiceTrack;
    this.localScreenTrack = h.localScreenTrack;
    this.localScreenForwarded = h.localScreenForwarded ?? false;
    this.voiceSender = h.voiceSender;
    this.screenSender = h.screenSender;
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
      this.deliverRemoteTrack(track, new MediaStream([track]));
    }
    // A channel that opened or closed before it was adopted fires no event here.
    if (this.worldDc?.readyState === 'open') this.reportWorldOpen();
    else if (this.worldDc && this.worldDc.readyState !== 'connecting') this.callbacks.onWorldClose?.();
    if (this.worldAssetsDc?.readyState === 'open') this.reportAssetsOpen();
  }

  get connectionState(): RTCPeerConnectionState {
    return this.pc?.connectionState ?? 'new';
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
    const existingAudioTr = this.pc
      .getTransceivers()
      .find(
        (t) =>
          (this.voiceSender && t.sender === this.voiceSender) ||
          t.receiver.track.kind === 'audio',
      );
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

  /** `forwarded`: the picture arrived encoded (from the lobby bridge) rather than from a capture here. */
  async setScreenShareTrack(track: MediaStreamTrack | null, forwarded = false): Promise<void> {
    this.localScreenTrack = track;
    this.localScreenForwarded = forwarded;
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
    return encodingFor(width, height, this.screenLimits, this.localScreenForwarded ? FORWARDED_BITRATE : CAPTURE_BITRATE);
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
        this.callbacks.onRemoteHello?.(msg);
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
          if (this.localVoiceTrack) {
            const tr = pc.getTransceivers().find((t) => t.receiver.track.kind === 'audio');
            if (tr) {
              await tr.sender.replaceTrack(this.localVoiceTrack);
              tr.direction = 'sendrecv';
              this.voiceSender = tr.sender;
            }
          }
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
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
        this.callbacks.onRemoteBye?.();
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
      this.deliverRemoteTrack(ev.track, ev.streams[0] ?? new MediaStream([ev.track]));
    };
  }

  private deliverRemoteTrack(track: MediaStreamTrack, stream: MediaStream): void {
    if (track.kind === 'audio') {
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
    try {
      this.makingOffer = true;
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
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
    this.pendingIce = [];
    this.remoteDescSet = false;
    this.reportWorldClosed();
    this.reportAssetsClosed();
  }
}
