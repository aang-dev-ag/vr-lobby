import * as THREE from 'three';
import { rayHoldsAnchor } from './rayHold.ts';
import { touchPoints } from './touchTip.ts';
import {
  IDENTITY_RIG,
  SHARED_EYE_HEIGHT_M,
  applyRigToPoint,
  applyRigToQuat,
  getSeatAnchor,
  moveRig,
  recenterRig,
  rigToWorld,
  yawFromQuat,
  type RigPose,
} from '../avatar/spatialTemplate.ts';
import {
  HAND_JOINTS_BYTES,
  HAND_JOINT_COUNT,
  type LobbyLayout,
  type QuatTuple,
  type Vec3Tuple,
} from '../protocol/packets.ts';
import type { Placement } from '../screen/layout.ts';
import { ScreenHolds, ScreenRoom, type ScreenTarget } from '../screen/screenRoom.ts';
import { HandVisual, jointsRelativeToWrist, type HandPose, type Handedness } from '../xr/hands.ts';
import { nextTalkButton, readTalkButton } from '../xr/talkButton.ts';
import type { ComfortSettings } from '../xr/comfort.ts';
import { Locomotion } from './locomotion.ts';
import { resolveHandedness, selectXRInputSources, stepHoldTrigger } from './xrInputs.ts';
export { RECENTER_HOLD_SEC, resolveHandedness, selectXRInputSources, stepHoldTrigger, type SelectedXRInputSide } from './xrInputs.ts';
import { ScrollLock, nextTriggerState, readThumbstick, readTrigger, isBareHand } from '../xr/gamepad.ts';
import { WristMenu, type MenuState, type MenuTarget } from '../xr/wristMenu.ts';
import { Backdrop } from './backdrops.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import { makeLaser, makePointerDot } from './pointerMeshes.ts';
import {
  chooseGraphicsProfile,
  profileFramebufferScale,
  readGpuName,
  type GraphicsProfile,
} from './graphicsProfile.ts';
import { SceneCapture, type Capture, type CaptureRequest } from './sceneCapture.ts';

export type ScreenId = 'local' | 'remote';

export interface ScreenHit {
  /** Whose screen. */
  screen: ScreenId;
  /** Which of theirs; empty for the placeholder. */
  id: string;
  /** 0..1 from the screen's left edge. */
  u: number;
  /** 0..1 from the screen's top edge. */
  v: number;
}

export type ScreenButton = 'left' | 'right';

/** View state carried across a live code update so the player does not jump. */
export interface SceneViewState {
  rigPose: RigPose;
  previewPitch: number;
  previewHeight: number;
}

export interface SceneHandoff {
  xrSession: XRSession | null;
  view: SceneViewState;
}

export interface LobbySceneCallbacks {
  onFrame: (dtSec: number, nowMs: number, xrFrame: XRFrame | null, binding: XRWebGLBinding | null) => void;
  /** After the frame is drawn, with the time the page spent on it and the headset's refresh rate if it says. */
  onFrameDone?: (timeMs: number, cpuMs: number, refreshHz: number | null) => void;
  onXRVisibilityChange?: (state: XRVisibilityState) => void;
  onXRSessionChange?: (active: boolean) => void;
  onXRStatus?: (message: string, level: 'info' | 'warn' | 'error') => void;
  onXRReset?: () => void;
  /** The local laser / mouse pointer moved onto, across, or off (null) a virtual screen. */
  onScreenPointer?: (hit: ScreenHit | null) => void;
  onScreenButton?: (hit: ScreenHit, button: ScreenButton, down: boolean) => void;
  /** `dy` is in wheel notches; positive scrolls the content up. */
  onScreenScroll?: (hit: ScreenHit, dy: number) => void;
  /** The player resized one of their screens. */
  onScreenPlaced?: (id: string, placement: Placement, done: boolean) => void;
  /** The player pressed something on their wrist menu. */
  onWristMenu?: (target: MenuTarget) => void;
  /** The face button that is held to talk to the player's agent (see xr/talkButton.ts). */
  onTalkButton?: (side: Handedness, down: boolean, aimed: ScreenHit['screen'] | null) => void;
}

/**
 * Things in the room other than the screens that can be pointed at and grabbed (the game
 * cartridges). The scene feeds it rays, hand poses and button presses; it takes priority over
 * a screen when it is nearer along the ray.
 */
export interface SceneInteractable {
  /** Distance along the ray to what `source` is now pointing at, or null. */
  aim(source: Handedness | 'flat', origin: THREE.Vector3, direction: THREE.Vector3): number | null;
  clearAim(source: Handedness | 'flat'): void;
  /** World pose of a tracked hand / controller grip, or nulls when it is not tracked. */
  setLocalHand(hand: Handedness, position: THREE.Vector3 | null, quaternion: THREE.Quaternion | null): void;
  /** A button went down; true when the interactable used it. */
  press(source: Handedness | 'flat'): boolean;
  release(source: Handedness | 'flat'): void;
  releaseAll(): void;
  isHolding?(source: Handedness | 'flat'): boolean;
}

/**
 * The handles of what a player can move, and their menus (place/arranger.ts). They are drawn over what is
 * behind them, so they also go before the panels, the screens and what can be grabbed; only the wrist
 * menu goes before them.
 */
export interface SceneGizmos {
  /** Each frame, for each pointer: how far along its ray a gizmo or its menu takes it, or null. */
  aim(source: Handedness | 'flat', origin: THREE.Vector3, direction: THREE.Vector3): number | null;
  /** The pointer is on something else, or gone. */
  clearAim(source: Handedness | 'flat'): void;
  /** `bare`: a hand with no controller in it. */
  setLocalHand(hand: Handedness, position: THREE.Vector3 | null, bare: boolean): void;
  /** A button went down; true when it was used. One pressed elsewhere puts an open menu away. */
  press(source: Handedness | 'flat', button: ScreenButton): boolean;
  /** True when its press had been used. */
  release(source: Handedness | 'flat', button: ScreenButton): boolean;
  releaseAll(): void;
  /** `source` carries something, or holds something on a menu. */
  isHolding(source: Handedness | 'flat'): boolean;
  readonly busy: boolean;
  /** The stick of a hand that carries something (the mouse: wheel notches in `y`); true when used. */
  stick(source: Handedness | 'flat', x: number, y: number, dtSec: number): boolean;
  /** The press being handled pulled the thing `key` into the room (null: forget any before it). */
  pull(key: string | null): void;
  /** `source` carries what was pulled, by its gizmo at `point`; false when nothing was. */
  carry(source: Handedness | 'flat', origin: THREE.Vector3, point: THREE.Vector3): boolean;
}

export type { ScenePanel };

const SCROLL_NOTCHES_PER_SEC = 12;
/** Of the panel's pixels, 1024 across, with the stick pushed all the way. */
const PANEL_SCROLL_PX_PER_SEC = 1100;
const PANEL_SCROLL_PX_PER_NOTCH = 100;
/**
 * Captures Three.js WebXRManager's internal `'end'` listener registered during `setSession()`,
 * letting `detachForHandoff()` cleanly unhook Three.js listeners and cancel its XR rAF loop
 * without ending the live `XRSession`.
 */
export async function captureThreeXRSessionEnd<T>(
  session: Pick<EventTarget, 'addEventListener'>,
  fn: () => Promise<T>,
): Promise<{ result: T; detach: () => void }> {
  const endListeners: EventListenerOrEventListenerObject[] = [];
  const hadOwn = Object.prototype.hasOwnProperty.call(session, 'addEventListener');
  const ownDesc = hadOwn ? Object.getOwnPropertyDescriptor(session, 'addEventListener') : undefined;
  const origAdd = session.addEventListener.bind(session);

  (session as EventTarget).addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === 'end' && listener) {
      endListeners.push(listener);
    }
    origAdd(type, listener, options);
  };

  let result: T;
  try {
    result = await fn();
  } finally {
    if (hadOwn && ownDesc) {
      Object.defineProperty(session, 'addEventListener', ownDesc);
    } else {
      delete (session as { addEventListener?: unknown }).addEventListener;
    }
  }

  let detached = false;
  const detach = () => {
    if (detached) return;
    detached = true;
    const ev = typeof Event === 'function' ? new Event('end') : ({ type: 'end' } as Event);
    for (const listener of endListeners) {
      try {
        if (typeof listener === 'function') listener.call(session as unknown as EventTarget, ev);
        else listener.handleEvent(ev);
      } catch (err) {
        console.warn('[vr-lobby][xr] Error detaching Three.js XR listener:', err);
      }
    }
  };
  return { result, detach };
}

export { ScrollLock, nextTriggerState, readThumbstick, readTrigger };

const otherHand = (side: Handedness): Handedness => (side === 'left' ? 'right' : 'left');

export function hasXRLayerFeature(session: { enabledFeatures?: Iterable<string> }): boolean {
  const enabled = session.enabledFeatures;
  if (!enabled) return true;
  return Array.from(enabled).includes('layers');
}

/**
 * Create a WebGL2 context with `xrCompatible: true` upfront so Three.js doesn't
 * call `gl.makeXRCompatible()` mid-`setSession()`, which on Windows Chrome/ANGLE
 * can trigger `CONTEXT_LOST_WEBGL` before `new XRWebGLBinding(session, gl)`.
 */
export function createXRCompatibleWebGL2Context(
  canvas: Pick<HTMLCanvasElement, 'getContext'>,
): WebGL2RenderingContext | null {
  const attrs: WebGLContextAttributes & { xrCompatible?: boolean } = {
    alpha: true,
    antialias: true,
    depth: true,
    stencil: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
    xrCompatible: true,
  };
  return canvas.getContext('webgl2', attrs) as WebGL2RenderingContext | null;
}

/**
 * Work around three@0.188.0 checking `'createProjectionLayer' in XRWebGLBinding.prototype`
 * without checking `session.enabledFeatures.includes('layers')`. On Chrome 159 + SteamVR 2.19.7,
 * `XRProjectionLayer` accepts `updateRenderState({ layers })` when `'layers'` is absent from
 * `enabledFeatures` yet never fires `requestAnimationFrame`. Temporarily hiding
 * `createProjectionLayer` forces Three.js onto the working `XRWebGLLayer` (`baseLayer`) path.
 */
export async function withThreeXRLayersFallback<T>(
  session: { enabledFeatures?: Iterable<string> },
  fn: () => Promise<T>,
): Promise<T> {
  if (hasXRLayerFeature(session)) {
    return fn();
  }
  const bindingCtor = (
    globalThis as unknown as { XRWebGLBinding?: { prototype?: Record<string, unknown> } }
  ).XRWebGLBinding;
  const proto = bindingCtor?.prototype;
  if (proto && 'createProjectionLayer' in proto) {
    const desc = Object.getOwnPropertyDescriptor(proto, 'createProjectionLayer');
    if (desc?.configurable) {
      console.info(
        '[vr-lobby][xr] "layers" feature not enabled; forcing XRWebGLLayer baseLayer path',
      );
      delete proto.createProjectionLayer;
      try {
        return await fn();
      } finally {
        Object.defineProperty(proto, 'createProjectionLayer', desc);
      }
    }
  }
  return fn();
}

const wristMatrixScratch = new THREE.Matrix4();
const wristQuatScratch = new THREE.Quaternion();

/** Extracts the wrist unit quaternion from the first 4x4 column-major transform in `fillPoses` output. */
export function wristQuatFromJointMatrices(matrices: Float32Array, out: QuatTuple): void {
  wristQuatScratch.setFromRotationMatrix(wristMatrixScratch.fromArray(matrices, 0)).normalize();
  out[0] = wristQuatScratch.x; out[1] = wristQuatScratch.y; out[2] = wristQuatScratch.z; out[3] = wristQuatScratch.w;
}

interface XRHandFrame {
  fillPoses?: (spaces: Iterable<XRSpace>, baseSpace: XRSpace, transforms: Float32Array) => boolean;
  getJointPose?: (joint: XRJointSpace, baseSpace: XRSpace) => XRJointPose | undefined;
}

interface PointerSource {
  hit: ScreenHit | null;
  /** The corner of one of our screens that the ray is on. */
  control: ScreenTarget | null;
  hitPoint: THREE.Vector3;
  rayOrigin: THREE.Vector3;
  tracked?: boolean; // Its ray's start is where the controller is now.
  rayDir: THREE.Vector3;
  /** Pointing at the wrist menu, which then takes this hand's buttons. */
  onMenu: boolean;
  /** Pointing at the agent's panel, which then takes them. */
  onPanel: boolean;
  /**
   * Where a button of this hand went down on a screen, while the ray has not yet left
   * CLICK_HOLD_RAD around it: the pointer is held there so the release lands on the same spot.
   */
  anchor: { hit: ScreenHit; point: THREE.Vector3 } | null;
}

/**
 * Steam Frame–inspired lobby: a selectable backdrop (sky, floor, grid), dual floating Steam
 * screens, the wrist menu, and first-person view management.
 *
 * The player is always rendered from `seat ∘ rigPose ∘ trackedHead`, which is also exactly
 * what is sent to peers, so the local view and the remote avatar can never disagree:
 * - WebXR: `rigPose` is recentered so the tracked head lands on the seat anchor, then moved by
 *   thumbstick locomotion / snap turns.
 * - Flatscreen: `rigPose` is driven by WASD + drag-look.
 */
export class LobbyScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly xrRig = new THREE.Group();
  readonly camera: THREE.PerspectiveCamera;
  readonly screens: ScreenRoom;
  readonly pointerDot: THREE.Mesh;
  /** Grabbable objects in the room (set by the app). */
  interactable: SceneInteractable | null = null;
  /** The handles of what can be moved (set by the app). */
  gizmos: SceneGizmos | null = null;
  /** The panel of the player's agent (set by the app). */
  agentPanel: ScenePanel | null = null;

  readonly graphics: GraphicsProfile;
  private readonly backdrop: Backdrop;
  private readonly wristMenu: WristMenu;
  private readonly canvas: HTMLCanvasElement;
  private readonly callbacks: LobbySceneCallbacks;
  private localSeatIndex = 0;
  private currentLayout: LobbyLayout = 'co-watch';
  private xrSession: XRSession | null = null;
  private xrSessionAbort: AbortController | null = null;
  private detachThreeXR: (() => void) | null = null;
  private xrBinding: XRWebGLBinding | null = null;
  private xrRefSpace: XRReferenceSpace | null = null;
  private enteringVR = false;
  private xrFrameCount = 0;
  private lastFrameMs = performance.now();

  // Seat-local play-space rig + tracked head pose in the rig's frame.
  private rigPose: RigPose = { position: [0, 0, 0], yawRad: 0 };
  private rigVersion = 0;
  private layerSyncedRigVersion = -1;
  private needsRecenter = false;
  private readonly headLocalPos = new THREE.Vector3();
  private readonly headLocalQuat = new THREE.Quaternion();
  private readonly locomotion = new Locomotion();
  /** Which way the walking hand points, in the rig's frame; null while it has no ray. */
  private moveHandYaw: number | null = null;
  private recenterHoldSec = 0;
  private recenterTriggered = false;
  private scrollAccum = 0;
  private readonly scrollLock = new ScrollLock();
  private pointerPulse = 0;

  // Flatscreen preview state (WASD + drag look)
  private readonly keys = new Set<string>();
  private dragging = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private previewPitch = -0.04;
  private previewHeight = 0;

  // Hands (tracking frame) + pointing.
  private readonly localHands: Record<Handedness, HandPose | null> = { left: null, right: null };
  private readonly handVisuals: Record<Handedness, HandVisual>;
  private readonly lasers: Record<Handedness, THREE.Line>;
  private readonly pointerSources: Record<Handedness, PointerSource> = {
    left: { hit: null, control: null, hitPoint: new THREE.Vector3(), rayOrigin: new THREE.Vector3(), rayDir: new THREE.Vector3(), onMenu: false, onPanel: false, anchor: null },
    right: { hit: null, control: null, hitPoint: new THREE.Vector3(), rayOrigin: new THREE.Vector3(), rayDir: new THREE.Vector3(), onMenu: false, onPanel: false, anchor: null },
  };
  private readonly localPointerDot: THREE.Mesh;
  private readonly pressed = new Map<string, ScreenHit>();
  /** Per hand: analog trigger state (see nextTriggerState) and whether WebXR reports a select. */
  private readonly leftInput: Record<Handedness, { pulled: boolean | null; selected: boolean }> = {
    left: { pulled: null, selected: false },
    right: { pulled: null, selected: false },
  };
  private readonly talkButton: Record<Handedness, boolean | null> = { left: null, right: null };
  /** Pictures for the player's agent; nothing is made before the first one. */
  private sceneCapture: SceneCapture | null = null;
  /** Runs once, right after the next frame is drawn. */
  private afterFrame: (() => void) | null = null;
  /** Buttons currently held on a grabbable object rather than on a screen (`side:button`). */
  private readonly grabs = new Set<string>();
  /** The mouse button went down on a grabbable object and is still held. */
  private flatGrab = false;
  /** The hand, or the mouse, whose trigger went down on the agent's panel and is still held. */
  private panelHeld: Handedness | 'flat' | null = null;
  private lastEmittedHit: ScreenHit | null = null;
  private flatHit: ScreenHit | null = null;
  private readonly holds: ScreenHolds;
  private readonly jointMatrices = new Float32Array(16 * HAND_JOINT_COUNT);
  private readonly jointPositions = new Float32Array(3 * HAND_JOINT_COUNT);
  private readonly localJointScratch: Record<Handedness, Float32Array> = {
    left: new Float32Array(HAND_JOINTS_BYTES),
    right: new Float32Array(HAND_JOINTS_BYTES),
  };
  private readonly localHandScratch: Record<Handedness, HandPose> = {
    left: { wristPos: [0, 0, 0], wristQuat: [0, 0, 0, 1], joints: null },
    right: { wristPos: [0, 0, 0], wristQuat: [0, 0, 0, 1], joints: null },
  };

  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpFwd = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpHandPos = new THREE.Vector3();
  private readonly tmpHandQuat = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly disposeHandlers: Array<() => void> = [];

  constructor(canvas: HTMLCanvasElement, callbacks: LobbySceneCallbacks) {
    this.canvas = canvas;
    this.callbacks = callbacks;

    const glContext = createXRCompatibleWebGL2Context(canvas);
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      ...(glContext ? { context: glContext } : {}),
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
    this.graphics = chooseGraphicsProfile({
      search: window.location.search,
      userAgent: navigator.userAgent,
      gpu: readGpuName(this.renderer.getContext() as WebGL2RenderingContext),
    });
    this.backdrop = new Backdrop(this.graphics);
    // Reading back shader logs stalls the first frame, which shows as a freeze in a live update.
    this.renderer.debug.checkShaderErrors = import.meta.env.DEV;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.xr.enabled = true;
    this.renderer.xr.setReferenceSpaceType('local-floor');
    this.renderer.xr.setFoveation(this.graphics.foveation);
    // Opaque sky clear alpha=1.0 so XRProjectionLayer blendTextureSourceAlpha punch-through works cleanly.
    this.renderer.setClearColor(0x07101c, 1);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.05, 80);
    this.xrRig.name = 'xr-seat-rig';
    this.xrRig.add(this.camera);
    // Hands and the wrist menu are not in the way of a panel that opens (openSpot.ts).
    this.xrRig.userData.passing = true;
    this.scene.add(this.xrRig);

    this.buildEnvironment();

    this.screens = new ScreenRoom(
      Math.min(this.graphics.maxAnisotropy, this.renderer.capabilities.getMaxAnisotropy()),
      this.graphics.screenSharpness,
    );
    this.scene.add(this.screens.group);
    this.holds = new ScreenHolds(this.screens, { placed: (id, placement, done) => this.callbacks.onScreenPlaced?.(id, placement, done) });

    this.pointerDot = makePointerDot(0xa78bfa);
    this.localPointerDot = makePointerDot(0x7dd3fc);

    this.handVisuals = { left: new HandVisual(0x7dd3fc), right: new HandVisual(0x7dd3fc) };
    this.xrRig.add(this.handVisuals.left.object, this.handVisuals.right.object);
    this.lasers = { left: makeLaser(), right: makeLaser() };
    this.scene.add(this.pointerDot, this.localPointerDot, this.lasers.left, this.lasers.right);
    this.wristMenu = new WristMenu(this.backdrop.id, this.backdrop.thumbnails, (target) =>
      this.callbacks.onWristMenu?.(target),
    );
    this.xrRig.add(this.wristMenu.object, this.locomotion.veil);
    this.scene.add(this.locomotion.aim);

    this.applyLayout('co-watch');

    this.bindInput(canvas);
    this.renderer.setAnimationLoop((timeMs, xrFrame) => this.renderFrame(timeMs, xrFrame));
  }

  private buildEnvironment(): void {
    this.scene.add(this.backdrop.group);

    // Soft calm lighting.
    this.scene.add(new THREE.HemisphereLight(0xaad5f5, 0x0b1524, 1.05));
    const keyLight = new THREE.DirectionalLight(0xeef6ff, 0.95);
    keyLight.position.set(1.5, 4.0, 2.8);
    this.scene.add(keyLight);
  }

  get backdropId(): string { return this.backdrop.id; }
  get backdropBaked(): boolean { return this.backdrop.baked; }

  /** The press that is being handled pulled the screen `id` into the room: it is carried until let go. */
  pullScreen(id: string): void {
    this.gizmos?.pull(`screen:${id}`);
  }

  /** Where the open wrist menu is, in the room. */
  wristMenuPoint(): THREE.Vector3 | null {
    this.xrRig.updateMatrixWorld();
    return this.wristMenu.position?.clone().applyMatrix4(this.xrRig.matrixWorld) ?? null;
  }

  get thumbnails(): ReadonlyMap<string, HTMLCanvasElement> {
    return this.backdrop.thumbnails;
  }

  /** Changes the room's surroundings; false when this build does not know `id`. */
  setBackdrop(id: string): boolean {
    if (!this.backdrop.set(id)) return false;
    this.wristMenu.setSelected(id);
    return true;
  }

  applyLayout(layout: LobbyLayout): void {
    this.currentLayout = layout;
    this.screens?.setSeat(this.localSeatIndex, layout);
    this.applyRig();
  }

  setLocalSeat(seatIndex: number): void {
    this.localSeatIndex = seatIndex;
    this.applyLayout(this.currentLayout);
  }

  /**
   * Recalibrates the player: back on their seat anchor, facing the seat's forward direction,
   * with their current head height becoming the shared eye height.
   */
  recenter(): void {
    if (this.xrSession) {
      this.needsRecenter = true;
    } else {
      this.rigPose = { position: [0, 0, 0], yawRad: 0 };
      this.previewPitch = -0.04;
      this.previewHeight = 0;
      this.applyRig();
    }
  }

  get viewState(): SceneViewState {
    return {
      rigPose: { position: [...this.rigPose.position], yawRad: this.rigPose.yawRad },
      previewPitch: this.previewPitch,
      previewHeight: this.previewHeight,
    };
  }

  restoreViewState(view: Partial<SceneViewState> | undefined): void {
    if (!view) return;
    const rp = view.rigPose;
    if (rp && Array.isArray(rp.position) && rp.position.length === 3 && Number.isFinite(rp.yawRad)) {
      this.rigPose = { position: [rp.position[0], rp.position[1], rp.position[2]], yawRad: rp.yawRad };
    }
    if (typeof view.previewPitch === 'number') this.previewPitch = view.previewPitch;
    if (typeof view.previewHeight === 'number') this.previewHeight = view.previewHeight;
    this.applyRig();
  }

  /** World-space rig transform (`seat ∘ rigPose`). */
  get xrRigPose(): { position: Vec3Tuple; yawRad: number } {
    return {
      position: [this.xrRig.position.x, this.xrRig.position.y, this.xrRig.position.z],
      yawRad: this.xrRig.rotation.y,
    };
  }

  private applyRig(): void {
    const seat = getSeatAnchor(this.currentLayout, this.localSeatIndex);
    const world = rigToWorld(seat, this.rigPose);
    this.xrRig.position.set(world.position[0], world.position[1], world.position[2]);
    this.xrRig.rotation.set(0, world.yawRad, 0);
    this.xrRig.updateMatrixWorld(true);
    this.rigVersion++;
  }

  updateRemotePointer(visible: boolean, u: number, v: number, screenOwnerPeerId: number, localPeerId: number, screenId = ''): void {
    this.pointerDot.visible = visible && this.screens.placeDot(this.pointerDot, screenOwnerPeerId === localPeerId ? 'local' : 'remote', screenId, u, v);
  }

  /** Head pose relative to the local seat anchor: exactly what goes on the wire. */
  getSeatLocalHead(): { position: Vec3Tuple; quaternion: QuatTuple } {
    const p = this.headLocalPos;
    const q = this.headLocalQuat;
    return {
      position: applyRigToPoint(this.rigPose, [p.x, p.y, p.z]),
      quaternion: applyRigToQuat(this.rigPose, [q.x, q.y, q.z, q.w]),
    };
  }

  /** What the player can touch things in the room with, by hand, left then right (scene/touchTip.ts). */
  touchTips(): Array<THREE.Vector3 | null> {
    if (!this.xrSession) return [null, null];
    this.xrRig.updateMatrixWorld();
    return touchPoints(this.xrRig.matrixWorld, (['left', 'right'] as const).map((side) => ({
      busy: this.wristMenu.side === side || this.handBusy(side),
      hand: this.localHands[side],
      controller: this.pointerSources[side].tracked ? this.pointerSources[side].rayOrigin : null,
    })));
  }

  /** Tracked hands relative to the local seat anchor (null when not tracked / not in VR). */
  getSeatLocalHands(): Record<Handedness, HandPose | null> {
    const convert = (hand: HandPose | null): HandPose | null =>
      hand && {
        wristPos: applyRigToPoint(this.rigPose, hand.wristPos),
        wristQuat: applyRigToQuat(this.rigPose, hand.wristQuat),
        joints: hand.joints,
      };
    return { left: convert(this.localHands.left), right: convert(this.localHands.right) };
  }

  setComfort(settings: Readonly<ComfortSettings>): void {
    const raisedM = (settings.heightCm - this.locomotion.settings.heightCm) / 100;
    this.locomotion.settings = { ...settings };
    // In VR a change of height shows at once; otherwise it waits for the next time the head is placed.
    if (raisedM !== 0 && this.xrSession && !this.needsRecenter) {
      this.rigPose = moveRig(this.rigPose, [0, raisedM, 0]);
      this.applyRig();
    }
  }

  setWristMenuState(state: MenuState): void {
    this.wristMenu.setState(state);
  }

  /** Tracking-frame position of something on the open wrist menu, for automated tests. */
  wristMenuTarget(target: MenuTarget): number[] | null {
    return this.wristMenu.targetPosition(target);
  }

  /** The hand the wrist menu is open on, or null. */
  get wristMenuSide(): Handedness | null {
    return this.wristMenu.side;
  }

  get localHandModes(): Record<Handedness, 'skeleton' | 'controller' | 'hidden'> {
    return { left: this.handVisuals.left.mode, right: this.handVisuals.right.mode };
  }

  getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3; up: THREE.Vector3 } {
    this.tmpVec.copy(this.headLocalPos).applyMatrix4(this.xrRig.matrixWorld);
    this.tmpQuat.copy(this.xrRig.quaternion).multiply(this.headLocalQuat);
    this.tmpFwd.set(0, 0, -1).applyQuaternion(this.tmpQuat);
    this.tmpUp.set(0, 1, 0).applyQuaternion(this.tmpQuat);
    return { pos: this.tmpVec, forward: this.tmpFwd, up: this.tmpUp };
  }

  // --- Pictures of the room for the player's AI agent (scene/sceneCapture.ts) ---

  /**
   * Draws the room right after a frame. One at a time. When no
   * frames come (a hidden tab, a headset that was taken off) it draws by itself.
   */
  captureRoom({ eye, noMenu, ...request }: Pick<CaptureRequest, 'view' | 'width' | 'hide' | 'faceLabels' | 'plain'> & { eye?: { pos: readonly number[]; rot: readonly number[] }; noMenu?: boolean }): Promise<Capture> {
    const draw = (): Promise<Capture> => {
      const { pos } = this.getListenerPose();
      this.sceneCapture ??= new SceneCapture();
      return this.sceneCapture.capture(this.renderer, this.scene, {
        ...request,
        // The menu on the wrist is turned to the player; from elsewhere it is in the way.
        hide: [
          ...(request.view === 'player' && !noMenu ? request.hide : [...request.hide, this.wristMenu.object]),
          this.locomotion.veil,
          this.locomotion.aim,
        ],
        head: { position: pos.clone(), quaternion: this.xrRig.quaternion.clone().multiply(this.headLocalQuat) },
        ...(eye ? { eye: { position: new THREE.Vector3().fromArray(eye.pos), quaternion: new THREE.Quaternion().fromArray(eye.rot) } } : {}),
        showScreens: () => this.screens.drawInScene(),
      });
    };
    if (!this.xrSession && document.hidden) return draw();
    return new Promise((resolve) => {
      const run = (): void => {
        window.clearTimeout(timer);
        this.afterFrame = null;
        resolve(draw());
      };
      const timer = window.setTimeout(run, 300);
      this.afterFrame = run;
    });
  }

  async isVRSupported(): Promise<boolean> {
    if (!navigator.xr?.isSessionSupported) return false;
    try {
      return await navigator.xr.isSessionSupported('immersive-vr');
    } catch {
      return false;
    }
  }

  get inVR(): boolean {
    return this.xrSession !== null;
  }

  /** The player is in the middle of something a live update would cut off. */
  get isInteracting(): boolean {
    if (this.pressed.size > 0 || this.holds.size > 0 || this.grabs.size > 0 || this.keys.size > 0 || this.panelHeld || this.gizmos?.busy) return true;
    if (this.dragging || this.flatGrab || this.enteringVR || this.wristMenuSide) return true;
    for (const source of this.xrSession?.inputSources ?? []) {
      const pad = source.gamepad;
      if (!pad) continue;
      if (pad.buttons.some((b) => b.pressed)) return true;
      const stick = readThumbstick(pad.axes);
      if (stick.x !== 0 || stick.y !== 0) return true;
    }
    return false;
  }

  get isFlatDraggingScreen(): boolean {
    return this.pressed.has('flat:left') || this.pressed.has('flat:right');
  }

  get xrFramesRendered(): number {
    return this.xrFrameCount;
  }

  get baseLayerName(): string | null {
    if (typeof this.renderer.xr.getBaseLayer !== 'function') return null;
    const layer = this.renderer.xr.getBaseLayer() as unknown as { constructor?: { name?: string } } | null;
    return layer?.constructor?.name ?? null;
  }

  async enterVR(): Promise<void> {
    if (this.xrSession) {
      await this.xrSession.end();
      return;
    }
    if (this.enteringVR) {
      this.callbacks.onXRStatus?.(
        'VR session request already waiting — check the full Windows Desktop view (or laptop screen) for Chrome’s "Allow VR" popup.',
        'warn',
      );
      return;
    }
    if (!navigator.xr) {
      throw new Error('WebXR is not available in this browser.');
    }

    this.enteringVR = true;
    // CRITICAL: Call requestSession synchronously BEFORE any await to preserve Chrome's transient user activation.
    const sessionPromise = navigator.xr.requestSession('immersive-vr', {
      optionalFeatures: ['local-floor', 'layers', 'hand-tracking'],
    });
    console.info('[vr-lobby][xr] requestSession(immersive-vr) called');
    this.callbacks.onXRStatus?.(
      'Requesting VR session… If Chrome shows an "Allow VR" prompt, accept it on the full Windows Desktop view (single-window VR view hides Chrome permission popups).',
      'info',
    );
    const pendingTimer = window.setTimeout(() => {
      this.callbacks.onXRStatus?.(
        'Still waiting for Chrome VR permission or SteamVR — look at the laptop screen or switch to full Desktop View in SteamVR and click "Allow" on Chrome’s VR popup.',
        'warn',
      );
    }, 4000);

    try {
      const session = await sessionPromise;
      window.clearTimeout(pendingTimer);
      this.callbacks.onXRStatus?.('VR session granted — initializing WebGL/OpenXR…', 'info');
      await this.beginSession(session, true);
      this.callbacks.onXRStatus?.('Entered VR session', 'info');
    } finally {
      window.clearTimeout(pendingTimer);
      this.enteringVR = false;
    }
  }

  /**
   * Takes over an immersive session that is already running (handed over by the previous
   * build during a live update) without ending it.
   */
  async adoptXRSession(session: XRSession): Promise<void> {
    await this.beginSession(session, false);
  }

  private async beginSession(session: XRSession, recenter: boolean): Promise<void> {
    const sessionWithFeatures = session as unknown as { enabledFeatures?: Iterable<string> };
    console.info(
      '[vr-lobby][xr] session ready; enabledFeatures=',
      sessionWithFeatures.enabledFeatures ? Array.from(sessionWithFeatures.enabledFeatures) : 'unknown',
    );

    this.xrSession = session;
    this.xrFrameCount = 0;
    const abort = new AbortController();
    this.xrSessionAbort = abort;
    const opts = { signal: abort.signal };

    // Keep XRSession & WebRTC alive across SteamVR Dashboard -> Desktop View ('visible-blurred').
    session.addEventListener(
      'visibilitychange',
      () => this.callbacks.onXRVisibilityChange?.(session.visibilityState),
      opts,
    );
    session.addEventListener('end', () => this.onSessionEnded(), opts);
    session.addEventListener('selectstart', (ev) => this.onXRSelect(ev, true), opts);
    session.addEventListener('selectend', (ev) => this.onXRSelect(ev, false), opts);
    session.addEventListener(
      'squeezestart',
      (ev) => {
        const side = resolveHandedness(ev.inputSource.handedness);
        if (side) this.onXRButton(side, 'right', true);
      },
      opts,
    );
    session.addEventListener(
      'squeezeend',
      (ev) => {
        const side = resolveHandedness(ev.inputSource.handedness);
        if (side) this.onXRButton(side, 'right', false);
      },
      opts,
    );

    try {
      await this.ensureXRCompatibleContext();
      this.applyEyeResolution(session);
      const { detach } = await captureThreeXRSessionEnd(session, () =>
        withThreeXRLayersFallback(sessionWithFeatures, () => this.renderer.xr.setSession(session)),
      );
      this.detachThreeXR = detach;
    } catch (err) {
      console.error('[vr-lobby][xr] renderer.xr.setSession failed:', err);
      abort.abort();
      this.detachThreeXR = null;
      this.xrSession = null;
      this.xrSessionAbort = null;
      this.xrBinding = null;
      this.xrRefSpace = null;
      void session.end().catch(() => {});
      throw err;
    }

    console.info('[vr-lobby][xr] baseLayer ready:', this.baseLayerName);

    this.xrRefSpace = this.renderer.xr.getReferenceSpace();
    this.xrRefSpace?.addEventListener?.(
      'reset',
      () => {
        this.needsRecenter = true;
        this.callbacks.onXRReset?.();
      },
      opts,
    );
    this.xrBinding =
      hasXRLayerFeature(sessionWithFeatures) && typeof this.renderer.xr.getBinding === 'function'
        ? this.renderer.xr.getBinding()
        : null;

    this.camera.position.set(0, 0, 0);
    this.camera.quaternion.identity();
    if (recenter) {
      // Until the first tracked frame arrives, stand on the seat at the shared eye height.
      this.rigPose = { position: [0, -SHARED_EYE_HEIGHT_M, 0], yawRad: 0 };
      this.needsRecenter = true;
    }
    this.applyRig();
    this.tryConfigureUnderlayLayers(session);
    this.callbacks.onXRSessionChange?.(true);
  }

  /**
   * Asks for the profile's eye resolution. WebXR only takes a factor of the browser's own default,
   * which a throwaway layer reveals. Must run before three.js creates the session's real layer.
   */
  private applyEyeResolution(session: XRSession): void {
    if (this.graphics.eyeWidthPx === null && this.graphics.maxEyeWidthPx === null) return;
    let defaultEyePx = 0;
    let scale = 1;
    try {
      const gl = this.renderer.getContext() as WebGL2RenderingContext;
      const probe = new XRWebGLLayer(session, gl, { antialias: false, depth: false, stencil: false });
      // Both eyes share the framebuffer side by side.
      defaultEyePx = probe.framebufferWidth / 2;
      scale = profileFramebufferScale(this.graphics, defaultEyePx);
    } catch (err) {
      console.warn('[vr-lobby][xr] Could not read the default eye resolution; keeping it:', err);
    }
    this.renderer.xr.setFramebufferScaleFactor(scale);
    console.info(`[vr-lobby][xr] ${this.graphics.id} graphics; eye ${Math.round(defaultEyePx)}px -> scale ${scale.toFixed(3)}`);
  }

  private onSessionEnded(): void {
    this.xrSessionAbort?.abort();
    this.xrSessionAbort = null;
    this.detachThreeXR = null;
    this.xrSession = null;
    this.xrBinding = null;
    this.xrRefSpace = null;
    this.xrFrameCount = 0;
    this.needsRecenter = false;
    this.clearXRInputState();
    // Back on the seat for the flatscreen view.
    this.rigPose = { ...IDENTITY_RIG, position: [0, 0, 0] };
    this.previewHeight = 0;
    this.applyRig();
    this.screens.clearLayers();
    this.callbacks.onXRSessionChange?.(false);
  }

  private clearXRInputState(): void {
    this.wristMenu.hide();
    this.locomotion.reset();
    this.recenterHoldSec = 0;
    this.recenterTriggered = false;
    for (const side of ['left', 'right'] as const) {
      this.localHands[side] = null;
      this.handVisuals[side].hide();
      this.lasers[side].visible = false;
      this.pointerSources[side].hit = null;
      this.pointerSources[side].control = null;
      this.pointerSources[side].onMenu = false;
      this.pointerSources[side].onPanel = false;
      this.pointerSources[side].anchor = null;
      this.interactable?.clearAim(side);
      this.gizmos?.clearAim(side);
      this.placeHand(side, null, false);
      this.leftInput[side] = { pulled: null, selected: false };
      // Not a release: the app is told that the session ended.
      this.talkButton[side] = null;
    }
    // Off the panel first, so that letting go presses nothing.
    this.agentPanel?.clearAim();
    if (this.panelHeld !== null) this.agentPanel?.release();
    this.panelHeld = null;
    this.grabs.clear();
    this.holds.releaseAll();
    this.gizmos?.releaseAll();
    this.interactable?.releaseAll();
    for (const [key, hit] of this.pressed) {
      if (key.startsWith('xr:')) {
        this.callbacks.onScreenButton?.(hit, key.endsWith(':right') ? 'right' : 'left', false);
        this.pressed.delete(key);
      }
    }
    this.emitPointer(null);
  }

  private async ensureXRCompatibleContext(): Promise<void> {
    const gl = this.renderer.getContext() as WebGL2RenderingContext & {
      makeXRCompatible?: () => Promise<void>;
    };
    if (gl.getContextAttributes()?.xrCompatible === true && !gl.isContextLost()) {
      return;
    }
    if (typeof gl.makeXRCompatible !== 'function') return;

    let restoredResolve: (() => void) | null = null;
    const restoredPromise = new Promise<void>((resolve) => {
      restoredResolve = resolve;
    });
    const onRestored = () => {
      restoredResolve?.();
    };
    this.canvas.addEventListener('webglcontextrestored', onRestored, { once: true });

    try {
      await gl.makeXRCompatible();
      if (gl.isContextLost()) {
        await Promise.race([
          restoredPromise,
          new Promise<void>((_, reject) =>
            window.setTimeout(
              () => reject(new Error('Timed out waiting for WebGL context restore after makeXRCompatible()')),
              3000,
            ),
          ),
        ]);
      }
    } finally {
      this.canvas.removeEventListener('webglcontextrestored', onRestored);
    }
  }

  private tryConfigureUnderlayLayers(session: XRSession): void {
    if (!hasXRLayerFeature(session as unknown as { enabledFeatures?: Iterable<string> })) {
      console.info('[vr-lobby][xr] "layers" feature not enabled; using VideoTexture fallback');
      return;
    }

    const binding = this.xrBinding;
    const refSpace = this.xrRefSpace;
    const anySession = session as unknown as {
      renderState?: { layers?: XRLayer[] };
      updateRenderState?: (state: { layers?: XRLayer[] }) => void;
    };
    if (!binding || !refSpace || typeof anySession.updateRenderState !== 'function') {
      return;
    }

    const baseLayer =
      typeof this.renderer.xr.getBaseLayer === 'function'
        ? (this.renderer.xr.getBaseLayer() as unknown as XRLayer | null)
        : null;
    const projection = (
      baseLayer && 'blendTextureSourceAlpha' in baseLayer
        ? baseLayer
        : anySession.renderState?.layers?.find((l) => 'blendTextureSourceAlpha' in l)
    ) as (XRLayer & { blendTextureSourceAlpha: boolean }) | undefined;
    if (!projection) return;

    const refFromWorld = this.tmpMat.copy(this.xrRig.matrixWorld).invert();
    const head = this.getListenerPose().pos.clone();
    const layers = this.screens.createLayers(binding, refSpace, refFromWorld, head);
    this.layerSyncedRigVersion = this.rigVersion;

    // Set even with no screen left, so that the layers that were destroyed are not composed again.
    projection.blendTextureSourceAlpha = true;
    layers.push(projection);
    try {
      anySession.updateRenderState({ layers });
      console.info('[vr-lobby][xr] layers set; layerCount=', layers.length);
    } catch (err) {
      console.warn('[LobbyScene] Failed to submit XRQuadLayer underlay stack:', err);
      this.screens.clearLayers();
    }
  }

  private renderFrame(timeMs: number, xrFrame?: XRFrame | null): void {
    const startMs = performance.now();
    const dtSec = Math.min(0.1, Math.max(0.001, (timeMs - this.lastFrameMs) / 1000));
    this.lastFrameMs = timeMs;

    if (xrFrame && this.xrSession) {
      this.xrFrameCount++;
      this.updateXR(xrFrame, this.xrSession, dtSec);
    } else if (!this.xrSession) {
      this.updatePreviewCamera(dtSec);
    }

    this.pointerPulse = Math.max(0, this.pointerPulse - dtSec * 5);
    this.localPointerDot.scale.setScalar(1 + this.pointerPulse * 1.4);

    // Screens that came, went or were put down elsewhere: their layers are made again, in the new order.
    if (this.xrSession && this.xrBinding && (this.screens.layersDirty || this.holds.moved) && this.holds.size === 0) {
      // Also where there are no layers to make: once is enough to find that out.
      this.holds.moved = this.screens.layersDirty = false;
      this.tryConfigureUnderlayLayers(this.xrSession);
    }
    this.screens.update(this.renderer, xrFrame ?? null, this.xrBinding);

    this.callbacks.onFrame(dtSec, timeMs, xrFrame ?? null, this.xrBinding);
    this.backdrop.update(dtSec, this.renderer);
    if (!this.renderer.xr.isPresenting && !this.enteringVR) this.backdrop.renderNextThumbnail(this.renderer);
    this.renderer.render(this.scene, this.camera);
    this.callbacks.onFrameDone?.(timeMs, performance.now() - startMs, xrFrame?.session.frameRate ?? null);
    this.afterFrame?.();
  }

  // --- WebXR per-frame tracking, locomotion, hands and pointing ---

  private updateXR(frame: XRFrame, session: XRSession, dtSec: number): void {
    const refSpace = this.xrRefSpace;
    if (!refSpace) return;

    const viewerPose = frame.getViewerPose(refSpace);
    if (viewerPose) {
      const t = viewerPose.transform;
      this.headLocalPos.set(t.position.x, t.position.y, t.position.z);
      this.headLocalQuat.set(t.orientation.x, t.orientation.y, t.orientation.z, t.orientation.w);
      if (this.needsRecenter) {
        // Anchor the tracked head to the seat, wherever the player physically is in the room.
        this.rigPose = recenterRig(
          [t.position.x, t.position.y, t.position.z],
          yawFromQuat([t.orientation.x, t.orientation.y, t.orientation.z, t.orientation.w]),
        );
        this.rigPose = moveRig(this.rigPose, [0, this.locomotion.settings.heightCm / 100, 0]);
        this.needsRecenter = false;
        this.applyRig();
      }
    }

    this.wristMenu.update(dtSec, this.localHands, this.headLocalPos, {
      left: this.handBusy('left'),
      right: this.handBusy('right'),
    });

    let moveX = 0;
    let moveY = 0;
    let turnX = 0;
    let scrollY = 0;
    let recenterButton = false;
    const moveSide = this.locomotion.settings.sticks;
    const turnSide = otherHand(moveSide);
    this.moveHandYaw = null;
    const grouped = selectXRInputSources(session.inputSources);

    for (const side of ['left', 'right'] as const) {
      const { handSource, gamepadSource, pointerSource } = grouped[side];

      const hand = handSource ? this.readHand(frame, handSource, refSpace, side) : null;
      this.localHands[side] = hand;
      if (hand) this.handVisuals[side].setPose(hand);
      else this.handVisuals[side].hide();
      this.placeHand(side, hand, pointerSource !== null && isBareHand(pointerSource));

      if (pointerSource) this.updatePointerSource(frame, pointerSource, refSpace, side);
      else this.dropPointer(side);
      // A controller that vanished can no longer be holding anything.
      if (!handSource && !pointerSource) this.letGoWithHand(side);

      const triggerSrc = gamepadSource ?? pointerSource ?? handSource;
      if (triggerSrc) {
        const pull = readTrigger(triggerSrc);
        this.setLeftInput(side, { pulled: pull === null ? null : nextTriggerState(this.leftInput[side].pulled, pull) });
      } else {
        this.setLeftInput(side, { pulled: null, selected: false });
      }

      // One stick walks or teleports (the left one, unless swapped). The other turns (X) and, while its
      // hand is aimed at a screen or either hand at the agent's panel, acts as its scroll wheel (Y). While it scrolls, it does not turn
      // (ScrollLock); a sideways push still does, so a controller resting on a screen never blocks it.
      // Holding either thumbstick in (xr-standard button 3) for ~0.5 s recalibrates height + seat in VR.
      if (gamepadSource?.gamepad?.buttons[3]?.pressed) recenterButton = true;
      this.setTalkButton(side, readTalkButton(gamepadSource));
      const stick = this.freeStick(side, readThumbstick(gamepadSource?.gamepad?.axes), dtSec);
      if (side === moveSide) {
        moveX += stick.x;
        moveY += stick.y;
      } else {
        turnX += stick.x;
        scrollY += stick.y;
      }
    }
    const onPanel = this.updatePanelPointer();
    turnX = this.scrollLock.turn(turnX, scrollY, onPanel, this.pointerSources[turnSide].hit);
    if (onPanel && !this.pointerSources[turnSide].hit && scrollY !== 0) {
      this.agentPanel?.scroll(scrollY * PANEL_SCROLL_PX_PER_SEC * dtSec);
    }

    const hold = stepHoldTrigger(recenterButton, dtSec, this.recenterHoldSec, this.recenterTriggered);
    this.recenterHoldSec = hold.heldSec;
    this.recenterTriggered = hold.triggered;
    if (hold.fired) {
      this.needsRecenter = true;
      this.callbacks.onXRReset?.();
    }

    this.dragHeldScreens();
    this.applyLocomotion(moveSide, moveX, moveY, turnX, dtSec);
    this.updatePointerOutput(turnSide, this.holds.has(turnSide) ? 0 : scrollY, dtSec);

    this.screens.syncLayers(() => this.tmpMat.copy(this.xrRig.matrixWorld).invert(), this.layerSyncedRigVersion !== this.rigVersion);
    this.layerSyncedRigVersion = this.rigVersion;
  }

  private dragHeldScreens(): void {
    for (const side of ['left', 'right'] as const) {
      const ps = this.pointerSources[side];
      for (const button of ['left', 'right'] as const) {
        const distance = this.holds.drag(`${side}:${button}`, ps.rayOrigin, ps.rayDir);
        if (distance === null) continue;
        ps.hitPoint.copy(ps.rayDir).multiplyScalar(distance).add(ps.rayOrigin);
        this.drawLaser(side);
      }
    }
  }

  /** A stick of a hand that carries something turns or pushes that, and does not also walk or turn the player. */
  private freeStick(side: Handedness, stick: { x: number; y: number }, dtSec: number): { x: number; y: number } {
    return this.gizmos?.stick(side, stick.x, stick.y, dtSec) ? { x: 0, y: 0 } : stick;
  }

  /** Where the hand is, for what can be taken or touched. */
  private placeHand(side: Handedness, hand: HandPose | null, bare: boolean): void {
    if (!hand) {
      this.interactable?.setLocalHand(side, null, null);
      this.gizmos?.setLocalHand(side, null, bare);
      return;
    }
    const at = this.tmpHandPos.set(hand.wristPos[0], hand.wristPos[1], hand.wristPos[2]).applyMatrix4(this.xrRig.matrixWorld);
    const turn = this.tmpHandQuat.set(hand.wristQuat[0], hand.wristQuat[1], hand.wristQuat[2], hand.wristQuat[3]).premultiply(this.xrRig.quaternion);
    this.gizmos?.setLocalHand(side, at, bare);
    this.interactable?.setLocalHand(side, at, turn);
  }

  private readHand(
    frame: XRFrame,
    source: XRInputSource,
    refSpace: XRReferenceSpace,
    side: Handedness,
  ): HandPose | null {
    const out = this.localHandScratch[side];
    const handFrame = frame as unknown as XRHandFrame;
    if (source.hand) {
      const fromFill = Boolean(
        handFrame.fillPoses && source.hand.size === HAND_JOINT_COUNT && source.hand.keys().next().value === 'wrist',
      );
      const wristSpace = fromFill || !handFrame.getJointPose ? undefined : source.hand.get('wrist');
      const wrist = wristSpace ? handFrame.getJointPose?.(wristSpace, refSpace) : undefined;
      if ((fromFill || wrist) && this.readJointPositions(handFrame, source.hand, refSpace)) {
        out.wristPos[0] = this.jointPositions[0]; out.wristPos[1] = this.jointPositions[1]; out.wristPos[2] = this.jointPositions[2];
        if (fromFill) wristQuatFromJointMatrices(this.jointMatrices, out.wristQuat);
        else { const o = wrist!.transform.orientation; out.wristQuat[0] = o.x; out.wristQuat[1] = o.y; out.wristQuat[2] = o.z; out.wristQuat[3] = o.w; }
        out.joints = jointsRelativeToWrist(this.jointPositions, out.wristQuat, this.localJointScratch[side]);
        return out;
      }
    }
    // Controller (or a hand whose skeleton is momentarily untracked): grip pose only.
    const space = source.gripSpace ?? (source.hand ? undefined : source.targetRaySpace);
    const pose = space ? frame.getPose(space, refSpace) : undefined;
    if (!pose) return null;
    const p = pose.transform.position;
    const o = pose.transform.orientation;
    out.wristPos[0] = p.x;
    out.wristPos[1] = p.y;
    out.wristPos[2] = p.z;
    out.wristQuat[0] = o.x;
    out.wristQuat[1] = o.y;
    out.wristQuat[2] = o.z;
    out.wristQuat[3] = o.w;
    out.joints = null;
    return out;
  }

  private readJointPositions(frame: XRHandFrame, hand: XRHand, refSpace: XRReferenceSpace): boolean {
    if (hand.size !== HAND_JOINT_COUNT) return false;
    if (frame.fillPoses) {
      if (!frame.fillPoses(hand.values(), refSpace, this.jointMatrices)) return false;
      for (let j = 0; j < HAND_JOINT_COUNT; j++) {
        this.jointPositions[j * 3] = this.jointMatrices[j * 16 + 12];
        this.jointPositions[j * 3 + 1] = this.jointMatrices[j * 16 + 13];
        this.jointPositions[j * 3 + 2] = this.jointMatrices[j * 16 + 14];
      }
      return true;
    }
    let j = 0;
    for (const space of hand.values()) {
      const pose = frame.getJointPose?.(space, refSpace);
      if (!pose) return false;
      this.jointPositions[j * 3] = pose.transform.position.x;
      this.jointPositions[j * 3 + 1] = pose.transform.position.y;
      this.jointPositions[j * 3 + 2] = pose.transform.position.z;
      j++;
    }
    return true;
  }

  /**
   * Gives the panel's one pointer to the hand that holds something on it, else to one that aims at it, the
   * right one first. True while a hand aims at it.
   */
  private updatePanelPointer(): boolean {
    const panel = this.agentPanel;
    if (!panel) return false;
    const { left, right } = this.pointerSources;
    const held = this.panelHeld === 'left' || this.panelHeld === 'right' ? this.pointerSources[this.panelHeld] : null;
    const source = held ? (held.onPanel ? held : null) : right.onPanel ? right : left.onPanel ? left : null;
    if (source) panel.aim(source.rayOrigin, source.rayDir);
    else panel.clearAim();
    return left.onPanel || right.onPanel;
  }

  /** Holding a cartridge or a button down on a screen or on the agent's panel. */
  private handBusy(side: Handedness): boolean {
    if (this.panelHeld === side) return true;
    if (this.pressed.has(`xr:${side}:left`) || this.pressed.has(`xr:${side}:right`)) return true;
    return this.holds.has(side) || this.gizmos?.isHolding(side) === true || this.grabs.has(`${side}:left`) || this.grabs.has(`${side}:right`);
  }

  /** A hand that points at nothing this frame. */
  private dropPointer(side: Handedness): void {
    const ps = this.pointerSources[side];
    this.lasers[side].visible = false;
    ps.tracked = ps.onMenu = ps.onPanel = false;
    ps.hit = null;
    ps.control = null;
    this.wristMenu.clearAim(side);
    this.interactable?.clearAim(side);
    this.gizmos?.clearAim(side);
  }

  private letGoWithHand(side: Handedness): void {
    for (const key of [...this.grabs]) {
      if (!key.startsWith(`${side}:`)) continue;
      this.grabs.delete(key);
      this.interactable?.release(side);
    }
    for (const button of ['left', 'right'] as const) {
      this.holds.letGo(`${side}:${button}`);
      this.gizmos?.release(side, button);
    }
  }

  private updatePointerSource(
    frame: XRFrame,
    source: XRInputSource,
    refSpace: XRReferenceSpace,
    side: Handedness,
  ): void {
    const ps = this.pointerSources[side];
    const laser = this.lasers[side];
    const rayPose = frame.getPose(source.targetRaySpace, refSpace);
    ps.onMenu = false;
    ps.onPanel = ps.tracked = false;
    ps.control = null;
    // The hand wearing the open menu is turned to the face, so its own ray points nowhere useful.
    if (!rayPose || this.wristMenu.side === side) {
      this.wristMenu.clearAim(side);
      ps.hit = null;
      laser.visible = false;
      this.interactable?.clearAim(side);
      this.gizmos?.clearAim(side);
      return;
    }
    const p = rayPose.transform.position;
    const o = rayPose.transform.orientation;
    if (side === this.locomotion.settings.sticks) this.moveHandYaw = yawFromQuat([o.x, o.y, o.z, o.w]);
    ps.rayOrigin.set(p.x, p.y, p.z);
    ps.tracked = true;
    this.tmpDir.set(0, 0, -1).applyQuaternion(this.tmpQuat.set(o.x, o.y, o.z, o.w));
    // The wrist menu lives in the tracking frame; the rest of the room is in world space.
    let menuDist: number | null = null;
    if (this.handBusy(side)) this.wristMenu.clearAim(side);
    else menuDist = this.wristMenu.aim(side, ps.rayOrigin, this.tmpDir);
    ps.rayOrigin.applyMatrix4(this.xrRig.matrixWorld);
    this.tmpDir.applyQuaternion(this.xrRig.quaternion);
    ps.rayDir.copy(this.tmpDir);
    if (menuDist !== null) {
      ps.onMenu = true;
      ps.hit = null;
      ps.hitPoint.copy(this.tmpDir).multiplyScalar(menuDist).add(ps.rayOrigin);
      this.interactable?.clearAim(side);
      this.gizmos?.clearAim(side);
      this.drawLaser(side);
      return;
    }
    if (this.aimAtGizmo(side, ps)) return;
    // The agent's panel is drawn through whatever stands in front of it, so it is also hit through that.
    // A hand that carries something, or drags on a screen, goes on doing so; one that holds the panel
    // reaches nothing else until it lets go.
    const holdsPanel = this.panelHeld === side;
    const panelDist = holdsPanel || !this.handBusy(side) ? (this.agentPanel?.intersect(ps.rayOrigin, this.tmpDir, holdsPanel) ?? null) : null;
    if (panelDist !== null || holdsPanel) {
      ps.hit = null;
      this.interactable?.clearAim(side);
      ps.onPanel = panelDist !== null;
      if (panelDist !== null) {
        ps.hitPoint.copy(this.tmpDir).multiplyScalar(panelDist).add(ps.rayOrigin);
        this.drawLaser(side);
      } else {
        laser.visible = false;
      }
      return;
    }
    // A hand that holds a screen's corner reaches nothing else until it lets go.
    if (this.holds.has(side)) {
      ps.hit = null;
      this.interactable?.clearAim(side);
      return;
    }
    this.aimAtRoom(side, ps);
  }

  /** A gizmo and its menu go before what is behind them. A hand busy elsewhere reaches neither. */
  private aimAtGizmo(side: Handedness, ps: (typeof this.pointerSources)[Handedness]): boolean {
    let distance: number | null = null;
    // A question only the player may answer goes before every gizmo.
    const asked = !this.gizmos?.isHolding(side) && this.agentPanel?.covers?.(ps.rayOrigin, this.tmpDir) === true;
    if (!asked && (this.gizmos?.isHolding(side) || !this.handBusy(side))) distance = this.gizmos?.aim(side, ps.rayOrigin, this.tmpDir) ?? null;
    else this.gizmos?.clearAim(side);
    if (distance === null) return false;
    ps.hit = null;
    ps.hitPoint.copy(this.tmpDir).multiplyScalar(distance).add(ps.rayOrigin);
    this.interactable?.clearAim(side);
    this.drawLaser(side);
    return true;
  }

  /** The screens, and what can be grabbed: whichever of the two is nearer. */
  private aimAtRoom(side: Handedness, ps: (typeof this.pointerSources)[Handedness]): void {
    this.aimAtScreens(ps);

    // A cartridge (or, while carrying one, the console) nearer than the screen takes the pointer.
    const screenDist = ps.hit || ps.control ? ps.hitPoint.distanceTo(ps.rayOrigin) : Infinity;
    const objectDist = this.interactable?.aim(side, ps.rayOrigin, this.tmpDir) ?? null;
    let onObject = false;
    // What a hand carries keeps its pointer, also when it passes behind a screen.
    if (objectDist !== null && (objectDist < screenDist || this.interactable?.isHolding?.(side))) {
      onObject = true;
      ps.hit = null;
      ps.control = null;
      ps.hitPoint.copy(this.tmpDir).multiplyScalar(objectDist).add(ps.rayOrigin);
    } else if (objectDist !== null) {
      this.interactable?.clearAim(side);
    }

    if (ps.hit !== null || ps.control !== null || onObject) this.drawLaser(side);
    else this.lasers[side].visible = false;
  }

  /** What on the screens the pointer's ray (`tmpDir`, in the world) reaches. */
  private aimAtScreens(ps: (typeof this.pointerSources)[Handedness]): void {
    const target = this.screens.hitTest(ps.rayOrigin, this.tmpDir);
    ps.hit = target?.part === 'body' ? { screen: target.owner, id: target.id, u: target.u, v: target.v } : null;
    ps.control = target && target.part !== 'body' ? target : null;
    if (target) ps.hitPoint.copy(this.tmpDir).multiplyScalar(target.distance).add(ps.rayOrigin);
    // A button just went down on a screen: hold the pointer there until the hand clearly moves away.
    if (ps.anchor) {
      if (rayHoldsAnchor(ps.rayOrigin, this.tmpDir, ps.anchor.point)) {
        ps.hit = { ...ps.anchor.hit };
        ps.control = null;
        ps.hitPoint.copy(ps.anchor.point);
      } else {
        ps.anchor = null;
      }
    }
  }

  private drawLaser(side: Handedness): void {
    const { rayOrigin, hitPoint } = this.pointerSources[side];
    const attr = this.lasers[side].geometry.getAttribute('position') as THREE.BufferAttribute;
    attr.setXYZ(0, rayOrigin.x, rayOrigin.y, rayOrigin.z);
    attr.setXYZ(1, hitPoint.x, hitPoint.y, hitPoint.z);
    attr.needsUpdate = true;
    this.lasers[side].visible = true;
  }

  private applyLocomotion(side: Handedness, moveX: number, moveY: number, turnX: number, dtSec: number): void {
    const { rayOrigin, rayDir } = this.pointerSources[side];
    const yaw = this.moveHandYaw;
    // A hand that wears the menu or carries something is not for pointing.
    const free = this.wristMenu.side !== side && !this.handBusy(side);
    const rig = this.locomotion.update({
      rig: this.rigPose,
      headPos: this.headLocalPos,
      headQuat: this.headLocalQuat,
      rigMatrix: this.xrRig.matrixWorld,
      seatYaw: getSeatAnchor(this.currentLayout, this.localSeatIndex).yawRad,
      moveX,
      moveY,
      turnX,
      hand: yaw === null ? null : { origin: rayOrigin, direction: rayDir, yaw, free },
      dtSec,
    });
    if (!rig) return;
    this.rigPose = rig;
    this.applyRig();
  }

  private updatePointerOutput(scrollSide: Handedness, scrollY: number, dtSec: number): void {
    // Prefer a hand that is holding a button, then the right hand.
    let active: Handedness | null = null;
    for (const side of ['right', 'left'] as const) {
      if (this.pressed.has(`xr:${side}:left`) || this.pressed.has(`xr:${side}:right`)) {
        active = side;
        break;
      }
    }
    if (!active) {
      active = this.pointerSources.right.hit ? 'right' : this.pointerSources.left.hit ? 'left' : null;
    }
    const hit = active ? this.pointerSources[active].hit : null;
    this.emitPointer(hit);

    const scrollHit = this.pointerSources[scrollSide].hit;
    if (scrollHit && scrollY !== 0) {
      this.scrollAccum += -scrollY * SCROLL_NOTCHES_PER_SEC * dtSec;
      if (Math.abs(this.scrollAccum) >= 0.25) {
        this.callbacks.onScreenScroll?.(scrollHit, this.scrollAccum);
        this.scrollAccum = 0;
      }
    } else {
      this.scrollAccum = 0;
    }
  }

  /** Briefly enlarges the local pointer dot so a click is visibly registered. */
  private pulsePointer(): void {
    this.pointerPulse = 1;
  }

  private emitPointer(hit: ScreenHit | null): void {
    const prev = this.lastEmittedHit;
    if (hit) {
      this.localPointerDot.visible = this.screens.placeDot(this.localPointerDot, hit.screen, hit.id, hit.u, hit.v);
    } else {
      this.localPointerDot.visible = false;
    }
    if (hit === null && prev === null) return;
    if (hit && prev && hit.screen === prev.screen && hit.id === prev.id && hit.u === prev.u && hit.v === prev.v) return;
    this.lastEmittedHit = hit ? { ...hit } : null;
    this.callbacks.onScreenPointer?.(this.lastEmittedHit);
  }

  private onXRSelect(ev: XRInputSourceEvent, down: boolean): void {
    const side = resolveHandedness(ev.inputSource.handedness);
    if (side) this.setLeftInput(side, { selected: down });
  }

  /**
   * The left button is down while the trigger is pulled far enough or WebXR reports a select.
   * On some controllers (Valve Index) select only fires at the trigger's physical click.
   */
  private setLeftInput(side: Handedness, change: { pulled?: boolean | null; selected?: boolean }): void {
    const state = this.leftInput[side];
    const wasDown = state.pulled === true || state.selected;
    Object.assign(state, change);
    const down = state.pulled === true || state.selected;
    if (down !== wasDown) this.onXRButton(side, 'left', down);
  }

  private setTalkButton(side: Handedness, pressed: boolean | null): void {
    const was = this.talkButton[side];
    const now = nextTalkButton(was, pressed);
    this.talkButton[side] = now;
    if ((now === true) !== (was === true)) this.callbacks.onTalkButton?.(side, now === true, this.pointerSources[side].hit?.screen ?? null);
  }

  /** A button that went down on the wrist menu or on a panel in the room; false when it is for neither. */
  private pressOnMenuOrPanel(side: Handedness, button: ScreenButton): boolean {
    const ps = this.pointerSources[side];
    // The wrist menu takes the buttons of the hand pointing at it, and of the hand wearing it.
    if (ps.onMenu || this.wristMenu.side === side) {
      if (ps.onMenu && button === 'left') {
        this.gizmos?.pull(null);
        this.wristMenu.press();
        this.gizmos?.carry(side, ps.rayOrigin, ps.hitPoint);
      }
      return true;
    }
    // Then the agent's panel. Its pointer may be with the other hand: it moves to the one that presses.
    if (!ps.onPanel || !this.agentPanel) return false;
    if (button === 'left' && this.panelHeld === null) {
      this.panelHeld = side;
      this.agentPanel.aim(ps.rayOrigin, ps.rayDir);
      this.agentPanel.press();
    }
    return true;
  }

  private onXRButton(side: Handedness, button: ScreenButton, down: boolean): void {
    const key = `xr:${side}:${button}`;
    if (down && this.gizmos?.press(side, button)) return;
    if (down && this.pressOnMenuOrPanel(side, button)) return;
    if (!down && button === 'left') this.wristMenu.release(side);
    if (!down && this.gizmos?.release(side, button)) return;
    if (!down && button === 'left' && this.panelHeld === side) {
      this.panelHeld = null;
      this.agentPanel?.release();
      return;
    }
    // Trigger, pinch or grip on a cartridge picks it up; letting go drops it.
    const grabKey = `${side}:${button}`;
    if (!down && this.holds.letGo(grabKey)) return;
    const control = this.pointerSources[side].control;
    if (down && control) {
      this.holds.press(grabKey, control, this.pointerSources[side].rayOrigin, this.pointerSources[side].rayDir);
      return;
    }
    if (down && this.interactable?.press(side)) {
      this.grabs.add(grabKey);
      return;
    }
    if (!down && this.grabs.delete(grabKey)) {
      if (![...this.grabs].some((k) => k.startsWith(`${side}:`))) this.interactable?.release(side);
      return;
    }
    if (down) {
      const hit = this.pointerSources[side].hit;
      if (!hit) return;
      this.pressed.set(key, { ...hit });
      const ps = this.pointerSources[side];
      ps.anchor = { hit: { ...hit }, point: ps.hitPoint.clone() };
      this.pulsePointer();
      this.callbacks.onScreenButton?.(hit, button, true);
    } else {
      const start = this.pressed.get(key);
      if (!start) return;
      this.pressed.delete(key);
      // Release where the pointer is now if it is still on the same screen (drag), else where it started.
      const now = this.pointerSources[side].hit;
      this.callbacks.onScreenButton?.(now && now.screen === start.screen && now.id === start.id ? now : start, button, false);
      if (!this.handBusy(side)) this.pointerSources[side].anchor = null;
    }
  }

  // --- Flatscreen first-person preview ---

  private updatePreviewCamera(dtSec: number): void {
    const step = 1.65 * dtSec;
    let fwd = 0;
    let strafe = 0;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) fwd += step;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) fwd -= step;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) strafe += step;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) strafe -= step;
    if (this.keys.has('KeyE')) this.previewHeight = Math.min(1.5, this.previewHeight + step * 0.7);
    if (this.keys.has('KeyQ')) this.previewHeight = Math.max(-1.0, this.previewHeight - step * 0.7);

    if (fwd !== 0 || strafe !== 0) {
      const yaw = this.rigPose.yawRad;
      this.rigPose = moveRig(this.rigPose, [
        -Math.sin(yaw) * fwd + Math.cos(yaw) * strafe,
        0,
        -Math.cos(yaw) * fwd - Math.sin(yaw) * strafe,
      ]);
      this.applyRig();
    }

    this.camera.position.set(0, this.previewHeight, 0);
    this.camera.quaternion.setFromEuler(this.tmpEuler.set(this.previewPitch, 0, 0));
    this.headLocalPos.copy(this.camera.position);
    this.headLocalQuat.copy(this.camera.quaternion);
  }

  /** Sets `tmpVec` / `tmpDir` to the world ray under the mouse; false when there is no canvas area. */
  private flatRay(e: { clientX: number; clientY: number }): boolean {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
    this.camera.updateMatrixWorld(true);
    this.camera.getWorldPosition(this.tmpVec);
    this.tmpDir.set(ndcX, ndcY, 0.5).unproject(this.camera).sub(this.tmpVec).normalize();
    return true;
  }

  private flatTarget(e: { clientX: number; clientY: number }): ScreenTarget | null {
    return this.flatRay(e) ? this.screens.hitTest(this.tmpVec, this.tmpDir) : null;
  }

  private flatHitTest(e: { clientX: number; clientY: number }): ScreenHit | null {
    const target = this.flatTarget(e);
    return target?.part === 'body' ? { screen: target.owner, id: target.id, u: target.u, v: target.v } : null;
  }

  private takesClicks(hit: ScreenHit): boolean {
    return hit.screen === 'local' && this.screens.controllable.has(hit.id);
  }

  /** Points the mouse at the gizmos and their menu; true when it is on one. */
  private flatAimGizmo(e: { clientX: number; clientY: number }): boolean {
    return this.flatRay(e) && (this.gizmos?.aim('flat', this.tmpVec, this.tmpDir) ?? null) !== null;
  }

  /** Points the mouse at the grabbable objects; true when it is on one. */
  private flatAimObjects(e: { clientX: number; clientY: number }): boolean {
    if (!this.interactable) return false;
    if (this.flatRay(e)) {
      const distance = this.interactable.aim('flat', this.tmpVec, this.tmpDir);
      // As in VR, a screen in front of it gets the pointer.
      if (distance !== null) {
        const onScreen = this.screens.hitTest(this.tmpVec, this.tmpDir);
        if (!onScreen || this.interactable.isHolding?.('flat') || distance < onScreen.distance) return true;
      }
    }
    this.interactable.clearAim('flat');
    return false;
  }

  /** Points the mouse at the agent's panel; true when it is on it. */
  private flatAimPanel(e: { clientX: number; clientY: number }): boolean {
    if (!this.agentPanel) return false;
    if (this.flatRay(e) && this.agentPanel.aim(this.tmpVec, this.tmpDir) !== null) return true;
    this.agentPanel.clearAim();
    return false;
  }

  private bindInput(canvas: HTMLCanvasElement): void {
    const onResize = () => {
      if (this.xrSession) return;
      this.camera.aspect = window.innerWidth / window.innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (e.code === 'KeyR' && !e.repeat) {
        this.recenter();
        this.callbacks.onXRReset?.();
      }
      this.keys.add(e.code);
    };
    const onKeyUp = (e: KeyboardEvent) => this.keys.delete(e.code);
    // The key-up goes elsewhere when the window loses focus (Alt+Tab), which would leave it held.
    const onBlur = () => this.keys.clear();
    const flatButton = (e: PointerEvent): ScreenButton | null =>
      e.button === 0 ? 'left' : e.button === 2 ? 'right' : null;
    const onPointerDown = (e: PointerEvent) => {
      if (e.target !== canvas || this.xrSession) return;
      const pressed = flatButton(e);
      this.flatAimGizmo(e);
      if (pressed && this.gizmos?.press('flat', pressed)) {
        e.preventDefault();
        return;
      }
      if (this.flatAimPanel(e)) {
        if (e.button === 0 && this.agentPanel?.press()) this.panelHeld = 'flat';
        e.preventDefault();
        return;
      }
      // Clicking a cartridge moves it to the console (or back) instead of looking around; things of
      // the agent world are dragged, and thrown on letting go.
      if (e.button === 0 && this.flatAimObjects(e) && this.interactable?.press('flat')) {
        this.flatGrab = true;
        e.preventDefault();
        return;
      }
      const target = this.flatTarget(e);
      if (e.button === 0 && target && target.part !== 'body') {
        this.holds.press('flat:left', target, this.tmpVec, this.tmpDir);
        e.preventDefault();
        return;
      }
      const hit = this.flatHitTest(e);
      const button = flatButton(e);
      if (hit && button && this.takesClicks(hit)) {
        // Clicking a controllable screen drives that desktop instead of looking around.
        this.pressed.set(`flat:${button}`, hit);
        this.pulsePointer();
        this.callbacks.onScreenButton?.(hit, button, true);
        e.preventDefault();
        return;
      }
      this.dragging = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
    };
    const onPointerMove = (e: PointerEvent) => {
      if (this.xrSession) return;
      if (this.dragging) {
        const dx = e.clientX - this.lastPointerX;
        const dy = e.clientY - this.lastPointerY;
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;
        // The flatscreen head sits on the rig origin, so yawing the rig turns in place.
        this.rigPose = { position: this.rigPose.position, yawRad: this.rigPose.yawRad - dx * 0.004 };
        this.previewPitch = Math.max(-1.2, Math.min(1.2, this.previewPitch - dy * 0.004));
        this.applyRig();
        return;
      }
      if (this.holds.has('flat')) {
        if (this.flatRay(e)) this.holds.drag('flat:left', this.tmpVec, this.tmpDir);
        return;
      }
      if (this.gizmos?.isHolding('flat')) {
        this.flatAimGizmo(e);
        return;
      }
      if (this.panelHeld === 'flat') {
        this.flatAimPanel(e);
        return;
      }
      if (e.target !== canvas) this.gizmos?.clearAim('flat');
      else if (this.pressed.size === 0 && !this.flatGrab && this.flatAimGizmo(e)) {
        this.agentPanel?.clearAim();
        this.interactable?.clearAim('flat');
        this.canvas.style.cursor = 'pointer';
        this.flatHit = null;
        this.emitPointer(null);
        return;
      }
      if (e.target === canvas && this.pressed.size === 0 && !this.flatGrab && this.flatAimPanel(e)) {
        this.interactable?.clearAim('flat');
        this.canvas.style.cursor = 'pointer';
        this.flatHit = null;
        this.emitPointer(null);
        return;
      }
      if (e.target !== canvas) this.agentPanel?.clearAim();
      const onObject = e.target === canvas && this.pressed.size === 0 && this.flatAimObjects(e);
      if (e.target !== canvas) this.interactable?.clearAim('flat');
      this.canvas.style.cursor = onObject ? 'pointer' : '';
      this.flatHit = !onObject && (e.target === canvas || this.pressed.size > 0) ? this.flatHitTest(e) : null;
      this.emitPointer(this.flatHit);
    };
    const onPointerUp = (e: PointerEvent) => {
      this.dragging = false;
      if ((e.button === 0 || e.type === 'pointercancel') && this.holds.letGo('flat:left')) return;
      const released = e.type === 'pointercancel' ? 'left' : flatButton(e);
      if (released && this.gizmos?.release('flat', released)) return;
      if (this.panelHeld === 'flat' && (e.button === 0 || e.type === 'pointercancel')) {
        if (e.type === 'pointercancel') this.agentPanel?.clearAim(); // not a press
        this.panelHeld = null;
        this.agentPanel?.release();
        return;
      }
      if (this.flatGrab && (e.button === 0 || e.type === 'pointercancel')) {
        this.flatGrab = false;
        this.interactable?.release('flat');
      }
      const button = flatButton(e);
      const start = button ? this.pressed.get(`flat:${button}`) : undefined;
      if (button && start) {
        this.pressed.delete(`flat:${button}`);
        const now = this.flatHitTest(e);
        this.callbacks.onScreenButton?.(now && now.screen === start.screen && now.id === start.id ? now : start, button, false);
      }
    };
    const onPointerLeave = () => {
      if (!this.xrSession && this.panelHeld === null) this.agentPanel?.clearAim();
      this.interactable?.clearAim('flat');
      this.gizmos?.clearAim('flat');
      if (this.xrSession || this.pressed.size > 0) return;
      this.flatHit = null;
      this.emitPointer(null);
    };
    const onWheel = (e: WheelEvent) => {
      if (this.xrSession) return;
      const notches = e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? e.deltaY / 100 : e.deltaY / 3;
      if (this.gizmos?.stick('flat', 0, notches, 0)) {
        e.preventDefault();
        return;
      }
      if (this.flatAimPanel(e)) {
        e.preventDefault();
        this.agentPanel?.scroll((e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? e.deltaY / 100 : e.deltaY / 3) * PANEL_SCROLL_PX_PER_NOTCH);
        return;
      }
      const hit = this.flatHitTest(e);
      if (!hit || !this.takesClicks(hit)) return;
      e.preventDefault();
      this.callbacks.onScreenScroll?.(hit, -notches);
    };
    const onContextMenu = (e: MouseEvent) => {
      if (this.flatAimGizmo(e)) return e.preventDefault();
      if (this.agentPanel && this.flatRay(e) && this.agentPanel.intersect(this.tmpVec, this.tmpDir) !== null) return e.preventDefault();
      const hit = this.flatHitTest(e);
      if (hit && this.takesClicks(hit)) e.preventDefault();
    };

    const onContextRestored = () => this.backdrop.restore();
    canvas.addEventListener('webglcontextrestored', onContextRestored);
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointerleave', onPointerLeave);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', onContextMenu);

    this.disposeHandlers.push(() => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContextMenu);
    });
  }

  /**
   * Stops this scene and releases its hold on the immersive session WITHOUT ending it, so the
   * next build's scene can adopt the same session during a live update.
   */
  detachForHandoff(): SceneHandoff {
    const handoff: SceneHandoff = { xrSession: this.xrSession, view: this.viewState };
    this.xrSessionAbort?.abort();
    this.xrSessionAbort = null;
    this.detachThreeXR?.();
    this.detachThreeXR = null;
    this.xrSession = null;
    this.xrBinding = null;
    this.xrRefSpace = null;
    this.dispose();
    return handoff;
  }

  dispose(): void {
    this.renderer.setAnimationLoop(null);
    this.disposeHandlers.forEach((fn) => fn());
    this.disposeHandlers.length = 0;
    this.screens.dispose();
    this.wristMenu.dispose();
    this.locomotion.dispose();
    this.sceneCapture?.dispose();
    this.backdrop.dispose();
    this.handVisuals.left.dispose();
    this.handVisuals.right.dispose();
    for (const mesh of [this.pointerDot, this.localPointerDot]) {
      mesh.geometry.dispose();
      if (Array.isArray(mesh.material)) mesh.material.forEach((m) => m.dispose());
      else mesh.material.dispose();
    }
    for (const laser of [this.lasers.left, this.lasers.right]) {
      laser.geometry.dispose();
      if (Array.isArray(laser.material)) laser.material.forEach((m) => m.dispose());
      else laser.material.dispose();
    }
    this.renderer.dispose();
  }
}
