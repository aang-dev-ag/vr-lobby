/**
 * What the player says to their agent, as the bridge takes it: 16 kHz mono. Free of the DOM.
 */
export const CLIP_RATE = 16_000;
/** Shorter than this is a slip of the finger. */
export const CLIP_MIN_SEC = 0.25;

/** RMS (0..1, about -50 dB) that a tenth of a second has to reach for the clip to hold any speech. */
const SILENCE_RMS = 0.003;
const ZERO_CROSSINGS = 16;
/** Kernels are kept per phase; the rates in use have one (48 kHz) or 160 (44.1 kHz). */
const PHASES = 512;
/** Passband edge, as a part of what the lower rate can carry. The rest is the filter's slope. */
const ROLL_OFF = 0.92;

/**
 * Changes the sample rate of a stream that arrives in pieces: a windowed sinc, which also filters out
 * what the lower rate cannot carry. Working per piece spreads the cost over the recording, so that
 * letting go of the button costs no frame.
 */
export class StreamResampler {
  private readonly ratio: number;
  private readonly cutoff: number;
  private readonly half: number;
  private readonly kernels = new Map<number, Float32Array>();
  /** Input still needed, starting with `half` zeros so that the first output is centred on the first input. */
  private input: Float32Array;
  /** Position in `input` of the next output sample. */
  private next: number;

  constructor(inRate: number, outRate = CLIP_RATE) {
    this.ratio = inRate / outRate;
    this.cutoff = (Math.min(1, 1 / this.ratio) * ROLL_OFF) / 2;
    this.half = Math.ceil((ZERO_CROSSINGS * Math.max(1, this.ratio)) / 2);
    this.input = new Float32Array(this.half);
    this.next = this.half;
  }

  push(samples: Float32Array): Float32Array {
    const joined = new Float32Array(this.input.length + samples.length);
    joined.set(this.input);
    joined.set(samples, this.input.length);

    const last = joined.length - this.half - 1;
    const count = this.next > last ? 0 : Math.floor((last - this.next) / this.ratio) + 1;
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const at = this.next + i * this.ratio;
      let whole = Math.floor(at);
      let phase = Math.round((at - whole) * PHASES);
      if (phase === PHASES) {
        whole++;
        phase = 0;
      }
      const kernel = this.kernel(phase);
      const from = whole - this.half + 1;
      let sum = 0;
      for (let k = 0; k < kernel.length; k++) sum += joined[from + k] * kernel[k];
      out[i] = sum;
    }

    const next = this.next + count * this.ratio;
    const drop = Math.max(0, Math.min(joined.length, Math.floor(next) - this.half));
    this.input = joined.slice(drop);
    this.next = next - drop;
    return out;
  }

  /** The rest, once nothing more comes. */
  flush(): Float32Array {
    return this.push(new Float32Array(this.half));
  }

  /** Weights for the inputs from `half - 1` before to `half` after an output `phase / PHASES` past an input. */
  private kernel(phase: number): Float32Array {
    let kernel = this.kernels.get(phase);
    if (kernel) return kernel;
    const { half, cutoff } = this;
    kernel = new Float32Array(half * 2);
    let sum = 0;
    for (let k = 0; k < kernel.length; k++) {
      const x = k - half + 1 - phase / PHASES;
      const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
      const window = Math.abs(x) >= half ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * x) / half);
      kernel[k] = sinc * window;
      sum += kernel[k];
    }
    for (let k = 0; k < kernel.length; k++) kernel[k] /= sum;
    this.kernels.set(phase, kernel);
    return kernel;
  }
}

/** Nothing in it is loud enough to be speech: a muted headset microphone, or nobody spoke. */
export function isSilent(samples: Float32Array, rate = CLIP_RATE): boolean {
  const step = Math.max(1, Math.round(rate / 10));
  for (let from = 0; from < samples.length; from += step) {
    const to = Math.min(samples.length, from + step);
    let sum = 0;
    for (let i = from; i < to; i++) sum += samples[i] * samples[i];
    if (Math.sqrt(sum / (to - from)) >= SILENCE_RMS) return false;
  }
  return true;
}
