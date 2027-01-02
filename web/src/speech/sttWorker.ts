/**
 * The sound work of speech, off the render thread: resampling to 24 kHz, WAV and base64, and the
 * search for a pause to cut at. The helpers are pure; in a worker, `onmessage` serves `DspRequest`s.
 */
import { concatBytes, toBase64 } from '../shared/bytes.ts';
import { wrapWav } from './sounds.ts';

export const INPUT_RATE = 16_000;
export const REALTIME_RATE = 24_000;
/** RMS (of full scale 1.0, about -44 dB) under which a stretch counts as a pause. */
const PAUSE_RMS = 0.006;
const PAUSE_SAMPLES = (INPUT_RATE * 3) / 10;

/** Changes the sample rate of a stream that arrives in pieces, by straight lines between samples. */
export class LinearResampler {
  private readonly step: number;
  /** Where the next output sample is, counted from `previous`. */
  private at = 0;
  private previous: number | null = null;

  constructor(from = INPUT_RATE, to = REALTIME_RATE) {
    this.step = from / to;
  }

  push(input: Int16Array): Int16Array<ArrayBuffer> {
    if (input.length === 0) return new Int16Array(0);
    const lead = this.previous === null ? 0 : 1;
    const count = input.length + lead;
    const sample = (i: number): number => (i < lead ? (this.previous ?? 0) : (input[i - lead] ?? 0));
    const out: number[] = [];
    while (this.at <= count - 1) {
      const i = Math.floor(this.at);
      const part = this.at - i;
      out.push(part === 0 ? sample(i) : Math.round(sample(i) + (sample(i + 1) - sample(i)) * part));
      this.at += this.step;
    }
    this.previous = sample(count - 1);
    this.at -= count - 1;
    return Int16Array.from(out);
  }
}

export function pcmBytes(samples: Int16Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i] ?? 0, true);
  return out;
}

export function encodeWav(samples: Int16Array, rate = INPUT_RATE): Uint8Array<ArrayBuffer> {
  return wrapWav(rate, 2, 1, pcmBytes(samples));
}

export function rms(samples: Int16Array, from = 0, to = samples.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) {
    const v = (samples[i] ?? 0) / 32768;
    sum += v * v;
  }
  return to > from ? Math.sqrt(sum / (to - from)) : 0;
}

/** True when the last 300 ms hold no speech. */
export function endsInPause(samples: Int16Array): boolean {
  return samples.length >= PAUSE_SAMPLES && rms(samples, samples.length - PAUSE_SAMPLES) < PAUSE_RMS;
}

/**
 * Where to cut between words, somewhere from `from` to `to`: the middle of the last pause there.
 * Without one, and with `forced`, the quietest spot in the later half.
 */
export function cutPoint(samples: Int16Array, from: number, to: number, forced: boolean): number | null {
  const end = Math.min(to, samples.length);
  const window = INPUT_RATE / 5;
  const step = window / 4;
  let quietest: { loud: number; at: number } | null = null;
  for (let start = end - window; start >= from; start -= step) {
    const loud = rms(samples, start, start + window);
    const middle = start + window / 2;
    if (loud < PAUSE_RMS) return middle;
    if (start >= (from + end) / 2 && (!quietest || loud < quietest.loud)) quietest = { loud, at: middle };
  }
  return forced && quietest ? quietest.at : null;
}

/** A `multipart/form-data` body of the fields and then the file. */
export function multipartBody(fields: ReadonlyArray<readonly [string, string]>, wav: Uint8Array, boundary: string): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const text = fields
    .map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value.replace(/[\r\n]+/g, ' ')}\r\n`)
    .join('');
  const head = `${text}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n`;
  return concatBytes([encoder.encode(head), wav, encoder.encode(`\r\n--${boundary}--\r\n`)]);
}

export type DspRequest =
  /** 16 kHz samples as base64 PCM16 at 24 kHz. `stream` keeps the resampler between pieces. */
  | { op: 'append'; stream: string; samples: Int16Array }
  | { op: 'drop'; stream: string }
  | { op: 'wav'; samples: Int16Array }
  | { op: 'multipart'; samples: Int16Array; fields: Array<[string, string]>; boundary: string }
  | { op: 'wrap'; rate: number; width: number; channels: number; chunks: Uint8Array[] }
  | { op: 'cut'; samples: Int16Array; from: number; to: number; forced: boolean };

export interface DspResults {
  append: string;
  drop: null;
  wav: string;
  multipart: string;
  wrap: string;
  cut: number | null;
}

export function createDspHandler(): (request: DspRequest) => DspResults[DspRequest['op']] {
  const resamplers = new Map<string, LinearResampler>();
  return (request) => {
    switch (request.op) {
      case 'append': {
        let resampler = resamplers.get(request.stream);
        if (!resampler) resamplers.set(request.stream, (resampler = new LinearResampler()));
        return toBase64(pcmBytes(resampler.push(request.samples)));
      }
      case 'drop':
        resamplers.delete(request.stream);
        return null;
      case 'wav':
        return toBase64(encodeWav(request.samples));
      case 'multipart':
        return toBase64(multipartBody(request.fields, encodeWav(request.samples), request.boundary));
      case 'wrap':
        return toBase64(wrapWav(request.rate, request.width, request.channels, concatBytes(request.chunks)));
      case 'cut':
        return cutPoint(request.samples, request.from, request.to, request.forced);
    }
  };
}

interface WorkerScope {
  onmessage: ((ev: { data: { id: number; request: DspRequest } }) => void) | null;
  postMessage(message: unknown): void;
}

// Only in a worker: the page and the tests import the helpers.
if ('WorkerGlobalScope' in globalThis) {
  const scope = globalThis as unknown as WorkerScope;
  const handle = createDspHandler();
  scope.onmessage = ({ data }) => {
    try {
      scope.postMessage({ id: data.id, result: handle(data.request) });
    } catch (err) {
      scope.postMessage({ id: data.id, error: String(err) });
    }
  };
}
