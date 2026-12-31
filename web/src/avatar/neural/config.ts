/**
 * The neural face model and how it is run as a stream (docs/research/07-avatar-v2-performance.md).
 *
 * The model: `LAM_Audio2Expression` fused with wav2vec 2.0 into one ONNX graph (Apache 2.0). It takes
 * 16 kHz mono speech of any length and gives 30 frames a second of 52 ARKit weights. It is not in this
 * repository: the page downloads it once, when the player turns the face on, and keeps it in the browser.
 */
import { ARKIT52, type ARKit52Name } from '../../protocol/arkit52.ts';

/** A file of a model: where it is published, and what it must be. */
export interface ModelFile {
  url: string;
  bytes: number;
  /** Empty: not checked and not kept in the browser (a copy given to a benchmark). */
  sha256: string;
  /** The name it is kept under in the browser; a new revision gets a new name. */
  cacheName: string;
}

export interface NeuralModel {
  id: 'fp32' | 'int8';
  graph: ModelFile;
  /** The weights, where they are a file of their own: `path` is the name the graph asks for them by. */
  weights?: ModelFile & { path: string };
}

/**
 * The two published builds of the model, pinned to a revision so that the files are those that were
 * measured (docs/research/07-avatar-v2-performance.md):
 *
 *  - `fp32`: the float model (https://huggingface.co/myned-ai/wav2arkit_cpu), 404 MB. The only one a
 *    graphics card runs fast: 8-bit operators have no WebGPU implementation.
 *  - `int8`: the same quantized to 8 bits (https://huggingface.co/enconvo/avatar-lipsync-1-onnx),
 *    146 MB, for the processor.
 */
export const NEURAL_MODELS: Readonly<Record<NeuralModel['id'], NeuralModel>> = {
  fp32: {
    id: 'fp32',
    graph: {
      url: 'https://huggingface.co/myned-ai/wav2arkit_cpu/resolve/48b7d27a147d4dfcce4c8225b11209ce4cd76e05/wav2arkit_cpu.onnx',
      bytes: 1_862_753,
      sha256: 'cdecbfad3915dd20b2f0718942d0b8894b2ee11edcc5a9a9da45d29a46af2ed9',
      cacheName: 'wav2arkit-48b7d27a.onnx',
    },
    weights: {
      path: 'wav2arkit_cpu.onnx.data',
      url: 'https://huggingface.co/myned-ai/wav2arkit_cpu/resolve/48b7d27a147d4dfcce4c8225b11209ce4cd76e05/wav2arkit_cpu.onnx.data',
      bytes: 402_063_360,
      sha256: 'c0f0364673c6e50be126b193e2b56809c16ac6bee4805aea9b8251ce53429bf8',
      cacheName: 'wav2arkit-48b7d27a.onnx.data',
    },
  },
  int8: {
    id: 'int8',
    graph: {
      url: 'https://huggingface.co/enconvo/avatar-lipsync-1-onnx/resolve/5a277a84d2662f541145327e05bbb486150367f6/lam-int8.onnx',
      bytes: 146_453_457,
      sha256: '45d9a0e29c3a77bc76c15dfbb42e182aa63dc5aaa7761e2e58144b9c26e15ecf',
      cacheName: 'lam-int8-5a277a84.onnx',
    },
  },
};

/** What both builds take and give. */
export const NEURAL_MODEL = {
  input: 'audio_waveform',
  output: 'blendshapes',
  sampleRate: 16_000,
  fps: 30,
} as const;

export const modelBytes = (model: NeuralModel): number => model.graph.bytes + (model.weights?.bytes ?? 0);

/** The order of the model's 52 outputs (its `config.json`): alphabetical, not the order of the wire. */
export const MODEL_BLENDSHAPE_NAMES: readonly ARKit52Name[] = [
  'browDownLeft', 'browDownRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight',
  'cheekPuff', 'cheekSquintLeft', 'cheekSquintRight',
  'eyeBlinkLeft', 'eyeBlinkRight', 'eyeLookDownLeft', 'eyeLookDownRight',
  'eyeLookInLeft', 'eyeLookInRight', 'eyeLookOutLeft', 'eyeLookOutRight',
  'eyeLookUpLeft', 'eyeLookUpRight', 'eyeSquintLeft', 'eyeSquintRight',
  'eyeWideLeft', 'eyeWideRight',
  'jawForward', 'jawLeft', 'jawOpen', 'jawRight',
  'mouthClose', 'mouthDimpleLeft', 'mouthDimpleRight', 'mouthFrownLeft', 'mouthFrownRight',
  'mouthFunnel', 'mouthLeft', 'mouthLowerDownLeft', 'mouthLowerDownRight',
  'mouthPressLeft', 'mouthPressRight', 'mouthPucker', 'mouthRight',
  'mouthRollLower', 'mouthRollUpper', 'mouthShrugLower', 'mouthShrugUpper',
  'mouthSmileLeft', 'mouthSmileRight', 'mouthStretchLeft', 'mouthStretchRight',
  'mouthUpperUpLeft', 'mouthUpperUpRight',
  'noseSneerLeft', 'noseSneerRight', 'tongueOut',
];

/** For each output of the model, the wire index (protocol/arkit52.ts) it is. */
export const MODEL_TO_ARKIT: readonly number[] = MODEL_BLENDSHAPE_NAMES.map((name) => ARKIT52[name]);

/**
 * What of a face the model moves: jaw, mouth, cheeks, nose, brows, the squint that goes with a smile
 * and the tongue. Blinks, wide eyes and where the eyes look stay with the procedural layer.
 */
export const NEURAL_CHANNELS: readonly number[] = MODEL_BLENDSHAPE_NAMES.filter(
  (name) => !name.startsWith('eyeBlink') && !name.startsWith('eyeLook') && !name.startsWith('eyeWide'),
).map((name) => ARKIT52[name]);

export type NeuralBackend = 'webgpu' | 'wasm';

export interface NeuralTuning {
  /** How much audio the model is given each time. */
  windowMs: number;
  /** How often it runs. A whole number of its frames (33.3 ms) keeps successive runs aligned. */
  hopMs: number;
  /**
   * How far behind the newest audio the frames that are used end. The model's last frames are poor
   * (it has not heard what follows): against the middle of a 2 s window they correlate 0.65 with no
   * look-ahead, 0.92 with 100 ms and 0.96 with 200 ms (measured 2026-12-31).
   */
  lookaheadMs: number;
  /** How much of the previous run's frames each run redoes; the two are faded into each other there. */
  overlapMs: number;
}

export const DEFAULT_TUNING: NeuralTuning = { windowMs: 1000, hopMs: 100, lookaheadMs: 100, overlapMs: 67 };

/** Past this the mouth trails the voice too visibly, and the v1 driver takes over. */
export const MAX_PLAYOUT_DELAY_MS = 420;
