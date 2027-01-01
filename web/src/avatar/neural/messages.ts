/** What the page and the neural face worker say to each other. */
import type { NeuralBackend, NeuralModel, NeuralTuning } from './config.ts';

export type BackendChoice = 'auto' | NeuralBackend;

export type ToWorker =
  | {
      t: 'start';
      /** The build to run; absent: the one that suits the backend (config.ts `NEURAL_MODELS`). */
      model?: NeuralModel;
      backend: BackendChoice;
      tuning: NeuralTuning;
      /** Where the ONNX runtime's own files are, when not next to the worker's script. */
      wasmBase?: string;
    }
  /** The microphone: the audio worklet's port, and the rate its samples come at. */
  | { t: 'audio'; port: MessagePort; sampleRate: number }
  /** Runs the model `runs` times on `windowMs` of noise and reports how long each took. */
  | { t: 'bench'; id: number; windowMs: number; runs: number }
  | { t: 'stop' };

export interface ReadyInfo {
  backend: NeuralBackend;
  /** Which build of the model runs. */
  model: NeuralModel['id'];
  /** The model was already in the browser. */
  cached: boolean;
  /** Getting the model's bytes: the download, or reading the kept copy. */
  fetchMs: number;
  /** Making the session from the bytes. */
  sessionMs: number;
  /** The first runs, which compile shaders and size buffers. */
  warmupMs: number;
  /** One run on a full window once warm, the median of a few. */
  inferMs: number;
  threads: number;
  /** Why WebGPU was not used, when it was asked for or tried. */
  note: string;
}

export type FromWorker =
  | { t: 'progress'; loaded: number; total: number }
  | ({ t: 'ready' } & ReadyInfo)
  | {
      t: 'segment';
      t0Ms: number;
      stepMs: number;
      count: number;
      values: Float32Array;
      /** How long the model took for this run. */
      inferMs: number;
    }
  | { t: 'bench'; id: number; windowMs: number; ms: number[] }
  | { t: 'error'; message: string };
