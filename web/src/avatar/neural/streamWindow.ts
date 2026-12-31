/**
 * The worker's side of running the model as a stream: brings the microphone to 16 kHz, keeps the
 * newest window of it, says when the model is due, and cuts the frames worth using out of what the
 * model gives. No browser API in here, so that it can be tested.
 */
import { ARKIT52_COUNT } from '../../protocol/arkit52.ts';
import { MODEL_TO_ARKIT, NEURAL_MODEL, type NeuralTuning } from './config.ts';

const RATE = NEURAL_MODEL.sampleRate;
const SAMPLES_PER_FRAME = RATE / NEURAL_MODEL.fps;

/**
 * Band-limited resampler to 16 kHz (windowed sinc). The microphone comes at the audio context's
 * rate, usually 48 kHz; taking every third sample would fold everything above 8 kHz back into speech.
 */
export class Resampler16k {
  private readonly step: number;
  private readonly half: number;
  private readonly cutoff: number;
  private fixed: Float32Array | null = null;
  private history: Float32Array;
  private filled = 0;
  /** Where the next output sample lies, in input samples, counted from the start of `history`. */
  private at: number;

  constructor(readonly inputRate: number) {
    if (!(inputRate >= 8000)) throw new Error(`cannot resample from ${inputRate} Hz`);
    this.step = inputRate / RATE;
    // Below the lower of the two Nyquist limits, as a share of the input rate.
    this.cutoff = (0.46 * Math.min(RATE, inputRate)) / inputRate;
    this.half = Math.ceil(8 * Math.max(1, this.step));
    this.history = new Float32Array(this.half * 2 + 4096);
    this.at = this.half;
    if (Number.isInteger(this.step)) {
      const taps = new Float32Array(this.half * 2);
      let norm = 0;
      for (let k = -this.half + 1; k <= this.half; k++) norm += taps[k + this.half - 1] = this.tap(k);
      for (let i = 0; i < taps.length; i++) taps[i] /= norm;
      this.fixed = taps;
    }
  }

  /** The filter's weight `x` input samples from an output sample: a sinc under a raised cosine. */
  private tap(x: number): number {
    const w = 0.5 + 0.5 * Math.cos((Math.PI * x) / this.half);
    const a = 2 * Math.PI * this.cutoff * x;
    return w * (x === 0 ? 1 : Math.sin(a) / a);
  }

  /** Takes microphone samples in; returns the 16 kHz samples they complete (a view that the next call reuses). */
  push(input: Float32Array): Float32Array {
    if (this.filled + input.length > this.history.length) {
      const grown = new Float32Array((this.filled + input.length) * 2);
      grown.set(this.history.subarray(0, this.filled));
      this.history = grown;
    }
    this.history.set(input, this.filled);
    this.filled += input.length;

    const out = this.scratch(Math.ceil(input.length / this.step) + 2);
    let n = 0;
    const { half, history, fixed } = this;
    while (this.at + half < this.filled) {
      const centre = Math.floor(this.at);
      let sum = 0;
      if (fixed) {
        // A whole-number ratio (48 kHz): every output sample lies on an input sample, with the same taps.
        for (let k = -half + 1; k <= half; k++) sum += fixed[k + half - 1] * history[centre + k];
      } else {
        const frac = this.at - centre;
        let norm = 0;
        for (let k = -half + 1; k <= half; k++) {
          const tap = this.tap(k - frac);
          sum += tap * history[centre + k];
          norm += tap;
        }
        sum /= norm;
      }
      out[n++] = sum;
      this.at += this.step;
    }
    // What no later output needs is dropped.
    const drop = Math.max(0, Math.floor(this.at) - half);
    if (drop > 0) {
      history.copyWithin(0, drop, this.filled);
      this.filled -= drop;
      this.at -= drop;
    }
    return out.subarray(0, n);
  }

  private out = new Float32Array(1024);
  private scratch(size: number): Float32Array {
    if (this.out.length < size) this.out = new Float32Array(size * 2);
    return this.out;
  }
}

/** Opens while there is speech and for a while after: the model does not run on silence. */
export class SpeechGate {
  private quietMs = Infinity;

  constructor(
    private readonly threshold = 0.006,
    private readonly holdMs = 450,
  ) {}

  /** Takes a piece of 16 kHz audio; returns whether the gate is open after it. */
  push(samples: Float32Array): boolean {
    if (samples.length === 0) return this.open;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    if (Math.sqrt(sum / samples.length) >= this.threshold) this.quietMs = 0;
    else this.quietMs += (samples.length / RATE) * 1000;
    return this.open;
  }

  get open(): boolean {
    return this.quietMs < this.holdMs;
  }
}

export interface DueWindow {
  /** The newest `windowMs` of audio, oldest first. The next call reuses it. */
  input: Float32Array;
  /** The count of all samples so far at the end of the window: where it lies in the stream. */
  endSample: number;
}

/** The newest window of the stream, and when the model is due on it. */
export class StreamWindow {
  readonly windowSamples: number;
  readonly hopSamples: number;
  private readonly ring: Float32Array;
  private readonly input: Float32Array;
  private head = 0;
  private total = 0;
  private lastRunAt = 0;

  constructor(tuning: Pick<NeuralTuning, 'windowMs' | 'hopMs'>) {
    this.windowSamples = Math.round((tuning.windowMs / 1000) * RATE);
    this.hopSamples = Math.round((tuning.hopMs / 1000) * RATE);
    this.ring = new Float32Array(this.windowSamples);
    this.input = new Float32Array(this.windowSamples);
  }

  get totalSamples(): number {
    return this.total;
  }

  push(samples: Float32Array): void {
    const { ring } = this;
    for (let i = 0; i < samples.length; i++) {
      ring[this.head] = samples[i];
      this.head = this.head + 1 === ring.length ? 0 : this.head + 1;
    }
    this.total += samples.length;
  }

  /** A hop's worth of audio has come since the model last ran. */
  get due(): boolean {
    return this.total - this.lastRunAt >= this.hopSamples;
  }

  /**
   * The window to run the model on now. Called late (the model was busy, or the gate was shut), it
   * gives the newest audio, not what was missed: the face must not fall further behind.
   */
  take(): DueWindow {
    const { ring, input, head } = this;
    input.set(ring.subarray(head));
    input.set(ring.subarray(0, head), ring.length - head);
    this.lastRunAt = this.total;
    return { input, endSample: this.total };
  }
}

export interface TailSegment {
  /** Where the first kept frame lies in the stream, in samples (the middle of the frame). */
  firstFrameSample: number;
  /** The kept frames, oldest first, `count` times 52 weights 0..1 in the order of the wire. */
  values: Float32Array;
  count: number;
}

/** Which of a window's frames are used: those that end `lookaheadMs` before its end, a hop and the overlap long. */
export function tailRange(frames: number, tuning: NeuralTuning): { first: number; count: number } {
  const perMs = NEURAL_MODEL.fps / 1000;
  const windowFrames = tuning.windowMs * perMs;
  // Frame i is the audio from i to i + 1 frames into the window; its middle is what it is taken for.
  const last = Math.min(frames - 1, Math.floor(windowFrames - tuning.lookaheadMs * perMs - 0.5 + 1e-6));
  const first = Math.max(0, Math.ceil(windowFrames - (tuning.lookaheadMs + tuning.hopMs + tuning.overlapMs) * perMs - 0.5 - 1e-6));
  return { first, count: Math.max(0, last - first + 1) };
}

/**
 * Cuts the frames worth using out of the model's output for a window that ended at `endSample`, and
 * brings them from the model's order into the order of the wire.
 */
export function tailSegment(output: ArrayLike<number>, frames: number, endSample: number, tuning: NeuralTuning): TailSegment {
  const { first, count } = tailRange(frames, tuning);
  const values = new Float32Array(count * ARKIT52_COUNT);
  for (let f = 0; f < count; f++) {
    const from = (first + f) * ARKIT52_COUNT;
    const to = f * ARKIT52_COUNT;
    for (let c = 0; c < ARKIT52_COUNT; c++) {
      const v = Number(output[from + c]);
      values[to + MODEL_TO_ARKIT[c]] = v > 0 ? (v < 1 ? v : 1) : 0;
    }
  }
  const windowStart = endSample - Math.round((tuning.windowMs / 1000) * RATE);
  return { firstFrameSample: windowStart + (first + 0.5) * SAMPLES_PER_FRAME, values, count };
}

/**
 * When a sample of the stream was heard, on the clock of the page. Audio comes in bursts, so the
 * time a piece arrives says little; the earliest arrival seen for its place in the stream does, and
 * the estimate is let drift up slowly so that a clock that runs apart is followed.
 */
export class StreamClock {
  private offsetMs = Infinity;

  constructor(private readonly driftMsPerSecond = 2) {}

  /** `totalSamples` have been heard by `nowMs`. */
  heard(totalSamples: number, nowMs: number, pieceSamples: number): void {
    const seen = nowMs - (totalSamples / RATE) * 1000;
    const drifted = this.offsetMs + (pieceSamples / RATE) * this.driftMsPerSecond;
    this.offsetMs = Math.min(drifted, seen);
  }

  /** The time on the page's clock at which `sample` of the stream was heard. */
  timeOf(sample: number): number {
    return this.offsetMs + (sample / RATE) * 1000;
  }
}
