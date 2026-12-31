/**
 * The neural face worker: everything that costs time. It takes the microphone from the audio thread,
 * runs the model on the newest second of it every hop, and sends the page the frames worth showing.
 * The page's own thread, which draws the room, only reads what arrived (neuralFaceLayer.ts).
 */
import * as ort from 'onnxruntime-web/webgpu';
import { NEURAL_MODEL, NEURAL_MODELS, type NeuralBackend, type NeuralModel, type NeuralTuning } from './config.ts';
import type { FromWorker, ReadyInfo, ToWorker } from './messages.ts';
import { loadModel, type LoadedModel } from './modelCache.ts';
import { Resampler16k, SpeechGate, StreamClock, StreamWindow, tailSegment } from './streamWindow.ts';

const scope = self as unknown as {
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
  crossOriginIsolated?: boolean;
};

const epochNow = (): number => performance.timeOrigin + performance.now();
const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

let session: ort.InferenceSession | null = null;
let tuning: NeuralTuning | null = null;
let stream: StreamWindow | null = null;
let resampler: Resampler16k | null = null;
let port: MessagePort | null = null;
const clock = new StreamClock();
const gate = new SpeechGate();
let busy = false;
let stopped = false;

async function infer(input: Float32Array): Promise<{ data: Float32Array; frames: number }> {
  const feeds = { [NEURAL_MODEL.input]: new ort.Tensor('float32', input, [1, input.length]) };
  const result = await session!.run(feeds);
  const out = result[NEURAL_MODEL.output];
  return { data: out.data as Float32Array, frames: out.dims[1] };
}

async function timeRuns(windowMs: number, runs: number): Promise<number[]> {
  const input = new Float32Array(Math.round((windowMs / 1000) * NEURAL_MODEL.sampleRate));
  // Noise at the level of speech: silence would let a backend skip work.
  for (let i = 0; i < input.length; i++) input[i] = (Math.random() * 2 - 1) * 0.1;
  const ms: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await infer(input);
    ms.push(performance.now() - t0);
  }
  return ms;
}

interface Opened {
  fetchMs: number;
  cached: boolean;
  sessionMs: number;
  warmupMs: number;
  inferMs: number;
}

/** Gets `model` and makes a session of it on `backend`; `session` is the new one after it. */
async function open(model: NeuralModel, backend: NeuralBackend): Promise<Opened> {
  const fetchT0 = performance.now();
  const files: LoadedModel = await loadModel(model, (loaded, total) => scope.postMessage({ t: 'progress', loaded, total }));
  const fetchMs = performance.now() - fetchT0;
  const t0 = performance.now();
  session = await ort.InferenceSession.create(files.graph, {
    executionProviders: [backend],
    graphOptimizationLevel: 'all',
    ...(model.weights && files.weights ? { externalData: [{ path: model.weights.path, data: files.weights }] } : {}),
  });
  const sessionMs = performance.now() - t0;
  const warm = await timeRuns(tuning!.windowMs, 2);
  const steady = await timeRuns(tuning!.windowMs, 5);
  return { fetchMs, cached: files.cached, sessionMs, warmupMs: warm[0] + warm[1], inferMs: median(steady) };
}

async function hasWebGpu(): Promise<string> {
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  if (!gpu) return 'this browser has no WebGPU';
  try {
    return (await gpu.requestAdapter()) ? '' : 'WebGPU found no graphics adapter';
  } catch (err) {
    return `WebGPU is not usable: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function start(message: Extract<ToWorker, { t: 'start' }>): Promise<void> {
  tuning = message.tuning;
  if (message.wasmBase) ort.env.wasm.wasmPaths = message.wasmBase;
  // Threads need a cross-origin isolated page, which a page on GitHub Pages is not.
  const threads = scope.crossOriginIsolated ? Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 2) / 2))) : 1;
  ort.env.wasm.numThreads = threads;

  // The float build for the graphics card, the 8-bit one for the processor: each is slow on the other.
  const forGpu = message.model ?? NEURAL_MODELS.fp32;
  const forCpu = message.model ?? NEURAL_MODELS.int8;
  let note = '';
  let backend: NeuralBackend = 'webgpu';
  let model = forGpu;
  let opened: Opened | null = null;
  if (message.backend !== 'wasm') {
    note = await hasWebGpu();
    if (!note) {
      try {
        opened = await open(forGpu, 'webgpu');
      } catch (err) {
        note = `WebGPU could not run the model: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    // Without WebGPU there is nothing worth downloading: measured on one thread, which is all a page
    // that is not cross-origin isolated gets, the processor takes 0.3 to 0.6 s for a step
    // (docs/research/07-avatar-v2-performance.md). Only a benchmark asks for 'wasm' by name.
    if (note) throw new Error(note);
  }
  if (!opened) {
    backend = 'wasm';
    model = forCpu;
    opened = await open(forCpu, 'wasm');
  }

  stream = new StreamWindow(tuning);
  const info: ReadyInfo = { backend, model: model.id, threads: backend === 'wasm' ? threads : 0, note, ...opened };
  scope.postMessage({ t: 'ready', ...info });
}

async function run(): Promise<void> {
  if (busy || stopped || !session || !stream || !tuning) return;
  busy = true;
  try {
    while (!stopped && stream.due && gate.open) {
      const { input, endSample } = stream.take();
      const t0 = performance.now();
      const { data, frames } = await infer(input);
      const inferMs = performance.now() - t0;
      const tail = tailSegment(data, frames, endSample, tuning);
      if (tail.count > 0) {
        scope.postMessage(
          { t: 'segment', t0Ms: clock.timeOf(tail.firstFrameSample), stepMs: 1000 / NEURAL_MODEL.fps, count: tail.count, values: tail.values, inferMs },
          [tail.values.buffer],
        );
      }
    }
  } catch (err) {
    stopped = true;
    scope.postMessage({ t: 'error', message: err instanceof Error ? err.message : String(err) });
  } finally {
    busy = false;
  }
}

function heard(piece: Float32Array): void {
  if (!resampler || !stream) return;
  const samples = resampler.push(piece);
  if (samples.length === 0) return;
  stream.push(samples);
  clock.heard(stream.totalSamples, epochNow(), samples.length);
  if (gate.push(samples) && stream.due) void run();
}

scope.onmessage = (event) => {
  const message = event.data;
  switch (message.t) {
    case 'start':
      start(message).catch((err: unknown) => scope.postMessage({ t: 'error', message: err instanceof Error ? err.message : String(err) }));
      return;
    case 'audio':
      port?.close();
      port = message.port;
      resampler = new Resampler16k(message.sampleRate);
      port.onmessage = (piece: MessageEvent<Float32Array>) => heard(piece.data);
      return;
    case 'bench':
      timeRuns(message.windowMs, message.runs).then(
        (ms) => scope.postMessage({ t: 'bench', id: message.id, windowMs: message.windowMs, ms }),
        (err: unknown) => scope.postMessage({ t: 'error', message: err instanceof Error ? err.message : String(err) }),
      );
      return;
    default:
      stopped = true;
      port?.close();
      port = null;
      void session?.release();
      session = null;
  }
};
