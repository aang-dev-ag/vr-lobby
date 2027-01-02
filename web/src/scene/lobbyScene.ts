import * as THREE from 'three';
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
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { ScreenHolds, ScreenRoom } from '../screen/screenRoom.ts';
import type { ComfortSettings } from '../xr/comfort.ts';
import { isBareHand, nextTriggerState, readThumbstick, readTrigger } from '../xr/gamepad.ts';
import type { HandPose, Handedness } from '../xr/hands.ts';
import { readTalkButton } from '../xr/talkButton.ts';
import type { QuickSource } from '../xr/quickMenu.ts';
import type { MenuState, MenuTarget } from '../xr/wristMenu.ts';
import { WristMenus } from '../xr/wristMenus.ts';
import { setUiQuality } from '../ui/canvasMaterial.ts';
import { Backdrop } from './backdrops.ts';
import type { ControllerControl, Controllers } from './controllers.ts';
import {
  flatPixelRatioFor,
  parseDisplaySettings,
  resolveGraphicsProfile,
  sameDisplaySettings,
  uiLodBiasFor,
  type DisplaySettings,
} from './displaySettings.ts';
import { FlatInput } from './flatInput.ts';
import { chooseGraphicsProfile, readGpuName, type GraphicsProfile, type GraphicsProfileId } from './graphicsProfile.ts';
import { Locomotion } from './locomotion.ts';
import { makePointerDot } from './pointerMeshes.ts';
import { SceneCapture, type Capture, type CaptureRequest } from './sceneCapture.ts';
import { touchPoints } from './touchTip.ts';
import type {
  LobbySceneCallbacks,
  SceneGizmos,
  SceneHandoff,
  SceneInteractable,
  ScenePanel,
  SceneViewState,
  ScreenHit,
} from './types.ts';
import { XRHands } from './xrHands.ts';
import { otherHand, resolveHandedness, routeGizmoStick, selectXRInputSources, stepHoldTrigger } from './xrInputs.ts';
import { XRPointers } from './xrPointers.ts';
import {
  CLEAR_COLOR_HEX,
  XRSessionHost,
  createXRCompatibleWebGL2Context,
  hasFiniteTransform,
  type XRDiagnostics,
} from './xrSession.ts';

export type {
  LobbySceneCallbacks,
  SceneGizmos,
  SceneHandoff,
  SceneInteractable,
  ScenePanel,
  SceneViewState,
  ScreenButton,
  ScreenHit,
  ScreenId,
} from './types.ts';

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
  /** The lobby's own sky, floor, lights and furniture, which the room of a plugin may have others in place of (plugins/). */
  readonly surroundings = new THREE.Group();
  /** What of them stands in the lobby only, not in the rooms behind its portals: the game table and the boards. */
  readonly furniture = new THREE.Group();
  readonly xrRig = new THREE.Group();
  readonly camera: THREE.PerspectiveCamera;
  readonly screens: ScreenRoom;
  readonly pointerDot: THREE.Mesh;
  /** What of the VR controllers is lent to something in the room (set by the plugins, with which it is fetched). */
  controllers: Controllers | null = null;
  /** Grabbable objects in the room (set by the app). */
  interactable: SceneInteractable | null = null;
  /** The handles of what can be moved (set by the app). */
  gizmos: SceneGizmos | null = null;
  /** The panel of the player's agent (set by the app). */
  agentPanel: ScenePanel | null = null;

  private readonly hardwareProfile: GraphicsProfile;
  private graphicsProfile: GraphicsProfile;
  private displaySettings: DisplaySettings;
  private readonly backdrop: Backdrop;
  private readonly wristMenu: WristMenus;
  private readonly callbacks: LobbySceneCallbacks;
  private readonly holds: ScreenHolds;
  private readonly xr: XRSessionHost;
  private readonly hands: XRHands;
  private readonly pointers: XRPointers;
  private readonly flatInput: FlatInput;
  private readonly localPointerDot: THREE.Mesh;
  private readonly pressed = new Map<string, ScreenHit>();
  /** The hand, or the mouse, whose trigger went down on the agent's panel and is still held. */
  private panelHeld: Handedness | 'flat' | null = null;
  private lastEmittedHit: ScreenHit | null = null;
  private pointerPulse = 0;

  private localSeatIndex = 0;
  private lastFrameMs = performance.now();

  // Seat-local play-space rig + tracked head pose in the rig's frame.
  private rigPose: RigPose = { position: [0, 0, 0], yawRad: 0 };
  private rigVersion = 0;
  private layerSyncedRigVersion = -1;
  private needsRecenter = false;
  private readonly headLocalPos = new THREE.Vector3();
  private readonly headLocalQuat = new THREE.Quaternion();
  private readonly locomotion = new Locomotion();
  private recenterHoldSec = 0;
  private recenterTriggered = false;

  /** Pictures for the player's agent; nothing is made before the first one. */
  private sceneCapture: SceneCapture | null = null;
  /** Runs once, right after the next frame is drawn. */
  private afterFrame: (() => void) | null = null;

  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpFwd = new THREE.Vector3();
  private readonly tmpMat = new THREE.Matrix4();

  constructor(canvas: HTMLCanvasElement, callbacks: LobbySceneCallbacks, initialDisplayStored = '') {
    this.callbacks = callbacks;

    const glContext = createXRCompatibleWebGL2Context(canvas);
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      ...(glContext ? { context: glContext } : {}),
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
    this.hardwareProfile = chooseGraphicsProfile({
      search: window.location.search,
      userAgent: navigator.userAgent,
      gpu: readGpuName(this.renderer.getContext() as WebGL2RenderingContext),
    });
    this.displaySettings = parseDisplaySettings(initialDisplayStored, this.hardwareProfile.id);
    this.graphicsProfile = resolveGraphicsProfile(
      this.hardwareProfile,
      this.displaySettings,
      window.location.search,
    );
    const aniso = Math.min(this.graphicsProfile.maxAnisotropy, this.renderer.capabilities.getMaxAnisotropy());
    setUiQuality({
      anisotropy: aniso,
      lodBias: uiLodBiasFor(this.displaySettings.distanceSharpness),
      smoothCutout: this.displaySettings.antiAliasing !== 'off',
    });
    this.backdrop = new Backdrop(this.graphicsProfile);
    // Reading back shader logs stalls the first frame, which shows as a freeze in a live update.
    this.renderer.debug.checkShaderErrors = import.meta.env.DEV;
    this.renderer.setPixelRatio(flatPixelRatioFor(this.displaySettings.eyeResolution, window.devicePixelRatio || 1));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.xr.enabled = true;
    this.renderer.xr.setReferenceSpaceType('local-floor');
    this.renderer.xr.setFoveation(this.graphicsProfile.foveation);
    // Opaque sky clear alpha=1.0 so XRProjectionLayer blendTextureSourceAlpha punch-through works cleanly.
    this.renderer.setClearColor(CLEAR_COLOR_HEX, 1);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.05, 80);
    this.xrRig.name = 'xr-seat-rig';
    this.xrRig.add(this.camera);
    // Hands and the wrist menu are not in the way of a panel that opens (openSpot.ts).
    this.xrRig.userData.passing = true;
    this.scene.add(this.xrRig);

    this.buildEnvironment();

    this.screens = new ScreenRoom(
      aniso,
      this.graphicsProfile.screenSharpness,
      this.graphicsProfile.screenFilter ?? 'fast',
    );
    this.scene.add(this.screens.group);
    this.holds = new ScreenHolds(this.screens, {
      placed: (id, placement, done) => this.callbacks.onScreenPlaced?.(id, placement, done),
    });

    this.pointerDot = makePointerDot(0xa78bfa);
    this.localPointerDot = makePointerDot(0x7dd3fc);
    this.scene.add(this.pointerDot, this.localPointerDot);

    this.hands = new XRHands(this.xrRig);
    this.wristMenu = new WristMenus((target) =>
      this.callbacks.onWristMenu?.(target),
    );
    this.xrRig.add(this.wristMenu.object, this.locomotion.veil);
    this.scene.add(this.locomotion.aim);

    const sharedTargets = {
      interactable: () => this.interactable,
      gizmos: () => this.gizmos,
      agentPanel: () => this.agentPanel,
    };
    this.pointers = new XRPointers({
      scene: this.scene,
      xrRig: this.xrRig,
      screens: this.screens,
      holds: this.holds,
      wristMenu: this.wristMenu,
      callbacks: this.callbacks,
      pressed: this.pressed,
      ...sharedTargets,
      getMoveHandSide: () => this.locomotion.settings.sticks,
      getPanelHeld: () => this.panelHeld,
      setPanelHeld: (holder) => { this.panelHeld = holder; },
      emitPointer: (hit) => this.emitPointer(hit),
      pulsePointer: () => this.pulsePointer(),
    });

    this.xr = new XRSessionHost({
      canvas,
      renderer: this.renderer,
      camera: this.camera,
      xrRig: this.xrRig,
      graphics: this.graphicsProfile,
      getGraphics: () => this.graphicsProfile,
      clearColorHex: CLEAR_COLOR_HEX,
      screens: this.screens,
      callbacks: this.callbacks,
      getHeadWorldPos: () => this.getListenerPose().pos,
      applyRig: () => this.applyRig(),
      onSelect: (ev, down) => {
        const side = resolveHandedness(ev.inputSource.handedness);
        if (!down || !side || !this.lent(side, 'trigger')) this.pointers.onXRSelect(ev, down);
      },
      onButton: (side, button, down) => {
        if (!down || !this.lent(side, 'grip')) this.pointers.onXRButton(side, button, down);
      },
      onReset: () => {
        this.needsRecenter = true;
        this.callbacks.onXRReset?.();
      },
      onSessionStarted: (recenter) => {
        if (recenter) {
          // Until the first tracked frame arrives, stand on the seat at the shared eye height.
          this.rigPose = { position: [0, -SHARED_EYE_HEIGHT_M, 0], yawRad: 0 };
          this.needsRecenter = true;
        }
        this.applyRig();
      },
      onSessionEnded: () => {
        this.needsRecenter = false;
        this.clearXRInputState();
        // Back on the seat for the flatscreen view.
        this.rigPose = { ...IDENTITY_RIG, position: [0, 0, 0] };
        this.flatInput.previewHeight = 0;
        this.applyRig();
      },
      onContextRestored: () => {
        this.backdrop.restore();
      },
      onLayersSynced: () => {
        this.layerSyncedRigVersion = this.rigVersion;
      },
    });

    this.flatInput = new FlatInput({
      canvas,
      renderer: this.renderer,
      camera: this.camera,
      screens: this.screens,
      holds: this.holds,
      callbacks: this.callbacks,
      pressed: this.pressed,
      ...sharedTargets,
      inVR: () => this.inVR,
      getRigPose: () => this.rigPose,
      setRigPose: (pose) => {
        this.rigPose = pose;
        this.applyRig();
      },
      recenter: () => this.recenter(),
      getPanelHeld: () => this.panelHeld,
      setPanelHeld: (holder) => { this.panelHeld = holder; },
      emitPointer: (hit) => this.emitPointer(hit),
      pulsePointer: () => this.pulsePointer(),
    });

    this.setLocalSeat(0);

    this.flatInput.bind();
    this.renderer.setAnimationLoop((timeMs, xrFrame) => this.renderFrame(timeMs, xrFrame));
  }

  private buildEnvironment(): void {
    this.surroundings.name = 'lobby-surroundings';
    this.scene.add(this.surroundings);
    this.surroundings.add(this.backdrop.group, this.furniture);

    // Soft calm lighting.
    this.surroundings.add(new THREE.HemisphereLight(0xaad5f5, 0x0b1524, 1.05));
    const keyLight = new THREE.DirectionalLight(0xeef6ff, 0.95);
    keyLight.position.set(1.5, 4.0, 2.8);
    this.surroundings.add(keyLight);
  }

  /** The lobby's furniture stands where the players are. */
  get furnished(): boolean { return this.surroundings.visible && this.furniture.visible; }
  get graphics(): GraphicsProfile { return this.graphicsProfile; }
  get hardwareProfileId(): GraphicsProfileId { return this.hardwareProfile.id; }
  get backdropId(): string { return this.backdrop.id; }
  get backdropBaked(): boolean { return this.backdrop.baked; }

  setDisplaySettings(settings: DisplaySettings): void {
    if (sameDisplaySettings(settings, this.displaySettings)) return;
    const prev = this.graphicsProfile;
    const next = resolveGraphicsProfile(this.hardwareProfile, settings, window.location.search);
    const eyeScaleChanged =
      next.eyeWidthPx !== prev.eyeWidthPx ||
      next.maxEyeWidthPx !== prev.maxEyeWidthPx ||
      (next.eyeScale ?? 1) !== (prev.eyeScale ?? 1);
    this.displaySettings = { ...settings };
    this.graphicsProfile = next;
    if (!this.inVR) {
      this.renderer.setPixelRatio(flatPixelRatioFor(settings.eyeResolution, window.devicePixelRatio || 1));
      this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    }
    this.renderer.xr.setFoveation(next.foveation);
    const aniso = Math.min(next.maxAnisotropy, this.renderer.capabilities.getMaxAnisotropy());
    setUiQuality({
      anisotropy: aniso,
      lodBias: uiLodBiasFor(settings.distanceSharpness),
      smoothCutout: settings.antiAliasing !== 'off',
    });
    this.screens.setQuality({
      maxAnisotropy: aniso,
      sharpness: next.screenSharpness,
      filter: next.screenFilter ?? 'fast',
    });
    this.backdrop.setQuality({
      bakeSkies: next.bakeSkies,
      skyFacePx: next.skyFacePx,
      smoothGrid: settings.antiAliasing !== 'off',
    });
    this.xr.applyGraphicsChange(eyeScaleChanged);
  }

  /** The press that is being handled pulled the screen `id` into the room: it is carried until let go. */
  pullScreen(id: string): void {
    this.gizmos?.pull(`screen:${id}`);
  }

  /** Where the open wrist menu is, in the room. */
  wristMenuPoint(): THREE.Vector3 | null {
    this.xrRig.updateMatrixWorld();
    return this.wristMenu.menu.position?.clone().applyMatrix4(this.xrRig.matrixWorld) ?? null;
  }

  get thumbnails(): ReadonlyMap<string, HTMLCanvasElement> {
    return this.backdrop.thumbnails;
  }

  /** Changes the room's surroundings; false when this build does not know `id`. */
  setBackdrop(id: string): boolean {
    if (!this.backdrop.set(id)) return false;
    return true;
  }

  setLocalSeat(seatIndex: number): void {
    this.localSeatIndex = seatIndex;
    this.screens?.setSeat(seatIndex);
    this.applyRig();
  }

  /**
   * Recalibrates the player: back on their seat anchor, facing the seat's forward direction,
   * with their current head height becoming the shared eye height.
   */
  recenter(): void {
    if (this.xr.session) {
      this.needsRecenter = true;
    } else {
      this.rigPose = { position: [0, 0, 0], yawRad: 0 };
      this.flatInput.resetPreview();
      this.applyRig();
    }
  }

  get viewState(): SceneViewState {
    return {
      rigPose: { position: [...this.rigPose.position], yawRad: this.rigPose.yawRad },
      previewPitch: this.flatInput.previewPitch,
      previewHeight: this.flatInput.previewHeight,
    };
  }

  restoreViewState(view: Partial<SceneViewState> | undefined): void {
    if (!view) return;
    const rp = view.rigPose;
    if (rp && Array.isArray(rp.position) && rp.position.length === 3 && Number.isFinite(rp.yawRad)) {
      this.rigPose = { position: [rp.position[0], rp.position[1], rp.position[2]], yawRad: rp.yawRad };
    }
    if (typeof view.previewPitch === 'number') this.flatInput.previewPitch = view.previewPitch;
    if (typeof view.previewHeight === 'number') this.flatInput.previewHeight = view.previewHeight;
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
    const seat = getSeatAnchor(this.localSeatIndex);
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
    if (!this.xr.session) return [null, null];
    // The rig alone: the hands' joints under it are not needed here, and every frame pays for this.
    this.xrRig.updateWorldMatrix(true, false);
    return touchPoints(
      this.xrRig.matrixWorld,
      (['left', 'right'] as const).map((side) => ({
        busy: this.wristMenu.wears(side) || this.pointers.handBusy(side),
        hand: this.hands.local[side],
        controller: this.pointers.trackedOrigin(side),
      })),
    );
  }

  /** Tracked hands relative to the local seat anchor (null when not tracked / not in VR). */
  getSeatLocalHands(): Record<Handedness, HandPose | null> {
    return this.hands.getSeatLocal(this.rigPose);
  }

  get comfort(): Readonly<ComfortSettings> {
    return this.locomotion.settings;
  }

  setComfort(settings: Readonly<ComfortSettings>): void {
    const raisedM = (settings.heightCm - this.locomotion.settings.heightCm) / 100;
    this.locomotion.settings = { ...settings };
    // In VR a change of height shows at once; otherwise it waits for the next time the head is placed.
    if (raisedM !== 0 && this.xr.session && !this.needsRecenter) {
      this.rigPose = moveRig(this.rigPose, [0, raisedM, 0]);
      this.applyRig();
    }
  }

  setWristMenuState(state: MenuState): void {
    this.wristMenu.menu.setState(state);
  }

  /** Gives the menu on the right wrist what its keys go to. */
  setQuickKeys(source: QuickSource): void {
    this.wristMenu.quick.setSource(source);
  }

  /** Tracking-frame position of something on the open wrist menu, for automated tests. */
  wristMenuTarget(target: MenuTarget): number[] | null {
    return this.wristMenu.targetPosition(target);
  }

  /** The hand the lobby menu is open on, or null. */
  get wristMenuSide(): Handedness | null {
    return this.wristMenu.menu.side;
  }

  get localHandModes(): Record<Handedness, 'skeleton' | 'controller' | 'hidden'> {
    return this.hands.modes;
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
    if (!this.xr.session && document.hidden) return draw();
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

  isVRSupported(): Promise<boolean> {
    return this.xr.isVRSupported();
  }

  get inVR(): boolean {
    return this.xr.session !== null;
  }

  /** The player is in the middle of something a live update would cut off. */
  get isInteracting(): boolean {
    if (
      this.pressed.size > 0 ||
      this.holds.size > 0 ||
      this.pointers.grabs.size > 0 ||
      this.flatInput.keys.size > 0 ||
      this.panelHeld ||
      this.gizmos?.busy
    ) {
      return true;
    }
    if (this.flatInput.dragging || this.flatInput.flatGrab || this.xr.entering || this.xr.starting || this.wristMenuSide || this.wristMenu.quick.open) {
      return true;
    }
    for (const source of this.xr.session?.inputSources ?? []) {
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
    return this.xr.frameCount;
  }

  get xrPoseFramesRendered(): number {
    return this.xr.poseFrameCount;
  }

  get xrDiagnostics(): XRDiagnostics {
    return this.xr.xrDiagnostics;
  }

  warmUpXRContext(): Promise<void> {
    return this.xr.warmUpXRContext();
  }

  get baseLayerName(): string | null {
    return this.xr.baseLayerName;
  }

  enterVR(): Promise<void> {
    return this.xr.enterVR();
  }

  /**
   * Takes over an immersive session that is already running (handed over by the previous
   * build during a live update) without ending it.
   */
  adoptXRSession(session: XRSession): Promise<void> {
    return this.xr.adoptXRSession(session);
  }

  private clearXRInputState(): void {
    this.wristMenu.hide();
    this.locomotion.reset();
    this.recenterHoldSec = 0;
    this.recenterTriggered = false;
    for (const side of ['left', 'right'] as const) {
      this.hands.clear(side);
      this.hands.placeHand(side, null, false, this.xrRig, this.gizmos, this.interactable);
    }
    this.pointers.clearAll();
    this.controllers?.clear();
  }

  /** A hand at the wrist menu keeps its buttons for that. */
  private atWristMenu(side: Handedness): boolean {
    return this.pointers.sources[side].onMenu || this.wristMenu.wears(side);
  }

  private lent(side: Handedness, control: ControllerControl): boolean {
    return this.controllers?.isTaken(side, control) === true && !this.atWristMenu(side);
  }

  private renderFrame(timeMs: number, xrFrame?: XRFrame | null): void {
    if (this.xr.starting && !xrFrame) return;
    const startMs = performance.now();
    const dtSec = Math.min(0.1, Math.max(0.001, (timeMs - this.lastFrameMs) / 1000));
    this.lastFrameMs = timeMs;

    let hasViewerPose = false;
    if (xrFrame && this.xr.session) {
      this.xr.frameCount++;
      hasViewerPose = this.updateXR(xrFrame, this.xr.session, dtSec);
    } else if (!this.xr.session) {
      this.flatInput.updatePreviewCamera(dtSec, this.headLocalPos, this.headLocalQuat);
    }

    this.pointerPulse = Math.max(0, this.pointerPulse - dtSec * 5);
    this.localPointerDot.scale.setScalar(1 + this.pointerPulse * 1.4);

    // Screens that came, went or were put down elsewhere: their layers are made again, in the new order.
    if (this.xr.session && this.xr.binding && (this.screens.layersDirty || this.holds.moved) && this.holds.size === 0) {
      // Also where there are no layers to make: once is enough to find that out.
      this.holds.moved = this.screens.layersDirty = false;
      this.xr.configureUnderlayLayers(this.xr.session);
    }
    this.screens.face(this.getListenerPose().pos);
    this.screens.update(this.renderer, xrFrame ?? null, this.xr.binding);

    this.callbacks.onFrame(dtSec, timeMs, xrFrame ?? null, this.xr.binding);
    const canBakeSky = !this.xr.contextLost && (!xrFrame || hasViewerPose);
    this.backdrop.update(dtSec, this.renderer, canBakeSky);
    if (!this.renderer.xr.isPresenting && !this.xr.entering && !this.xr.starting && !this.xr.contextLost) {
      this.backdrop.renderNextThumbnail(this.renderer);
    }
    this.renderer.render(this.scene, this.camera);
    if (xrFrame && hasViewerPose) {
      this.xr.recordPoseFrameRendered();
    }
    this.callbacks.onFrameDone?.(timeMs, performance.now() - startMs, xrFrame?.session.frameRate ?? null);
    this.afterFrame?.();
  }

  private updateXR(frame: XRFrame, session: XRSession, dtSec: number): boolean {
    const refSpace = this.xr.refSpace;
    if (!refSpace) return false;

    const viewerPose = frame.getViewerPose(refSpace);
    const hasViewerPose = viewerPose != null && hasFiniteTransform(viewerPose.transform);
    if (hasViewerPose) {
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

    this.wristMenu.update(dtSec, this.hands.local, this.headLocalPos, {
      left: this.pointers.handBusy('left'),
      right: this.pointers.handBusy('right'),
    });

    let moveX = 0;
    let moveY = 0;
    let turnX = 0;
    let scrollY = 0;
    let recenterButton = false;
    const moveSide = this.locomotion.settings.sticks;
    const turnSide = otherHand(moveSide);
    this.pointers.moveHandYaw = null;
    const grouped = selectXRInputSources(session.inputSources);

    for (const side of ['left', 'right'] as const) {
      const { handSource, gamepadSource, pointerSource } = grouped[side];

      const hand = this.hands.updateSide(frame, handSource, refSpace, side);
      this.hands.placeHand(
        side,
        hand,
        pointerSource !== null && isBareHand(pointerSource),
        this.xrRig,
        this.gizmos,
        this.interactable,
      );

      if (pointerSource) this.pointers.updateSource(frame, pointerSource, refSpace, side);
      else this.pointers.dropPointer(side);
      // A controller that vanished can no longer be holding anything.
      if (!handSource && !pointerSource) this.pointers.letGoWithHand(side);

      const pad = this.controllers ? this.controllers.sample(side, gamepadSource, this.atWristMenu(side)) : gamepadSource;
      const triggerSrc = pad ?? pointerSource ?? handSource;
      if (triggerSrc) {
        const pull = readTrigger(triggerSrc);
        this.pointers.setLeftInput(side, {
          pulled: pull === null ? null : nextTriggerState(this.pointers.leftInput[side].pulled, pull),
        });
      } else {
        this.pointers.setLeftInput(side, { pulled: null, selected: false });
      }

      // Holding either thumbstick in (xr-standard button 3) for ~0.5 s recalibrates height + seat in VR.
      if (pad?.gamepad?.buttons[3]?.pressed) recenterButton = true;
      this.pointers.setTalkButton(side, readTalkButton(pad));
      const stick = this.freeStick(side, readThumbstick(pad?.gamepad?.axes), dtSec, turnSide);
      if (side === moveSide) {
        moveX += stick.x;
        moveY += stick.y;
      } else {
        turnX += stick.x;
        scrollY += stick.y;
      }
    }
    const onPanel = this.pointers.updatePanelPointer();
    turnX = this.pointers.applyScroll(turnX, scrollY, turnSide, onPanel, dtSec);

    const hold = stepHoldTrigger(recenterButton, dtSec, this.recenterHoldSec, this.recenterTriggered);
    this.recenterHoldSec = hold.heldSec;
    this.recenterTriggered = hold.triggered;
    if (hold.fired) {
      this.needsRecenter = true;
      this.callbacks.onXRReset?.();
    }

    this.pointers.dragHeldScreens();
    this.applyLocomotion(moveSide, moveX, moveY, turnX, dtSec);
    this.pointers.updateOutput(turnSide, this.holds.has(turnSide) ? 0 : scrollY, dtSec);

    this.screens.syncLayers(() => this.tmpMat.copy(this.xrRig.matrixWorld).invert(), this.layerSyncedRigVersion !== this.rigVersion);
    this.layerSyncedRigVersion = this.rigVersion;
    return hasViewerPose;
  }

  /** A stick of a hand that carries something pushes/pulls it; the turning stick's sideways push still turns the player. */
  private freeStick(side: Handedness, stick: { x: number; y: number }, dtSec: number, turnSide: Handedness): { x: number; y: number } {
    const holding = this.gizmos?.isHolding(side) === true;
    const consumed = holding && this.gizmos?.stick(side, stick.x, stick.y, dtSec) === true;
    return routeGizmoStick(holding, consumed, side === turnSide, stick);
  }

  private applyLocomotion(side: Handedness, moveX: number, moveY: number, turnX: number, dtSec: number): void {
    const { rayOrigin, rayDir } = this.pointers.sources[side];
    const yaw = this.pointers.moveHandYaw;
    // A hand that wears the menu or carries something is not for pointing.
    const free = !this.wristMenu.wears(side) && !this.pointers.handBusy(side);
    const rig = this.locomotion.update({
      rig: this.rigPose,
      headPos: this.headLocalPos,
      headQuat: this.headLocalQuat,
      rigMatrix: this.xrRig.matrixWorld,
      seatYaw: getSeatAnchor(this.localSeatIndex).yawRad,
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

  /**
   * Stops this scene and releases its hold on the immersive session WITHOUT ending it, so the
   * next build's scene can adopt the same session during a live update.
   */
  detachForHandoff(): SceneHandoff {
    const handoff: SceneHandoff = { xrSession: this.xr.detachForHandoff(), view: this.viewState };
    this.dispose();
    return handoff;
  }

  dispose(): void {
    this.xr.dispose();
    this.renderer.setAnimationLoop(null);
    this.flatInput.dispose();
    this.screens.dispose();
    this.wristMenu.dispose();
    this.locomotion.dispose();
    this.sceneCapture?.dispose();
    this.backdrop.dispose();
    this.hands.dispose();
    this.pointers.dispose();
    for (const mesh of [this.pointerDot, this.localPointerDot]) {
      mesh.geometry.dispose();
      if (Array.isArray(mesh.material)) mesh.material.forEach((m) => m.dispose());
      else mesh.material.dispose();
    }
    this.renderer.dispose();
  }
}
