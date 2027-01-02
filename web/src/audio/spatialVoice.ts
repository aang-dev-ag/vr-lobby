import type * as THREE from 'three';
import { zoneOutput } from './zoneBus.ts';

interface RemoteVoiceEntry {
  track: MediaStreamTrack;
  sinkEl: HTMLAudioElement;
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  panner: PannerNode;
  gain: GainNode;
  lastPos: [number, number, number];
}

const POSE_EPS = 1e-4;
/** The listener follows a worn head at about 30 Hz: every write is nine AudioParam events. */
const LISTENER_INTERVAL_MS = 33;

function nearlyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= POSE_EPS;
}

/**
 * Spatialized 48 kHz HRTF voice engine anchored to each peer avatar's mouth world position.
 * Strong references in `peers` prevent Chromium from garbage-collecting WebRTC audio nodes.
 * A hidden muted `<audio>` sink wakes Chromium's WebRTC audio pull pipeline (`crbug/933677`)
 * without causing double/unspatialized playback.
 */
export class SpatialVoiceEngine {
  private ctx: AudioContext | null = null;
  private readonly peers = new Map<string, RemoteVoiceEntry>();
  private readonly meterBuf = new Float32Array(256);
  private readonly lastListener = new Float64Array(9).fill(NaN);
  private lastListenerMs = -Infinity;
  private externalListenerNeed: (() => boolean) | undefined;
  private silenced = false;
  private volume = 1;

  constructor(private readonly onContext?: (ctx: AudioContext) => void) {}

  get audioContext(): AudioContext | null {
    return this.ctx;
  }

  async ensureContext(): Promise<AudioContext> {
    if (!this.ctx) {
      this.ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      this.forgetListener();
      this.onContext?.(this.ctx);
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    return this.ctx;
  }

  /**
   * Whether anything besides the peers' voices is heard from a place through `audioContext`. With it
   * set, the listener is left where it is while there is neither. Unset, something may always be.
   */
  setExternalListenerNeed(need: () => boolean): void {
    this.externalListenerNeed = need;
  }

  async attachRemoteTrack(peerKey: string, track: MediaStreamTrack): Promise<void> {
    const ctx = await this.ensureContext();
    this.removePeer(peerKey);

    const stream = new MediaStream([track]);
    // Hidden muted <audio> sink required by Chromium (crbug/933677) to pull WebRTC audio into WebAudio.
    const sinkEl = document.createElement('audio');
    sinkEl.muted = true;
    sinkEl.autoplay = true;
    sinkEl.srcObject = stream;
    void sinkEl.play().catch(() => {});

    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    const panner = ctx.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'inverse';
    panner.refDistance = 1.0;
    panner.maxDistance = 20.0;
    panner.rolloffFactor = 1.0;
    panner.coneInnerAngle = 360;
    panner.coneOuterAngle = 360;

    const gain = ctx.createGain();
    gain.gain.value = this.silenced ? 0 : this.volume;

    source.connect(analyser);
    analyser.connect(panner);
    panner.connect(gain);
    gain.connect(zoneOutput(ctx, 'voice'));

    this.peers.set(peerKey, { track, sinkEl, source, analyser, panner, gain, lastPos: [NaN, NaN, NaN] });
  }

  /** Silences every peer, including ones attached later, without dropping their tracks. */
  setSilenced(silenced: boolean): void {
    if (silenced === this.silenced) return;
    this.silenced = silenced;
    this.applyGain();
  }

  /** How loud peers are, 1 being as sent. */
  setVolume(volume: number): void {
    if (volume === this.volume) return;
    this.volume = volume;
    this.applyGain();
  }

  private applyGain(): void {
    if (!this.ctx) return;
    for (const { gain } of this.peers.values()) {
      gain.gain.setTargetAtTime(this.silenced ? 0 : this.volume, this.ctx.currentTime, 0.05);
    }
  }

  /**
   * Where a sound of that peer's goes to be heard from their mouth like their voice, at the same
   * falloff, and silenced with it. Null while the peer has no voice here.
   */
  peerOutput(peerKey: string): AudioNode | null {
    return this.peers.get(peerKey)?.panner ?? null;
  }

  getRemoteAudioPeak(peerKey: string): number {
    const entry = this.peers.get(peerKey);
    if (!entry) return 0;
    entry.analyser.getFloatTimeDomainData(this.meterBuf);
    let peak = 0;
    for (let i = 0; i < this.meterBuf.length; i++) {
      const a = Math.abs(this.meterBuf[i]);
      if (a > peak) peak = a;
    }
    return peak > 1 ? 1 : peak;
  }

  setPeerPosition(peerKey: string, pos: THREE.Vector3): void {
    const entry = this.peers.get(peerKey);
    if (!entry || !this.ctx) return;
    const prev = entry.lastPos;
    if (nearlyEqual(prev[0], pos.x) && nearlyEqual(prev[1], pos.y) && nearlyEqual(prev[2], pos.z)) return;
    prev[0] = pos.x;
    prev[1] = pos.y;
    prev[2] = pos.z;
    const t = this.ctx.currentTime;
    const p = entry.panner;
    if (p.positionX) {
      p.positionX.setTargetAtTime(pos.x, t, 0.015);
      p.positionY.setTargetAtTime(pos.y, t, 0.015);
      p.positionZ.setTargetAtTime(pos.z, t, 0.015);
    } else {
      p.setPosition(pos.x, pos.y, pos.z);
    }
  }

  updateListener(pos: THREE.Vector3, forward: THREE.Vector3, up: THREE.Vector3, nowMs = performance.now()): void {
    if (!this.ctx || this.ctx.state !== 'running') return;
    if (this.peers.size === 0 && this.externalListenerNeed?.() === false) return;
    if (nowMs - this.lastListenerMs < LISTENER_INTERVAL_MS) return;
    const prev = this.lastListener;
    if (
      nearlyEqual(prev[0], pos.x) &&
      nearlyEqual(prev[1], pos.y) &&
      nearlyEqual(prev[2], pos.z) &&
      nearlyEqual(prev[3], forward.x) &&
      nearlyEqual(prev[4], forward.y) &&
      nearlyEqual(prev[5], forward.z) &&
      nearlyEqual(prev[6], up.x) &&
      nearlyEqual(prev[7], up.y) &&
      nearlyEqual(prev[8], up.z)
    ) {
      return;
    }
    this.lastListenerMs = nowMs;
    prev[0] = pos.x;
    prev[1] = pos.y;
    prev[2] = pos.z;
    prev[3] = forward.x;
    prev[4] = forward.y;
    prev[5] = forward.z;
    prev[6] = up.x;
    prev[7] = up.y;
    prev[8] = up.z;
    const l = this.ctx.listener;
    const t = this.ctx.currentTime;
    if (l.positionX) {
      l.positionX.setTargetAtTime(pos.x, t, 0.015);
      l.positionY.setTargetAtTime(pos.y, t, 0.015);
      l.positionZ.setTargetAtTime(pos.z, t, 0.015);
      l.forwardX.setTargetAtTime(forward.x, t, 0.015);
      l.forwardY.setTargetAtTime(forward.y, t, 0.015);
      l.forwardZ.setTargetAtTime(forward.z, t, 0.015);
      l.upX.setTargetAtTime(up.x, t, 0.015);
      l.upY.setTargetAtTime(up.y, t, 0.015);
      l.upZ.setTargetAtTime(up.z, t, 0.015);
    } else {
      l.setPosition(pos.x, pos.y, pos.z);
      l.setOrientation(forward.x, forward.y, forward.z, up.x, up.y, up.z);
    }
  }

  removePeer(peerKey: string): void {
    const entry = this.peers.get(peerKey);
    if (!entry) return;
    try {
      entry.source.disconnect();
      entry.analyser.disconnect();
      entry.panner.disconnect();
      entry.gain.disconnect();
    } catch {
      // ignore disconnect errors
    }
    try {
      entry.sinkEl.pause();
      entry.sinkEl.srcObject = null;
    } catch {
      // ignore sink cleanup errors
    }
    this.peers.delete(peerKey);
  }

  dispose(): void {
    for (const key of Array.from(this.peers.keys())) {
      this.removePeer(key);
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.forgetListener();
    }
  }

  /** The next pose is written at once. */
  private forgetListener(): void {
    this.lastListener.fill(NaN);
    this.lastListenerMs = -Infinity;
  }
}
