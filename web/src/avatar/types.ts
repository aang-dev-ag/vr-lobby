import type * as THREE from 'three';
import { ARKIT52_COUNT } from '../protocol/arkit52.ts';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import type { HandPose, Handedness } from '../xr/hands.ts';

/**
 * Canonical per-frame facial expression state shared between any FaceDriver,
 * the binary 'avatar' wire transport, and any AvatarRenderer.
 */
export interface FaceFrame {
  /** Quantized Apple ARKit-52 weights [0..255]. */
  arkit52: Uint8Array;
  /** Eye gaze yaw/pitch in degrees (clamped [-60, +60]). */
  eyeGazeDeg: [yaw: number, pitch: number];
  /** Whether eyeGazeDeg comes from active tracking or procedural look target. */
  hasEyeGaze: boolean;
  leftBlink: boolean;
  rightBlink: boolean;
  /** Eyelid openness [0..1] (1 = wide open, 0 = closed). */
  openness: number;
  /** Normalized speech energy [0..1]. */
  rms: number;
  /** Active speech gate derived from driver/VAD. */
  speaking: boolean;
  /** Monotonic media timestamp in milliseconds. */
  mediaTsMs: number;
  /** Whether face blendshapes originate from real audio/model inference. */
  hasFace: boolean;
}

export function createNeutralFaceFrame(mediaTsMs = 0): FaceFrame {
  return {
    arkit52: new Uint8Array(ARKIT52_COUNT),
    eyeGazeDeg: [0, 0],
    hasEyeGaze: true,
    leftBlink: false,
    rightBlink: false,
    openness: 1,
    rms: 0,
    speaking: false,
    mediaTsMs,
    hasFace: true,
  };
}

export interface AvatarWorldPose {
  position: Vec3Tuple;
  quaternion: QuatTuple;
}

export interface AvatarHandsWorldState {
  left: HandPose | null;
  right: HandPose | null;
}

export interface AvatarRendererState {
  pose: AvatarWorldPose;
  face: FaceFrame;
  displayName: string;
  muted: boolean;
  isLocal: boolean;
  accentColor: number;
  hands?: AvatarHandsWorldState;
}

/**
 * Pluggable face/expression driver boundary.
 * v1 web: HeadAudioFaceDriver (@met4citizen/headaudio + procedural fallback).
 * v2 web: SwitchingFaceDriver, which lays LAM_Audio2Expression (neural/) over it while the player has that on.
 */
export interface FaceDriver {
  readonly id: string;
  /** `neural`: the model's face is the one shown (neural/); the others are the v1 driver's own. */
  readonly mode: 'headaudio' | 'analyser-fallback' | 'idle' | 'neural';
  attachAudioStream(stream: MediaStream, audioCtx: AudioContext): Promise<void>;
  update(dtMs: number, nowMs: number): FaceFrame;
  dispose(): void;
}

/**
 * Pluggable visual avatar renderer boundary.
 * v1 web: MinimalVoxelBustRenderer.
 * v2 web: SwitchingAvatarRenderer, which shows the glTF ARKit-52 head (realisticHeadRenderer.ts) instead when chosen.
 */
export interface AvatarRenderer {
  readonly id: string;
  readonly object: THREE.Object3D;
  /** Returns world-space mouth position for HRTF PannerNode anchoring. */
  getMouthWorldPosition(out: THREE.Vector3): THREE.Vector3;
  getHandModes?(): Record<Handedness, 'skeleton' | 'controller' | 'hidden'>;
  update(state: AvatarRendererState, dtSec: number): void;
  dispose(): void;
}

export interface AvatarSubsystemRegistry {
  createFaceDriver: (id?: string) => FaceDriver;
  createRenderer: (id: string | undefined, opts: { displayName: string; accentColor: number; isLocal: boolean }) => AvatarRenderer;
  listFaceDrivers: () => string[];
  listRenderers: () => string[];
}

export function createAvatarRegistry(): AvatarSubsystemRegistry & {
  registerFaceDriver: (id: string, factory: () => FaceDriver) => void;
  registerRenderer: (
    id: string,
    factory: (opts: { displayName: string; accentColor: number; isLocal: boolean }) => AvatarRenderer,
  ) => void;
} {
  const drivers = new Map<string, () => FaceDriver>();
  const renderers = new Map<
    string,
    (opts: { displayName: string; accentColor: number; isLocal: boolean }) => AvatarRenderer
  >();
  let defaultDriverId = '';
  let defaultRendererId = '';

  return {
    registerFaceDriver(id, factory) {
      if (!defaultDriverId) defaultDriverId = id;
      drivers.set(id, factory);
    },
    registerRenderer(id, factory) {
      if (!defaultRendererId) defaultRendererId = id;
      renderers.set(id, factory);
    },
    createFaceDriver(id) {
      const key = id ?? defaultDriverId;
      const factory = drivers.get(key);
      if (!factory) throw new Error(`Unknown FaceDriver '${key}'`);
      return factory();
    },
    createRenderer(id, opts) {
      const key = id ?? defaultRendererId;
      const factory = renderers.get(key);
      if (!factory) throw new Error(`Unknown AvatarRenderer '${key}'`);
      return factory(opts);
    },
    listFaceDrivers: () => Array.from(drivers.keys()),
    listRenderers: () => Array.from(renderers.keys()),
  };
}
