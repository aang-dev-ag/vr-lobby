/**
 * The neural face, on the page's side: starts the worker, hands it the microphone, and lays what it
 * sends over the face the v1 driver made. `apply` is all that runs in a frame: it reads the newest
 * frames and mixes them in; the model itself runs in the worker.
 *
 * The v1 face is always there underneath. While the model loads, when it is too slow, when it fails
 * and in silence (the model does not run then), the mix goes to the v1 face over about a tenth of a
 * second, and comes back the same way: the mouth never stops.
 */
import { ARKIT52_COUNT } from '../../protocol/arkit52.ts';
import type { FaceFrame } from '../types.ts';
import { DEFAULT_TUNING, MAX_PLAYOUT_DELAY_MS, NEURAL_CHANNELS, type NeuralModel, type NeuralTuning } from './config.ts';
import { FaceTimeline, PlayoutDelay } from './faceTimeline.ts';
import type { BackendChoice, FromWorker, ReadyInfo, ToWorker } from './messages.ts';

const WORKLET_URL = './avatar/pcm-tap.worklet.js';
const loadedContexts = new WeakSet<AudioContext>();

/** The model speaks softly: its jaw opens a fifth of the way on a clear vowel. Brought up to what a face does. */
const GAIN = new Float32Array(ARKIT52_COUNT).fill(1);

export type NeuralState = 'loading' | 'running' | 'failed' | 'stopped';

export interface NeuralStatus {
  state: NeuralState;
  /** 0..1 of the download; 1 once the model is in the browser. */
  progress: number;
  ready: ReadyInfo | null;
  error: string;
  /** How far behind the microphone the face is read, and with it how late the mouth is. */
  delayMs: number;
  /** The model's time for a run, smoothed. */
  inferMs: number;
  /** 0..1: how much of the face is the model's right now. */
  mix: number;
  segments: number;
}

export interface WorkerLike {
  postMessage(message: ToWorker, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<FromWorker>) => void) | null;
  terminate(): void;
}

export interface NeuralLayerOptions {
  tuning?: NeuralTuning;
  backend?: BackendChoice;
  /** The build to run, for a benchmark; the page lets the worker choose. */
  model?: NeuralModel;
  /** Makes the worker; a test gives its own. */
  worker?: () => WorkerLike;
  /** The page's clock in ms, comparable with the worker's `performance.timeOrigin + performance.now()`. */
  now?: () => number;
  onStatus?: (status: Readonly<NeuralStatus>) => void;
}

function makeWorker(): WorkerLike {
  return new Worker(new URL('./neuralFaceWorker.ts', import.meta.url), { type: 'module', name: 'vr-lobby-neural-face' }) as unknown as WorkerLike;
}

export class NeuralFaceLayer {
  readonly tuning: NeuralTuning;
  private readonly worker: WorkerLike;
  private readonly timeline = new FaceTimeline();
  private readonly delay: PlayoutDelay;
  private readonly now: () => number;
  private readonly onStatus: ((status: Readonly<NeuralStatus>) => void) | undefined;
  private readonly face = new Float32Array(ARKIT52_COUNT);
  private tap: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private disposed = false;
  private readonly _status: NeuralStatus = { state: 'loading', progress: 0, ready: null, error: '', delayMs: 0, inferMs: 0, mix: 0, segments: 0 };

  constructor(options: NeuralLayerOptions = {}) {
    this.tuning = options.tuning ?? DEFAULT_TUNING;
    this.delay = new PlayoutDelay(this.tuning.hopMs);
    this.now = options.now ?? (() => performance.timeOrigin + performance.now());
    this.onStatus = options.onStatus;
    this.worker = (options.worker ?? makeWorker)();
    this.worker.onmessage = (event) => this.heard(event.data);
    this.worker.postMessage({
      t: 'start',
      ...(options.model ? { model: options.model } : {}),
      backend: options.backend ?? 'auto',
      tuning: this.tuning,
    });
  }

  get status(): Readonly<NeuralStatus> {
    return this._status;
  }

  private tell(): void {
    this.onStatus?.(this._status);
  }

  private heard(message: FromWorker): void {
    if (this.disposed) return;
    const status = this._status;
    switch (message.t) {
      case 'progress':
        status.progress = message.total > 0 ? message.loaded / message.total : 0;
        this.tell();
        return;
      case 'ready': {
        const { t: _t, ...info } = message;
        status.ready = info;
        status.progress = 1;
        status.state = 'running';
        status.inferMs = info.inferMs;
        this.tell();
        return;
      }
      case 'segment': {
        const last = message.t0Ms + (message.count - 1) * message.stepMs;
        this.timeline.push(message);
        this.delay.arrived(last, this.now());
        status.segments++;
        status.inferMs += (message.inferMs - status.inferMs) * 0.15;
        return;
      }
      case 'error':
        status.state = 'failed';
        status.error = message.message;
        console.warn('[vr-lobby] The neural face stopped; the simple one carries on:', message.message);
        this.tell();
        return;
      default:
        return;
    }
  }

  /** Gives the worker the microphone. Called again when the microphone or the audio context changes. */
  async attach(stream: MediaStream, audioCtx: AudioContext): Promise<void> {
    this.detach();
    const track = stream.getAudioTracks()[0];
    if (!track || typeof AudioWorkletNode === 'undefined' || !audioCtx.audioWorklet) return;
    if (!loadedContexts.has(audioCtx)) {
      await audioCtx.audioWorklet.addModule(WORKLET_URL);
      loadedContexts.add(audioCtx);
    }
    if (this.disposed) return;
    const tap = new AudioWorkletNode(audioCtx, 'vr-lobby-pcm-tap', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
    const channel = new MessageChannel();
    tap.port.postMessage({ port: channel.port1 }, [channel.port1]);
    this.worker.postMessage({ t: 'audio', port: channel.port2, sampleRate: audioCtx.sampleRate }, [channel.port2]);
    const source = audioCtx.createMediaStreamSource(new MediaStream([track]));
    source.connect(tap);
    this.tap = tap;
    this.source = source;
    this.timeline.clear();
    this.delay.reset();
  }

  private detach(): void {
    try {
      this.source?.disconnect();
      this.tap?.port.postMessage({ port: null });
      this.tap?.disconnect();
    } catch {
      // Already disconnected.
    }
    this.source = null;
    this.tap = null;
  }

  /**
   * Lays the model's face over `frame` (the v1 driver's, already with blinks and gaze). `nowMs` is the
   * frame's time as `performance.now()` gives it.
   */
  apply(frame: FaceFrame, dtMs: number, nowMs: number): void {
    const status = this._status;
    let target = 0;
    if (status.state === 'running') {
      const delayMs = this.delay.step(dtMs);
      status.delayMs = delayMs;
      // Too far behind the voice to be worth showing: the v1 face is on time.
      if (delayMs <= MAX_PLAYOUT_DELAY_MS) {
        const read = this.timeline.sample(performance.timeOrigin + nowMs - delayMs, this.face);
        if (read !== 'stale') target = 1;
      }
    }
    const k = 1 - Math.exp(-Math.min(Math.max(dtMs, 0), 100) / 70);
    status.mix += (target - status.mix) * k;
    if (status.mix < 0.004) {
      status.mix = 0;
      return;
    }
    const out = frame.arkit52;
    const { face } = this;
    const mix = status.mix;
    for (let i = 0; i < NEURAL_CHANNELS.length; i++) {
      const c = NEURAL_CHANNELS[i];
      const model = Math.min(1, face[c] * GAIN[c]) * 255;
      out[c] = Math.round(out[c] + (model - out[c]) * mix);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this._status.state = 'stopped';
    this._status.mix = 0;
    this.detach();
    this.worker.postMessage({ t: 'stop' });
    this.worker.terminate();
  }
}
