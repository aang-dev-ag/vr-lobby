/**
 * The page of the v2 avatar benchmark (scripts/bench-avatar.mjs drives it and docs/research/07 has
 * what it measured). It runs the real driver, worker and renderers, not copies of them:
 *
 *  - `inference`: the model alone, in its worker: load, warm-up, and a run on windows of several lengths;
 *  - `stream`: the whole face driver on speech played into it, with or without the room being drawn:
 *    the cost of a frame on the page's thread, how late the mouth is, and what drawing loses to the model;
 *  - `render`: one or two avatars, simple or realistic, as two eyes of a headset: draw calls,
 *    triangles, and the time of a frame on the processor and on the graphics card.
 */
import * as THREE from 'three';
import { setAvatarSettings } from '../avatar/avatarSettings.ts';
import { HeadAudioFaceDriver } from '../avatar/headAudioDriver.ts';
import { DEFAULT_TUNING, NEURAL_MODELS, type NeuralModel, type NeuralTuning } from '../avatar/neural/config.ts';
import type { BackendChoice, FromWorker, ReadyInfo, ToWorker } from '../avatar/neural/messages.ts';
import { SwitchingAvatarRenderer } from '../avatar/switchingAvatarRenderer.ts';
import { SwitchingFaceDriver } from '../avatar/switchingFaceDriver.ts';
import { createNeutralFaceFrame, type FaceDriver, type FaceFrame } from '../avatar/types.ts';
import { ARKIT52 } from '../protocol/arkit52.ts';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const nextFrame = (): Promise<number> => new Promise((resolve) => requestAnimationFrame(resolve));

function summary(values: number[]): { n: number; mean: number; p50: number; p90: number; p99: number; max: number } {
  if (values.length === 0) return { n: 0, mean: 0, p50: 0, p90: 0, p99: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  const round = (v: number): number => Math.round(v * 1000) / 1000;
  return { n: sorted.length, mean: round(values.reduce((a, b) => a + b, 0) / values.length), p50: round(at(0.5)), p90: round(at(0.9)), p99: round(at(0.99)), max: round(sorted[sorted.length - 1]) };
}

// --- The model alone ---

interface InferenceOptions {
  backend: BackendChoice;
  /** A published build by name, or `model`: a copy from elsewhere. Neither: the build made for the backend. */
  build?: NeuralModel['id'];
  model?: NeuralModel;
  windowsMs?: number[];
  runs?: number;
}

async function inference(options: InferenceOptions) {
  const worker = new Worker(new URL('../avatar/neural/neuralFaceWorker.ts', import.meta.url), { type: 'module' });
  const send = (message: ToWorker): void => worker.postMessage(message);
  let progress = 0;
  const waitFor = <T extends FromWorker['t']>(kind: T): Promise<Extract<FromWorker, { t: T }>> =>
    new Promise((resolve, reject) => {
      const listen = (event: MessageEvent<FromWorker>): void => {
        if (event.data.t === 'progress') progress = event.data.loaded;
        if (event.data.t === 'error') {
          worker.removeEventListener('message', listen);
          reject(new Error(event.data.message));
        } else if (event.data.t === kind) {
          worker.removeEventListener('message', listen);
          resolve(event.data as Extract<FromWorker, { t: T }>);
        }
      };
      worker.addEventListener('message', listen);
    });
  try {
    const t0 = performance.now();
    const model = options.model ?? (options.build ? NEURAL_MODELS[options.build] : undefined);
    send({ t: 'start', ...(model ? { model } : {}), backend: options.backend, tuning: DEFAULT_TUNING });
    const { t: _t, ...ready } = await waitFor('ready');
    const totalMs = performance.now() - t0;
    const windows = [];
    let id = 0;
    for (const windowMs of options.windowsMs ?? [500, 750, 1000, 1500, 2000]) {
      send({ t: 'bench', id: ++id, windowMs, runs: 3 });
      await waitFor('bench');
      send({ t: 'bench', id: ++id, windowMs, runs: options.runs ?? 20 });
      const result = await waitFor('bench');
      windows.push({ windowMs, ...summary(result.ms) });
    }
    return { ready: ready as ReadyInfo, totalMs, downloadedBytes: progress, windows, crossOriginIsolated: self.crossOriginIsolated };
  } finally {
    send({ t: 'stop' });
    worker.terminate();
  }
}

// --- The scene the avatars are drawn in ---

interface Stage {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  /** Draws both eyes; returns the time the calls took on the page's thread. */
  draw(): number;
  /** The graphics card's time for the frames drawn since the last call, each in ms; empty when it cannot be measured. */
  gpuTimes(): number[];
  dispose(): void;
}

function makeStage(eyePx: number): Stage {
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  const canvas = renderer.domElement;
  document.body.append(canvas);
  renderer.setPixelRatio(1);
  renderer.setSize(1024, 512);
  renderer.info.autoReset = false;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b1524);
  // The room's own lights (scene/lobbyScene.ts).
  scene.add(new THREE.HemisphereLight(0xaad5f5, 0x0b1524, 1.05));
  const key = new THREE.DirectionalLight(0xeef6ff, 0.95);
  key.position.set(1.5, 3, 2);
  scene.add(key);
  // Two eyes side by side in one buffer with 4x MSAA, as a headset's frame is.
  const target = new THREE.WebGLRenderTarget(eyePx * 2, eyePx, { samples: 4, depthBuffer: true });
  const eyes = [-0.032, 0.032].map((x) => {
    const camera = new THREE.PerspectiveCamera(100, 1, 0.05, 50);
    camera.position.set(x, 1.5, 1.2);
    camera.lookAt(x, 1.46, 0);
    return camera;
  });
  const preview = new THREE.PerspectiveCamera(24, 2, 0.05, 50);
  preview.position.set(0, 1.46, 1.15);
  preview.lookAt(0, 1.43, 0);

  const gl = renderer.getContext() as WebGL2RenderingContext;
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2') as { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  const pending: WebGLQuery[] = [];
  const done: number[] = [];

  return {
    renderer,
    scene,
    draw() {
      const t0 = performance.now();
      renderer.info.reset();
      const query = timer ? gl.createQuery() : null;
      if (timer && query) gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
      renderer.setRenderTarget(target);
      renderer.clear();
      for (let i = 0; i < 2; i++) {
        target.viewport.set(i * eyePx, 0, eyePx, eyePx);
        target.scissor.set(i * eyePx, 0, eyePx, eyePx);
        target.scissorTest = true;
        renderer.setRenderTarget(target);
        renderer.render(scene, eyes[i]);
      }
      if (timer && query) {
        gl.endQuery(timer.TIME_ELAPSED_EXT);
        pending.push(query);
      }
      const ms = performance.now() - t0;
      // A small picture on the page, outside the timing: so that it can be looked at.
      const calls = renderer.info.render.calls;
      const triangles = renderer.info.render.triangles;
      renderer.setRenderTarget(null);
      renderer.render(scene, preview);
      renderer.info.render.calls = calls;
      renderer.info.render.triangles = triangles;
      return ms;
    },
    gpuTimes() {
      if (!timer) return [];
      const disjoint = gl.getParameter(timer.GPU_DISJOINT_EXT) as boolean;
      while (pending.length > 0 && (gl.getQueryParameter(pending[0], gl.QUERY_RESULT_AVAILABLE) as boolean)) {
        const query = pending.shift()!;
        if (!disjoint) done.push((gl.getQueryParameter(query, gl.QUERY_RESULT) as number) / 1e6);
        gl.deleteQuery(query);
      }
      return done.splice(0);
    },
    dispose() {
      target.dispose();
      renderer.dispose();
      canvas.remove();
    },
  };
}

/** A face that talks without a microphone: every shape goes through its range, the jaw fastest. */
function actedFace(face: FaceFrame, tSec: number): void {
  const w = face.arkit52;
  for (let i = 0; i < w.length; i++) w[i] = Math.round(70 * (0.5 + 0.5 * Math.sin(tSec * (2 + (i % 7)) + i)));
  w[ARKIT52.jawOpen] = Math.round(160 * (0.5 + 0.5 * Math.sin(tSec * 9)));
  w[ARKIT52.eyeBlinkLeft] = w[ARKIT52.eyeBlinkRight] = Math.sin(tSec * 1.7) > 0.96 ? 255 : 0;
  face.openness = w[ARKIT52.eyeBlinkLeft] ? 0 : 1;
  face.eyeGazeDeg[0] = 12 * Math.sin(tSec * 0.8);
  face.eyeGazeDeg[1] = 6 * Math.sin(tSec * 0.5);
  face.speaking = true;
}

async function makeAvatars(stage: Stage, count: number, head: 'bust' | 'realistic'): Promise<SwitchingAvatarRenderer[]> {
  setAvatarSettings({ head });
  const avatars: SwitchingAvatarRenderer[] = [];
  for (let i = 0; i < count; i++) {
    const avatar = new SwitchingAvatarRenderer({ displayName: `Friend ${i + 1}`, accentColor: 0xa78bfa, isLocal: false });
    stage.scene.add(avatar.object);
    avatars.push(avatar);
  }
  if (head === 'realistic') {
    const t0 = performance.now();
    while (avatars.some((a) => a.showing !== 'realistic')) {
      if (performance.now() - t0 > 20_000) throw new Error('the realistic head did not load');
      await sleep(50);
    }
  }
  return avatars;
}

const POSE_Q = new THREE.Quaternion();
const POSE_E = new THREE.Euler();

function poseAvatars(avatars: SwitchingAvatarRenderer[], face: FaceFrame, tSec: number, dtSec: number, stillYawDeg?: number): void {
  avatars.forEach((avatar, i) => {
    // Facing the viewer (the avatars look along -Z; the viewer is at +Z), and turning as a head does.
    if (stillYawDeg !== undefined) POSE_E.set(0, Math.PI + (stillYawDeg * Math.PI) / 180, 0, 'YXZ');
    else POSE_E.set(0.18 * Math.sin(tSec * 0.9 + i), Math.PI + 0.45 * Math.sin(tSec * 0.6 + i * 2), 0.06 * Math.sin(tSec * 1.3), 'YXZ');
    POSE_Q.setFromEuler(POSE_E);
    avatar.update(
      {
        pose: { position: [avatars.length === 1 ? 0 : i * 0.5 - 0.25, 1.5, 0], quaternion: [POSE_Q.x, POSE_Q.y, POSE_Q.z, POSE_Q.w] },
        face,
        displayName: `Friend ${i + 1}`,
        muted: false,
        isLocal: false,
        accentColor: 0xa78bfa,
      },
      dtSec,
    );
  });
}

interface RenderOptions {
  head: 'bust' | 'realistic';
  avatars: number;
  seconds?: number;
  eyePx?: number;
  /** For a picture: these shapes at these weights and a still head, instead of the acted face. */
  shapes?: Record<string, number>;
  yawDeg?: number;
}

async function render(options: RenderOptions) {
  const stage = makeStage(options.eyePx ?? 2688);
  // For a look at what is drawn, from the script's `--eval`.
  (window as unknown as { __avatarBenchScene: THREE.Scene }).__avatarBenchScene = stage.scene;
  const loadT0 = performance.now();
  const avatars = await makeAvatars(stage, options.avatars, options.head);
  const loadMs = performance.now() - loadT0;
  const face = createNeutralFaceFrame(0);
  const act = (tSec: number): void => {
    if (!options.shapes) return actedFace(face, tSec);
    for (const [name, weight] of Object.entries(options.shapes)) face.arkit52[(ARKIT52 as Record<string, number>)[name]] = Math.round(weight * 255);
  };
  const still = options.shapes ? (options.yawDeg ?? 0) : undefined;
  try {
    // Warm-up: shaders compile, textures upload.
    for (let i = 0; i < 30; i++) {
      const t = await nextFrame();
      act(t / 1000);
      poseAvatars(avatars, face, t / 1000, 1 / 72, still);
      stage.draw();
    }
    stage.gpuTimes();
    const programs = stage.renderer.info.programs?.length ?? 0;
    const updateMs: number[] = [];
    const drawMs: number[] = [];
    const gpuMs: number[] = [];
    const frameMs: number[] = [];
    let last = await nextFrame();
    const end = last + (options.seconds ?? 6) * 1000;
    let calls = 0;
    let triangles = 0;
    while (last < end) {
      const t = await nextFrame();
      frameMs.push(t - last);
      const dt = (t - last) / 1000;
      last = t;
      const t0 = performance.now();
      act(t / 1000);
      poseAvatars(avatars, face, t / 1000, dt, still);
      updateMs.push(performance.now() - t0);
      drawMs.push(stage.draw());
      calls = Math.max(calls, stage.renderer.info.render.calls);
      triangles = Math.max(triangles, stage.renderer.info.render.triangles);
      gpuMs.push(...stage.gpuTimes());
    }
    await sleep(100);
    gpuMs.push(...stage.gpuTimes());
    return {
      head: options.head,
      avatars: options.avatars,
      eyePx: options.eyePx ?? 2688,
      loadMs: Math.round(loadMs),
      calls,
      triangles,
      textures: stage.renderer.info.memory.textures,
      geometries: stage.renderer.info.memory.geometries,
      programs,
      programsAfter: stage.renderer.info.programs?.length ?? 0,
      updateMs: summary(updateMs),
      drawMs: summary(drawMs),
      gpuMs: summary(gpuMs),
      frameMs: summary(frameMs),
    };
  } finally {
    for (const avatar of avatars) {
      stage.scene.remove(avatar.object);
      avatar.dispose();
    }
    setAvatarSettings({ head: 'bust' });
    stage.dispose();
  }
}

// --- The whole driver, on speech ---

interface StreamOptions {
  /** Off: the v1 driver alone, to compare with. */
  neural: boolean;
  backend?: BackendChoice;
  model?: NeuralModel;
  tuning?: Partial<NeuralTuning>;
  seconds?: number;
  /** A WAV of speech; without one a made-up voice is played, which is good for timing only. */
  speechUrl?: string;
  /** Draws avatars while the model runs, to see what each takes from the other. */
  draw?: { head: 'bust' | 'realistic'; avatars: number; eyePx?: number };
}

async function speech(ctx: AudioContext, url: string | undefined): Promise<AudioBuffer> {
  if (url) return ctx.decodeAudioData(await (await fetch(url)).arrayBuffer());
  // A buzz at a voice's pitch, louder and softer four times a second, with pauses: syllables of a sort.
  const seconds = 12;
  const buffer = ctx.createBuffer(1, seconds * ctx.sampleRate, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) {
    const t = i / ctx.sampleRate;
    const voiced = t % 3 < 2.2 ? Math.max(0, Math.sin(2 * Math.PI * 4 * t)) : 0;
    const buzz = ((t * 130) % 1) * 2 - 1;
    data[i] = 0.35 * voiced * (0.6 * buzz + 0.4 * Math.sin(2 * Math.PI * 700 * t) * buzz);
  }
  return buffer;
}

/** The lag (ms) at which `b` follows `a` best, both sampled at `times`. */
function lagOf(times: number[], a: number[], b: number[], maxLagMs = 700): { lagMs: number; r: number } {
  const stepMs = 5;
  const t0 = times[0];
  const n = Math.floor((times[times.length - 1] - t0) / stepMs);
  const grid = (values: number[]): Float64Array => {
    const out = new Float64Array(n);
    let j = 0;
    for (let i = 0; i < n; i++) {
      const t = t0 + i * stepMs;
      while (j < times.length - 2 && times[j + 1] < t) j++;
      const f = (t - times[j]) / Math.max(1e-6, times[j + 1] - times[j]);
      out[i] = values[j] + (values[j + 1] - values[j]) * Math.min(1, Math.max(0, f));
    }
    const mean = out.reduce((s, v) => s + v, 0) / n;
    for (let i = 0; i < n; i++) out[i] -= mean;
    return out;
  };
  const ga = grid(a);
  const gb = grid(b);
  let best = { lagMs: 0, r: -Infinity };
  for (let lag = 0; lag <= maxLagMs / stepMs; lag++) {
    let ab = 0;
    let aa = 0;
    let bb = 0;
    for (let i = 0; i + lag < n; i++) {
      ab += ga[i] * gb[i + lag];
      aa += ga[i] * ga[i];
      bb += gb[i + lag] * gb[i + lag];
    }
    const r = ab / Math.sqrt(aa * bb || 1);
    if (r > best.r) best = { lagMs: lag * stepMs, r: Math.round(r * 1000) / 1000 };
  }
  return best;
}

async function stream(options: StreamOptions) {
  const ctx = new AudioContext();
  await ctx.resume();
  const source = ctx.createBufferSource();
  source.buffer = await speech(ctx, options.speechUrl);
  source.loop = true;
  const out = ctx.createMediaStreamDestination();
  const meter = ctx.createAnalyser();
  meter.fftSize = 512;
  meter.smoothingTimeConstant = 0;
  source.connect(out);
  source.connect(meter);
  const level = new Float32Array(meter.fftSize);

  setAvatarSettings({ neuralFace: false });
  const tuning = { ...DEFAULT_TUNING, ...options.tuning };
  const driver: FaceDriver & { neural?: SwitchingFaceDriver['neural'] } = options.neural
    ? new SwitchingFaceDriver(new HeadAudioFaceDriver(), undefined, { tuning, backend: options.backend ?? 'auto', ...(options.model ? { model: options.model } : {}) })
    : new HeadAudioFaceDriver();
  const stage = options.draw ? makeStage(options.draw.eyePx ?? 2688) : null;
  const avatars = stage && options.draw ? await makeAvatars(stage, options.draw.avatars, options.draw.head) : [];
  try {
    await driver.attachAudioStream(out.stream, ctx);
    if (options.neural) {
      setAvatarSettings({ neuralFace: true });
      const t0 = performance.now();
      while ((driver as SwitchingFaceDriver).neural?.state !== 'running') {
        const state = (driver as SwitchingFaceDriver).neural;
        if (state?.state === 'failed') throw new Error(state.error);
        if (performance.now() - t0 > 600_000) throw new Error('the model did not start');
        await sleep(100);
      }
    }
    source.start();
    // Let it settle: the model warms, the delay finds its place.
    let last = await nextFrame();
    const settle = last + 3000;
    while (last < settle) {
      const t = await nextFrame();
      const face = driver.update(t - last, t);
      if (stage) {
        poseAvatars(avatars, face, t / 1000, (t - last) / 1000);
        stage.draw();
      }
      last = t;
    }
    stage?.gpuTimes();

    const times: number[] = [];
    const loud: number[] = [];
    const mouth: number[] = [];
    const updateMs: number[] = [];
    const drawMs: number[] = [];
    const gpuMs: number[] = [];
    const frameMs: number[] = [];
    const delayMs: number[] = [];
    const inferMs: number[] = [];
    const mix: number[] = [];
    let neuralFrames = 0;
    const end = last + (options.seconds ?? 20) * 1000;
    while (last < end) {
      const t = await nextFrame();
      frameMs.push(t - last);
      const t0 = performance.now();
      const face = driver.update(t - last, t);
      updateMs.push(performance.now() - t0);
      if (stage) {
        poseAvatars(avatars, face, t / 1000, (t - last) / 1000);
        drawMs.push(stage.draw());
        gpuMs.push(...stage.gpuTimes());
      }
      last = t;
      meter.getFloatTimeDomainData(level);
      let sum = 0;
      for (let i = 0; i < level.length; i++) sum += level[i] * level[i];
      times.push(t);
      loud.push(Math.sqrt(sum / level.length));
      const w = face.arkit52;
      mouth.push(w[ARKIT52.jawOpen] + 0.5 * (w[ARKIT52.mouthLowerDownLeft] + w[ARKIT52.mouthLowerDownRight]));
      const neural = (driver as SwitchingFaceDriver).neural;
      if (neural) {
        delayMs.push(neural.delayMs);
        inferMs.push(neural.inferMs);
        mix.push(neural.mix);
        if (driver.mode === 'neural') neuralFrames++;
      }
    }
    const neural = (driver as SwitchingFaceDriver).neural ?? null;
    return {
      neural: options.neural,
      tuning: options.neural ? tuning : null,
      ready: neural?.ready ?? null,
      mode: driver.mode,
      frames: times.length,
      /** The share of frames whose face was the model's. */
      neuralShare: times.length ? Math.round((neuralFrames / times.length) * 1000) / 1000 : 0,
      segments: neural?.segments ?? 0,
      updateMs: summary(updateMs),
      frameMs: summary(frameMs),
      drawMs: summary(drawMs),
      gpuMs: summary(gpuMs),
      delayMs: summary(delayMs),
      inferMs: summary(inferMs),
      mix: summary(mix),
      /** How late the mouth's opening follows the loudness of the voice, measured on what the driver gave. */
      mouthLag: lagOf(times, loud, mouth),
    };
  } finally {
    source.stop();
    driver.dispose();
    setAvatarSettings({ neuralFace: false, head: 'bust' });
    for (const avatar of avatars) {
      stage?.scene.remove(avatar.object);
      avatar.dispose();
    }
    stage?.dispose();
    await ctx.close();
  }
}

async function environment() {
  // The page has a canvas for this question alone (bench/avatar.html).
  const gl = document.querySelector<HTMLCanvasElement>('#probe')?.getContext('webgl2');
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<{ info?: { vendor?: string; architecture?: string; device?: string; description?: string } } | null> } }).gpu;
  const adapter = gpu ? await gpu.requestAdapter().catch(() => null) : null;
  const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  return {
    userAgent: navigator.userAgent,
    webgl: gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'none',
    gpuTimer: Boolean(gl?.getExtension('EXT_disjoint_timer_query_webgl2')),
    webgpu: adapter ? `${adapter.info?.vendor ?? ''} ${adapter.info?.architecture ?? ''} ${adapter.info?.description ?? ''}`.trim() || 'yes' : 'none',
    crossOriginIsolated: self.crossOriginIsolated,
    cores: navigator.hardwareConcurrency,
    jsHeapMb: memory ? Math.round(memory.usedJSHeapSize / 1e6) : null,
  };
}

(window as unknown as { __avatarBench: unknown }).__avatarBench = { environment, inference, render, stream };
