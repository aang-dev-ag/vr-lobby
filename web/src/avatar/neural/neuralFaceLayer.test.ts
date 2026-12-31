import { describe, expect, it, vi } from 'vitest';
import { ARKIT52, ARKIT52_COUNT } from '../../protocol/arkit52.ts';
import { createNeutralFaceFrame } from '../types.ts';
import { DEFAULT_TUNING, MAX_PLAYOUT_DELAY_MS } from './config.ts';
import type { FromWorker, ReadyInfo, ToWorker } from './messages.ts';
import { NeuralFaceLayer, type WorkerLike } from './neuralFaceLayer.ts';

const READY: ReadyInfo = { backend: 'webgpu', model: 'fp32', cached: true, fetchMs: 1, sessionMs: 1, warmupMs: 1, inferMs: 25, threads: 0, note: '' };

class FakeWorker implements WorkerLike {
  sent: ToWorker[] = [];
  terminated = false;
  onmessage: ((event: MessageEvent<FromWorker>) => void) | null = null;
  postMessage(message: ToWorker): void {
    this.sent.push(message);
  }
  terminate(): void {
    this.terminated = true;
  }
  say(message: FromWorker): void {
    this.onmessage?.({ data: message } as MessageEvent<FromWorker>);
  }
}

/** A layer on a clock the test turns. `performance.timeOrigin` is taken as zero. */
function setup() {
  const worker = new FakeWorker();
  let now = 10_000;
  vi.spyOn(performance, 'timeOrigin', 'get').mockReturnValue(0);
  const layer = new NeuralFaceLayer({ worker: () => worker, now: () => now });
  /** A run of `count` frames, the last said `lagMs` before it arrives now, every weight `value`. */
  const run = (value: number, lagMs = 130, count = 5): void => {
    const stepMs = 1000 / 30;
    worker.say({ t: 'segment', t0Ms: now - lagMs - (count - 1) * stepMs, stepMs, count, values: new Float32Array(count * ARKIT52_COUNT).fill(value), inferMs: 25 });
  };
  /** Frames of 10 ms for `ms`, with a run every hop when `feed` gives a value. Returns the last face. */
  const play = (ms: number, feed: (() => number) | null, face = () => createNeutralFaceFrame(0)) => {
    let frame = face();
    for (let t = 0; t < ms; t += 10) {
      now += 10;
      if (feed && (now / 10) % 10 === 0) run(feed());
      frame = face();
      layer.apply(frame, 10, now);
    }
    return frame;
  };
  return { worker, layer, run, play };
}

describe('NeuralFaceLayer', () => {
  it('asks the worker to start, and leaves the face alone while the model loads', () => {
    const { worker, layer, play } = setup();
    expect(worker.sent[0]).toMatchObject({ t: 'start', backend: 'auto', tuning: DEFAULT_TUNING });
    expect(layer.status.state).toBe('loading');
    worker.say({ t: 'progress', loaded: 101, total: 404 });
    expect(layer.status.progress).toBeCloseTo(0.25);
    const frame = play(500, null);
    expect(Array.from(frame.arkit52)).toEqual(new Array(ARKIT52_COUNT).fill(0));
    expect(layer.status.mix).toBe(0);
    layer.dispose();
  });

  it('fades the model in over the v1 face once runs arrive, mouth and brows only', () => {
    const { worker, layer, play } = setup();
    worker.say({ t: 'ready', ...READY });
    expect(layer.status.state).toBe('running');
    const v1 = () => {
      const frame = createNeutralFaceFrame(0);
      frame.arkit52[ARKIT52.jawOpen] = 40;
      frame.arkit52[ARKIT52.eyeBlinkLeft] = 255;
      frame.arkit52[ARKIT52.eyeLookInLeft] = 9;
      return frame;
    };
    const frame = play(1500, () => 0.5, v1);
    expect(layer.status.mix).toBeGreaterThan(0.98);
    expect(frame.arkit52[ARKIT52.jawOpen]).toBeGreaterThanOrEqual(126);
    expect(frame.arkit52[ARKIT52.jawOpen]).toBeLessThanOrEqual(128);
    expect(frame.arkit52[ARKIT52.browInnerUp]).toBeGreaterThanOrEqual(126);
    expect(frame.arkit52[ARKIT52.cheekPuff]).toBeGreaterThanOrEqual(126);
    // The blink and the gaze are the procedural layer's.
    expect(frame.arkit52[ARKIT52.eyeBlinkLeft]).toBe(255);
    expect(frame.arkit52[ARKIT52.eyeBlinkRight]).toBe(0);
    expect(frame.arkit52[ARKIT52.eyeLookInLeft]).toBe(9);
    // 130 ms of look-ahead and model, a hop and the margin.
    expect(layer.status.delayMs).toBeGreaterThan(230);
    expect(layer.status.delayMs).toBeLessThan(260);
    layer.dispose();
  });

  it('hands back to the v1 face without a jump when the runs stop, and takes over again', () => {
    const { worker, layer, play } = setup();
    worker.say({ t: 'ready', ...READY });
    play(1500, () => 0.8);
    // Silence: the model does not run. Frame by frame the jaw goes from the model's to the v1 face's.
    let last = 204;
    let biggest = 0;
    const jaws: number[] = [];
    for (let i = 0; i < 80; i++) {
      const frame = play(10, null);
      const jaw = frame.arkit52[ARKIT52.jawOpen];
      biggest = Math.max(biggest, Math.abs(jaw - last));
      last = jaw;
      jaws.push(jaw);
    }
    // The mix falls with a time constant of 70 ms: at most an eighth of the way in a frame of 10 ms.
    expect(biggest).toBeLessThan(30);
    expect(last).toBe(0);
    expect(layer.status.mix).toBe(0);
    // It was still the model's face for the time the timeline had frames for.
    expect(jaws[10]).toBeGreaterThan(190);
    play(600, () => 0.8);
    expect(layer.status.mix).toBeGreaterThan(0.9);
    layer.dispose();
  });

  it('stays with the v1 face when the model is too slow to be worth showing', () => {
    const { worker, layer, run, play } = setup();
    worker.say({ t: 'ready', ...READY });
    // Every run arrives half a second after its last frame was said.
    for (let i = 0; i < 10; i++) {
      run(0.9, 500);
      play(100, null);
    }
    expect(layer.status.delayMs).toBeGreaterThan(MAX_PLAYOUT_DELAY_MS);
    expect(layer.status.mix).toBe(0);
    layer.dispose();
  });

  it('carries on with the v1 face when the worker fails', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { worker, layer, play } = setup();
    worker.say({ t: 'ready', ...READY });
    play(1000, () => 0.5);
    worker.say({ t: 'error', message: 'the graphics card was lost' });
    expect(layer.status.state).toBe('failed');
    expect(layer.status.error).toBe('the graphics card was lost');
    const frame = play(800, () => 0.5);
    expect(layer.status.mix).toBe(0);
    expect(frame.arkit52[ARKIT52.jawOpen]).toBe(0);
    layer.dispose();
    warn.mockRestore();
  });

  it('stops the worker when disposed, and listens to it no more', () => {
    const { worker, layer } = setup();
    layer.dispose();
    expect(worker.sent.at(-1)).toEqual({ t: 'stop' });
    expect(worker.terminated).toBe(true);
    worker.say({ t: 'ready', ...READY });
    expect(layer.status.state).toBe('stopped');
  });
});
