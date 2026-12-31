import { describe, expect, it } from 'vitest';
import { ARKIT52, ARKIT52_COUNT, ARKIT52_NAMES } from '../../protocol/arkit52.ts';
import { DEFAULT_TUNING, MODEL_BLENDSHAPE_NAMES, MODEL_TO_ARKIT, NEURAL_CHANNELS, NEURAL_MODELS, modelBytes } from './config.ts';
import { Resampler16k, SpeechGate, StreamClock, StreamWindow, tailRange, tailSegment } from './streamWindow.ts';

function sine(rate: number, hz: number, seconds: number, amplitude = 0.5): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds));
  for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / rate);
  return out;
}

/** Feeds `input` in pieces of `piece` samples, as the audio thread does. */
function resample(rate: number, input: Float32Array, piece = 480): Float32Array {
  const resampler = new Resampler16k(rate);
  const out: number[] = [];
  for (let at = 0; at < input.length; at += piece) out.push(...resampler.push(input.subarray(at, at + piece)));
  return Float32Array.from(out);
}

const rms = (samples: Float32Array): number => Math.sqrt(samples.reduce((s, v) => s + v * v, 0) / samples.length);

/** The strength of `hz` in `samples` at 16 kHz, as the amplitude of a sine. */
function amplitudeAt(samples: Float32Array, hz: number): number {
  let re = 0;
  let im = 0;
  for (let i = 0; i < samples.length; i++) {
    re += samples[i] * Math.cos((2 * Math.PI * hz * i) / 16000);
    im += samples[i] * Math.sin((2 * Math.PI * hz * i) / 16000);
  }
  return (2 * Math.hypot(re, im)) / samples.length;
}

describe('the model and the wire', () => {
  it('maps every output of the model to its own wire index, by name', () => {
    expect(MODEL_BLENDSHAPE_NAMES).toHaveLength(ARKIT52_COUNT);
    expect([...MODEL_TO_ARKIT].sort((a, b) => a - b)).toEqual(ARKIT52_NAMES.map((_, i) => i));
    // The model's order is alphabetical: its 24th output is the jaw, which is 17 on the wire.
    expect(MODEL_BLENDSHAPE_NAMES[24]).toBe('jawOpen');
    expect(MODEL_TO_ARKIT[24]).toBe(ARKIT52.jawOpen);
    expect(MODEL_TO_ARKIT[0]).toBe(ARKIT52.browDownLeft);
    expect(MODEL_TO_ARKIT[51]).toBe(ARKIT52.tongueOut);
  });

  it('lets the model move mouth, cheeks, brows and nose, and leaves lids and gaze alone', () => {
    for (const name of ['jawOpen', 'mouthFunnel', 'cheekPuff', 'browInnerUp', 'noseSneerLeft', 'eyeSquintLeft', 'tongueOut'] as const) {
      expect(NEURAL_CHANNELS).toContain(ARKIT52[name]);
    }
    for (const name of ['eyeBlinkLeft', 'eyeBlinkRight', 'eyeLookInLeft', 'eyeLookUpRight', 'eyeWideLeft'] as const) {
      expect(NEURAL_CHANNELS).not.toContain(ARKIT52[name]);
    }
  });

  it('names the two published builds with their sizes', () => {
    expect(modelBytes(NEURAL_MODELS.int8)).toBe(146_453_457);
    expect(modelBytes(NEURAL_MODELS.fp32)).toBe(403_926_113);
    for (const model of Object.values(NEURAL_MODELS)) {
      for (const file of [model.graph, model.weights]) {
        if (!file) continue;
        // Pinned to a revision, never to a branch that can change under the page.
        expect(file.url).toMatch(/^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\//);
        expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });
});

describe('Resampler16k', () => {
  it('brings 48 kHz to a third as many samples and keeps a voice as it was', () => {
    const out = resample(48000, sine(48000, 440, 1));
    expect(Math.abs(out.length - 16000)).toBeLessThanOrEqual(24);
    const steady = out.subarray(1000, 15000);
    expect(amplitudeAt(steady, 440)).toBeCloseTo(0.5, 2);
    expect(rms(steady)).toBeCloseTo(0.5 / Math.SQRT2, 2);
  });

  it('removes what 16 kHz cannot carry instead of folding it into the voice', () => {
    // 11 kHz would come out as 5 kHz if every third sample were taken.
    const out = resample(48000, sine(48000, 11000, 1)).subarray(1000, 15000);
    expect(rms(out)).toBeLessThan(0.01);
  });

  it('takes a rate that is no multiple of 16 kHz', () => {
    const out = resample(44100, sine(44100, 1000, 1), 441);
    expect(Math.abs(out.length - 16000)).toBeLessThanOrEqual(24);
    expect(amplitudeAt(out.subarray(1000, 15000), 1000)).toBeCloseTo(0.5, 2);
  });

  it('gives the same samples however the input is cut into pieces', () => {
    const input = sine(48000, 300, 0.25);
    const whole = resample(48000, input, input.length);
    const pieces = resample(48000, input, 128);
    expect(pieces.length).toBe(whole.length);
    for (let i = 0; i < whole.length; i += 97) expect(pieces[i]).toBeCloseTo(whole[i], 6);
  });
});

describe('SpeechGate', () => {
  it('opens on speech, stays open through a short pause and shuts in silence', () => {
    const gate = new SpeechGate(0.006, 450);
    const quiet = new Float32Array(1600);
    expect(gate.open).toBe(false);
    expect(gate.push(quiet)).toBe(false);
    expect(gate.push(sine(16000, 200, 0.1, 0.1))).toBe(true);
    // 400 ms of silence: a pause between words.
    for (let i = 0; i < 4; i++) expect(gate.push(quiet)).toBe(true);
    expect(gate.push(quiet)).toBe(false);
    expect(gate.push(sine(16000, 200, 0.1, 0.1))).toBe(true);
  });
});

describe('StreamWindow', () => {
  it('is due after every hop of audio and gives the newest window, oldest sample first', () => {
    const stream = new StreamWindow({ windowMs: 1000, hopMs: 100 });
    expect(stream.windowSamples).toBe(16000);
    expect(stream.hopSamples).toBe(1600);
    const ramp = (from: number, n: number): Float32Array => Float32Array.from({ length: n }, (_, i) => from + i);
    stream.push(ramp(0, 1599));
    expect(stream.due).toBe(false);
    stream.push(ramp(1599, 1));
    expect(stream.due).toBe(true);
    const first = stream.take();
    expect(first.endSample).toBe(1600);
    // Not a second of audio yet: silence before it.
    expect(first.input[16000 - 1600 - 1]).toBe(0);
    expect(first.input[16000 - 1600]).toBe(0);
    expect(first.input[16000 - 1599]).toBe(1);
    expect(first.input[15999]).toBe(1599);
    expect(stream.due).toBe(false);

    stream.push(ramp(1600, 20000));
    expect(stream.due).toBe(true);
    const second = stream.take();
    expect(second.endSample).toBe(21600);
    expect(second.input[0]).toBe(5600);
    expect(second.input[15999]).toBe(21599);
  });

  it('does not make up for runs that were missed', () => {
    const stream = new StreamWindow({ windowMs: 1000, hopMs: 100 });
    // The model was busy for half a second: five hops went by.
    stream.push(new Float32Array(8000));
    expect(stream.due).toBe(true);
    stream.take();
    expect(stream.due).toBe(false);
  });
});

describe('the frames worth using', () => {
  it('end a look-ahead before the window does and reach back a hop and the overlap', () => {
    // 30 frames; frame i is the audio from 33.3 i to 33.3 (i + 1) ms.
    expect(tailRange(30, DEFAULT_TUNING)).toEqual({ first: 22, count: 5 });
    expect(tailRange(30, { windowMs: 1000, hopMs: 100, lookaheadMs: 0, overlapMs: 0 })).toEqual({ first: 27, count: 3 });
    expect(tailRange(30, { windowMs: 1000, hopMs: 200, lookaheadMs: 200, overlapMs: 100 })).toEqual({ first: 15, count: 9 });
    expect(tailRange(15, { windowMs: 500, hopMs: 67, lookaheadMs: 100, overlapMs: 67 })).toEqual({ first: 8, count: 4 });
  });

  it('never ask for a frame the model did not give', () => {
    expect(tailRange(2, DEFAULT_TUNING)).toEqual({ first: 22, count: 0 });
    expect(tailRange(30, { windowMs: 1000, hopMs: 2000, lookaheadMs: 0, overlapMs: 0 }).first).toBe(0);
  });

  it('come out in the order of the wire, between 0 and 1, with their place in the stream', () => {
    const frames = 30;
    const output = new Float32Array(frames * ARKIT52_COUNT);
    // Each frame: its number in the jaw, 2 in the first brow, -1 in the tongue.
    for (let f = 0; f < frames; f++) {
      output[f * ARKIT52_COUNT + 24] = f / 100;
      output[f * ARKIT52_COUNT + 0] = 2;
      output[f * ARKIT52_COUNT + 51] = -1;
    }
    const tail = tailSegment(output, frames, 48000, DEFAULT_TUNING);
    expect(tail.count).toBe(5);
    expect(tail.values).toHaveLength(5 * ARKIT52_COUNT);
    for (let f = 0; f < 5; f++) {
      expect(tail.values[f * ARKIT52_COUNT + ARKIT52.jawOpen]).toBeCloseTo((22 + f) / 100, 6);
      expect(tail.values[f * ARKIT52_COUNT + ARKIT52.browDownLeft]).toBe(1);
      expect(tail.values[f * ARKIT52_COUNT + ARKIT52.tongueOut]).toBe(0);
    }
    // The window began at sample 32000; frame 22 is 22.5 frames of 533.3 samples into it.
    expect(tail.firstFrameSample).toBeCloseTo(32000 + 12000, 3);
  });
});

describe('StreamClock', () => {
  it('goes by the earliest arrival, so that audio coming in bursts does not shake the face', () => {
    const clock = new StreamClock(0);
    // 10 ms pieces; the second and third arrive late together.
    clock.heard(160, 1010, 160);
    clock.heard(320, 1035, 160);
    clock.heard(480, 1036, 160);
    clock.heard(640, 1040, 160);
    expect(clock.timeOf(640)).toBeCloseTo(1040, 6);
    expect(clock.timeOf(0)).toBeCloseTo(1000, 6);
  });

  it('follows a clock that runs apart, slowly', () => {
    const clock = new StreamClock(2);
    clock.heard(16000, 2000, 16000);
    expect(clock.timeOf(16000)).toBeCloseTo(2000, 6);
    // Ten seconds on, every piece arrives 15 ms later than the stream says.
    for (let i = 2; i <= 11; i++) clock.heard(16000 * i, 1000 * (i + 1) + 15, 16000);
    expect(clock.timeOf(16000 * 11)).toBeCloseTo(12015, 6);
  });
});
