import type { HeadAudio } from '@met4citizen/headaudio/modules/headaudio.mjs';
import {
  ARKIT52,
  ARKIT52_COUNT,
  OCULUS_VISEME_NAMES,
  oculusVisemesToArkit52,
  type OculusVisemeName,
} from '../protocol/arkit52.ts';
import { clamp } from '../protocol/packets.ts';
import { createNeutralFaceFrame, type FaceDriver, type FaceFrame } from './types.ts';

const WORKLET_URL = './headaudio/headworklet.min.mjs';
const MODEL_URL = './headaudio/model-en-mixed.bin';

const loadedContexts = new WeakSet<AudioContext>();

export interface HeadAudioDriverOptions {
  /** Override asset base URL (defaults to relative './headaudio/...'). */
  workletUrl?: string;
  modelUrl?: string;
}

/**
 * FaceDriver powered by @met4citizen/headaudio (MIT AudioWorklet MFCC + Mahalanobis visemes)
 * mapped into canonical ARKit-52 weights, layered with RMS brow lift, procedural natural
 * blinks, micro-saccades, and an automatic AnalyserNode RMS/bandpass fallback if the
 * AudioWorklet or binary model fails to initialize.
 */
export class HeadAudioFaceDriver implements FaceDriver {
  readonly id = 'headaudio-v1';

  private _mode: FaceDriver['mode'] = 'idle';
  private opts: HeadAudioDriverOptions;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private timeDomain = new Float32Array(512);
  private freqDomain = new Uint8Array(256);
  private headAudio: HeadAudio | null = null;
  private visemes: Partial<Record<OculusVisemeName, number>> = {};
  private frame: FaceFrame = createNeutralFaceFrame(0);
  private smoothedRms = 0;
  private smoothedJawFallback = 0;
  private speakingHoldMs = 0;

  // Procedural blink state (asymmetric ~50 ms close, ~135 ms open)
  private nextBlinkInMs = 2600;
  private blinkPhaseMs = -1;
  private pendingDoubleBlink = false;

  // Procedural micro-saccade state
  private nextSaccadeInMs = 700;
  private targetGazeDeg: [number, number] = [0, 0];
  private currentGazeDeg: [number, number] = [0, 0];

  constructor(options: HeadAudioDriverOptions = {}) {
    this.opts = options;
  }

  get mode(): FaceDriver['mode'] {
    return this._mode;
  }

  async attachAudioStream(stream: MediaStream, audioCtx: AudioContext): Promise<void> {
    this.detachAudio();
    const tracks = stream.getAudioTracks();
    if (tracks.length === 0) {
      this._mode = 'idle';
      return;
    }

    const source = audioCtx.createMediaStreamSource(new MediaStream([tracks[0]]));
    this.sourceNode = source;

    // Always attach lightweight AnalyserNode for RMS metering & automatic fallback.
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.45;
    source.connect(analyser);
    this.analyser = analyser;
    this.timeDomain = new Float32Array(analyser.fftSize);
    this.freqDomain = new Uint8Array(analyser.frequencyBinCount);

    try {
      if (typeof AudioWorkletNode === 'undefined' || !audioCtx.audioWorklet) {
        throw new Error('AudioWorklet requires a secure context (HTTPS or localhost)');
      }
      const { HeadAudio: HeadAudioCtor } = await import('@met4citizen/headaudio/modules/headaudio.mjs');
      if (!loadedContexts.has(audioCtx)) {
        await audioCtx.audioWorklet.addModule(this.opts.workletUrl ?? WORKLET_URL);
        loadedContexts.add(audioCtx);
      }
      const node = new HeadAudioCtor(audioCtx, {
        visemeMinMs: 90,
        visemeRampMs: 75,
        parameterData: {
          vadMode: 1,
          vadGateActiveDb: -42,
          vadGateInactiveDb: -56,
          silMode: 0,
        },
      });
      await node.loadModel(this.opts.modelUrl ?? MODEL_URL);
      node.onvalue = (key: string, value: number) => {
        if ((OCULUS_VISEME_NAMES as readonly string[]).includes(key)) {
          this.visemes[key as OculusVisemeName] = value;
        }
      };
      source.connect(node);
      this.headAudio = node;
      this._mode = 'headaudio';
    } catch (err) {
      console.warn('[HeadAudioFaceDriver] AudioWorklet/model unavailable, falling back to AnalyserNode:', err);
      this.headAudio = null;
      this._mode = 'analyser-fallback';
    }
  }

  update(dtMs: number, nowMs: number): FaceFrame {
    const dt = clamp(dtMs, 0, 100);
    const out = this.frame.arkit52;

    // 1. Sample RMS from AnalyserNode.
    let instantRms = 0;
    if (this.analyser) {
      this.analyser.getFloatTimeDomainData(this.timeDomain);
      let sum = 0;
      for (let i = 0; i < this.timeDomain.length; i++) {
        const s = this.timeDomain[i];
        sum += s * s;
      }
      instantRms = clamp(Math.sqrt(sum / this.timeDomain.length) * 4.2, 0, 1);
    }

    const rmsAlpha = 1 - Math.exp(-dt / 45);
    this.smoothedRms += (instantRms - this.smoothedRms) * rmsAlpha;
    if (this.smoothedRms > 0.08) {
      this.speakingHoldMs = 220;
    } else {
      this.speakingHoldMs = Math.max(0, this.speakingHoldMs - dt);
    }
    const speaking = this.speakingHoldMs > 0;

    // 2. Visemes -> ARKit-52 mouth block.
    if (this.headAudio && this._mode === 'headaudio') {
      this.headAudio.update(dt);
      oculusVisemesToArkit52(this.visemes, out);
      // Gently scale jawOpen by live RMS so quiet noise doesn't hold mouth wide open.
      if (!speaking) {
        for (let i = 0; i < ARKIT52_COUNT; i++) {
          out[i] = Math.round(out[i] * 0.2);
        }
      } else {
        const energyBoost = clamp(0.45 + this.smoothedRms * 0.85, 0, 1.2);
        out[ARKIT52.jawOpen] = clamp(Math.round(out[ARKIT52.jawOpen] * energyBoost), 0, 255);
      }
    } else {
      let lowBand = 0;
      let highBand = 0;
      if (this.analyser && speaking) {
        this.analyser.getByteFrequencyData(this.freqDomain);
        // 48 kHz / 512 = 93.75 Hz/bin -> low vowels ~200-900 Hz (bins 2..10), sibilance ~2.5-6 kHz (bins 26..64)
        let lowSum = 0;
        for (let i = 2; i <= 10; i++) lowSum += this.freqDomain[i];
        lowBand = lowSum / (9 * 255);
        let hiSum = 0;
        for (let i = 26; i <= Math.min(64, this.freqDomain.length - 1); i++) hiSum += this.freqDomain[i];
        highBand = hiSum / (39 * 255);
      }
      out.fill(0);
      const targetJaw = speaking ? clamp(this.smoothedRms * 0.85 + lowBand * 0.45, 0, 1) : 0;
      const jawAlpha = 1 - Math.exp(-dt / 38);
      this.smoothedJawFallback += (targetJaw - this.smoothedJawFallback) * jawAlpha;
      const jawByte = Math.round(this.smoothedJawFallback * 255);
      const smileByte = speaking ? Math.round(clamp(highBand * 1.4, 0, 0.7) * 255) : 0;
      const funnelByte = speaking ? Math.round(clamp(lowBand - highBand * 0.6, 0, 0.65) * 255) : 0;
      out[ARKIT52.jawOpen] = jawByte;
      out[ARKIT52.mouthSmileLeft] = smileByte;
      out[ARKIT52.mouthSmileRight] = smileByte;
      out[ARKIT52.mouthFunnel] = funnelByte;
      out[ARKIT52.mouthLowerDownLeft] = Math.round(jawByte * 0.35);
      out[ARKIT52.mouthLowerDownRight] = Math.round(jawByte * 0.35);
    }

    // 3. Subtle speech-emphasis brow lift.
    const brow = Math.round(clamp((this.smoothedRms - 0.16) * 0.85, 0, 0.55) * 255);
    out[ARKIT52.browInnerUp] = brow;
    out[ARKIT52.browOuterUpLeft] = Math.round(brow * 0.55);
    out[ARKIT52.browOuterUpRight] = Math.round(brow * 0.55);

    // 4. Procedural natural blinks (~3-5 s interval, ~50 ms close, ~135 ms open, occasional double blink).
    let blinkClosed = 0;
    if (this.blinkPhaseMs >= 0) {
      this.blinkPhaseMs += dt;
      if (this.blinkPhaseMs < 50) {
        blinkClosed = this.blinkPhaseMs / 50;
      } else if (this.blinkPhaseMs < 185) {
        blinkClosed = 1 - (this.blinkPhaseMs - 50) / 135;
      } else {
        this.blinkPhaseMs = -1;
        if (this.pendingDoubleBlink) {
          this.pendingDoubleBlink = false;
          this.nextBlinkInMs = 140;
        } else {
          this.nextBlinkInMs = 2800 + Math.random() * 2400;
          this.pendingDoubleBlink = Math.random() < 0.13;
        }
      }
    } else {
      this.nextBlinkInMs -= dt;
      if (this.nextBlinkInMs <= 0) {
        this.blinkPhaseMs = 0;
      }
    }
    const blinkByte = Math.round(clamp(blinkClosed, 0, 1) * 255);
    out[ARKIT52.eyeBlinkLeft] = blinkByte;
    out[ARKIT52.eyeBlinkRight] = blinkByte;

    // 5. Subtle micro-saccades (±1..4 deg every 0.45..1.6 s).
    this.nextSaccadeInMs -= dt;
    if (this.nextSaccadeInMs <= 0) {
      this.nextSaccadeInMs = 450 + Math.random() * 1150;
      this.targetGazeDeg = [(Math.random() * 2 - 1) * 4.5, (Math.random() * 2 - 1) * 2.5];
    }
    const gazeAlpha = 1 - Math.exp(-dt / 65);
    this.currentGazeDeg[0] += (this.targetGazeDeg[0] - this.currentGazeDeg[0]) * gazeAlpha;
    this.currentGazeDeg[1] += (this.targetGazeDeg[1] - this.currentGazeDeg[1]) * gazeAlpha;

    this.frame.eyeGazeDeg[0] = this.currentGazeDeg[0];
    this.frame.eyeGazeDeg[1] = this.currentGazeDeg[1];
    this.frame.hasEyeGaze = true;
    this.frame.leftBlink = blinkClosed > 0.65;
    this.frame.rightBlink = blinkClosed > 0.65;
    this.frame.openness = clamp(1 - blinkClosed, 0, 1);
    this.frame.rms = this.smoothedRms;
    this.frame.speaking = speaking;
    this.frame.mediaTsMs = Math.floor(nowMs) >>> 0;
    this.frame.hasFace = this._mode !== 'idle';
    return this.frame;
  }

  private detachAudio(): void {
    try {
      this.sourceNode?.disconnect();
    } catch {
      // ignore disconnect errors
    }
    try {
      this.headAudio?.disconnect();
    } catch {
      // ignore disconnect errors
    }
    this.sourceNode = null;
    this.analyser = null;
    this.headAudio = null;
    this.visemes = {};
  }

  dispose(): void {
    this.detachAudio();
    this._mode = 'idle';
  }
}
