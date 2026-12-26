import * as THREE from 'three';
import { getAllSeats, getSeatAnchor, SHARED_EYE_HEIGHT_M } from '../avatar/spatialTemplate.ts';
import type { LobbyLayout, QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { VirtualScreen } from '../screen/virtualScreen.ts';

export interface LobbySceneCallbacks {
  onFrame: (dtSec: number, nowMs: number, xrFrame: XRFrame | null, binding: XRWebGLBinding | null) => void;
  onXRVisibilityChange?: (state: XRVisibilityState) => void;
  onXRSessionChange?: (active: boolean) => void;
  onXRStatus?: (message: string, level: 'info' | 'warn' | 'error') => void;
  onXRReset?: () => void;
}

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

/**
 * Minimalist Steam Frame–inspired calm Aurora gradient skybox, subtle horizon grid,
 * 2 seat markers, dual floating Steam screens, flatscreen WASD/mouse-look preview,
 * and WebXR immersive-vr session management (preserving session across visible-blurred).
 */
export class LobbyScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly xrRig = new THREE.Group();
  readonly camera: THREE.PerspectiveCamera;
  readonly localScreen: VirtualScreen;
  readonly remoteScreen: VirtualScreen;
  readonly pointerDot: THREE.Mesh;

  private readonly canvas: HTMLCanvasElement;
  private readonly seatRings: THREE.Mesh[] = [];
  private readonly callbacks: LobbySceneCallbacks;
  private localSeatIndex = 0;
  private currentLayout: LobbyLayout = 'co-watch';
  private xrSession: XRSession | null = null;
  private xrBinding: XRWebGLBinding | null = null;
  private xrRefSpace: XRReferenceSpace | null = null;
  private enteringVR = false;
  private xrFrameCount = 0;
  private lastFrameMs = performance.now();

  // Flatscreen preview camera state (WASD + drag look)
  private readonly keys = new Set<string>();
  private dragging = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private previewYaw = 0;
  private previewPitch = -0.04;
  private previewPos = new THREE.Vector3(0, SHARED_EYE_HEIGHT_M, 2.35);

  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpRigQuat = new THREE.Quaternion();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpFwd = new THREE.Vector3();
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
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.xr.enabled = true;
    this.renderer.xr.setReferenceSpaceType('local-floor');
    // Opaque sky clear alpha=1.0 so XRProjectionLayer blendTextureSourceAlpha punch-through works cleanly.
    this.renderer.setClearColor(0x07101c, 1);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.05, 80);
    this.camera.position.copy(this.previewPos);
    this.xrRig.name = 'xr-seat-rig';
    this.xrRig.add(this.camera);
    this.scene.add(this.xrRig);

    this.buildEnvironment();

    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    this.localScreen = new VirtualScreen({
      label: 'My Steam Window',
      widthM: 1.92,
      heightM: 1.08,
      maxAnisotropy: maxAniso,
    });
    this.scene.add(this.localScreen.group);

    this.remoteScreen = new VirtualScreen({
      label: 'Friend Steam Window',
      widthM: 1.92,
      heightM: 1.08,
      maxAnisotropy: maxAniso,
    });
    this.scene.add(this.remoteScreen.group);

    this.pointerDot = new THREE.Mesh(
      new THREE.SphereGeometry(0.018, 12, 12),
      new THREE.MeshBasicMaterial({ color: 0x7dd3fc, depthTest: false }),
    );
    this.pointerDot.visible = false;
    this.scene.add(this.pointerDot);

    this.applyLayout('co-watch');

    this.bindInput(canvas);
    this.renderer.setAnimationLoop((timeMs, xrFrame) => this.renderFrame(timeMs, xrFrame));
  }

  private buildEnvironment(): void {
    // Minimalist Aurora gradient sky dome.
    const skyGeo = new THREE.SphereGeometry(38, 32, 24);
    const skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        uTop: { value: new THREE.Color(0x060d18) },
        uHorizon: { value: new THREE.Color(0x132b44) },
        uAurora: { value: new THREE.Color(0x1d5f6e) },
        uBottom: { value: new THREE.Color(0x050a12) },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uTop;
        uniform vec3 uHorizon;
        uniform vec3 uAurora;
        uniform vec3 uBottom;
        varying vec3 vDir;
        void main() {
          float y = vDir.y;
          vec3 col = y >= 0.0
            ? mix(uHorizon, uTop, pow(clamp(y, 0.0, 1.0), 0.65))
            : mix(uHorizon, uBottom, pow(clamp(-y, 0.0, 1.0), 0.55));
          float band = exp(-pow((y - 0.22) * 5.2, 2.0)) * (0.55 + 0.45 * sin(vDir.x * 2.4 + vDir.z * 1.6));
          col += uAurora * band * 0.34;
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });
    this.scene.add(new THREE.Mesh(skyGeo, skyMat));

    // Soft calm lighting.
    this.scene.add(new THREE.HemisphereLight(0xaad5f5, 0x0b1524, 1.05));
    const keyLight = new THREE.DirectionalLight(0xeef6ff, 0.95);
    keyLight.position.set(1.5, 4.0, 2.8);
    this.scene.add(keyLight);

    // Subtle horizon floor disk + radial rings (very low draw cost).
    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(14, 64),
      new THREE.MeshStandardMaterial({
        color: 0x091320,
        roughness: 0.92,
        metalness: 0.08,
      }),
    );
    floor.rotation.x = -Math.PI / 2;
    this.scene.add(floor);

    const grid = new THREE.GridHelper(18, 18, 0x284e6f, 0x162b40);
    grid.position.y = 0.004;
    if (grid.material instanceof THREE.Material) {
      grid.material.transparent = true;
      grid.material.opacity = 0.36;
    }
    this.scene.add(grid);

    // 2 subtle floor seat markers updated when layout changes.
    for (let i = 0; i < 2; i++) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.28, 0.34, 40),
        new THREE.MeshBasicMaterial({
          color: i === 0 ? 0x67e8f9 : 0xa78bfa,
          transparent: true,
          opacity: 0.32,
          side: THREE.DoubleSide,
        }),
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.008;
      this.scene.add(ring);
      this.seatRings.push(ring);
    }
  }

  applyLayout(layout: LobbyLayout): void {
    this.currentLayout = layout;
    if (!this.localScreen || !this.remoteScreen) return;
    const seats = getAllSeats(layout);
    for (let i = 0; i < this.seatRings.length && i < seats.length; i++) {
      this.seatRings[i].position.set(seats[i].position[0], 0.008, seats[i].position[2]);
    }
    if (layout === 'co-watch') {
      this.localScreen.group.position.set(-1.05, SHARED_EYE_HEIGHT_M, -0.35);
      this.localScreen.group.rotation.y = 0.14;
      this.remoteScreen.group.position.set(1.05, SHARED_EYE_HEIGHT_M, -0.35);
      this.remoteScreen.group.rotation.y = -0.14;
    } else {
      this.localScreen.group.position.set(-1.25, SHARED_EYE_HEIGHT_M + 0.04, -0.55);
      this.localScreen.group.rotation.y = 0.36;
      this.remoteScreen.group.position.set(1.25, SHARED_EYE_HEIGHT_M + 0.04, -0.55);
      this.remoteScreen.group.rotation.y = -0.36;
    }
    this.localScreen.syncXRLayerTransform();
    this.remoteScreen.syncXRLayerTransform();
    this.updateXRRigForSeat();
  }

  setLocalSeat(seatIndex: number): void {
    this.localSeatIndex = seatIndex;
    this.updateXRRigForSeat();
  }

  get xrRigPose(): { position: Vec3Tuple; yawRad: number } {
    return {
      position: [this.xrRig.position.x, this.xrRig.position.y, this.xrRig.position.z],
      yawRad: this.xrRig.rotation.y,
    };
  }

  private updateXRRigForSeat(): void {
    if (this.xrSession) {
      const seat = getSeatAnchor(this.currentLayout, this.localSeatIndex);
      // Keep Y at 0 because local-floor reference space already provides physical eye height.
      this.xrRig.position.set(seat.position[0], 0, seat.position[2]);
      this.xrRig.rotation.set(0, seat.yawRad, 0);
    } else {
      this.xrRig.position.set(0, 0, 0);
      this.xrRig.rotation.set(0, 0, 0);
    }
    this.xrRig.updateMatrixWorld(true);
  }

  updateRemotePointer(visible: boolean, u: number, v: number, screenOwnerPeerId: number, localPeerId: number): void {
    if (!visible) {
      this.pointerDot.visible = false;
      return;
    }
    const target = screenOwnerPeerId === localPeerId ? this.localScreen : this.remoteScreen;
    const lx = (u - 0.5) * target.widthM;
    const ly = (0.5 - v) * target.heightM;
    this.tmpVec.set(lx, ly, 0.015);
    target.group.localToWorld(this.tmpVec);
    this.pointerDot.position.copy(this.tmpVec);
    this.pointerDot.visible = true;
  }

  getHeadPose(): { position: Vec3Tuple; quaternion: QuatTuple } {
    if (this.xrSession) {
      // Return rig-local tracking pose so SpatialTemplate.toLocalDelta() measures movement relative to the seat.
      const xrCam = this.renderer.xr.getCamera();
      return {
        position: [xrCam.position.x, xrCam.position.y, xrCam.position.z],
        quaternion: [xrCam.quaternion.x, xrCam.quaternion.y, xrCam.quaternion.z, xrCam.quaternion.w],
      };
    }
    return {
      position: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
      quaternion: [
        this.camera.quaternion.x,
        this.camera.quaternion.y,
        this.camera.quaternion.z,
        this.camera.quaternion.w,
      ],
    };
  }

  getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3; up: THREE.Vector3 } {
    if (this.xrSession) {
      const xrCam = this.renderer.xr.getCamera();
      this.xrRig.updateMatrixWorld(true);
      this.tmpVec.copy(xrCam.position).applyMatrix4(this.xrRig.matrixWorld);
      this.xrRig.getWorldQuaternion(this.tmpRigQuat);
      this.tmpQuat.copy(this.tmpRigQuat).multiply(xrCam.quaternion);
      this.tmpFwd.set(0, 0, -1).applyQuaternion(this.tmpQuat);
      this.tmpUp.set(0, 1, 0).applyQuaternion(this.tmpQuat);
      return { pos: this.tmpVec, forward: this.tmpFwd, up: this.tmpUp };
    }
    this.camera.getWorldPosition(this.tmpVec);
    this.camera.getWorldQuaternion(this.tmpQuat);
    this.tmpFwd.set(0, 0, -1).applyQuaternion(this.tmpQuat);
    this.tmpUp.set(0, 1, 0).applyQuaternion(this.tmpQuat);
    return { pos: this.tmpVec, forward: this.tmpFwd, up: this.tmpUp };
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

      const enabledFeatures = (session as unknown as { enabledFeatures?: Iterable<string> }).enabledFeatures;
      console.info(
        '[vr-lobby][xr] session granted; enabledFeatures=',
        enabledFeatures ? Array.from(enabledFeatures) : 'unknown',
      );
      this.callbacks.onXRStatus?.('VR session granted — initializing WebGL/OpenXR…', 'info');

      this.xrSession = session;
      this.xrFrameCount = 0;

      // Keep XRSession & WebRTC alive across SteamVR Dashboard -> Desktop View ('visible-blurred').
      session.addEventListener('visibilitychange', () => {
        this.callbacks.onXRVisibilityChange?.(session.visibilityState);
      });
      session.addEventListener('end', () => {
        this.xrSession = null;
        this.xrBinding = null;
        this.xrRefSpace = null;
        this.xrFrameCount = 0;
        this.updateXRRigForSeat();
        this.localScreen.clearXRLayer();
        this.remoteScreen.clearXRLayer();
        this.callbacks.onXRSessionChange?.(false);
      });

      const sessionWithFeatures = session as unknown as { enabledFeatures?: Iterable<string> };
      try {
        await this.ensureXRCompatibleContext();
        await withThreeXRLayersFallback(sessionWithFeatures, () => this.renderer.xr.setSession(session));
      } catch (err) {
        console.error('[vr-lobby][xr] renderer.xr.setSession failed:', err);
        this.xrSession = null;
        this.xrBinding = null;
        this.xrRefSpace = null;
        this.updateXRRigForSeat();
        void session.end().catch(() => {});
        throw err;
      }

      console.info('[vr-lobby][xr] baseLayer ready:', this.baseLayerName);

      this.xrRefSpace = this.renderer.xr.getReferenceSpace();
      this.xrRefSpace?.addEventListener?.('reset', () => {
        this.callbacks.onXRReset?.();
      });
      this.xrBinding =
        hasXRLayerFeature(sessionWithFeatures) && typeof this.renderer.xr.getBinding === 'function'
          ? this.renderer.xr.getBinding()
          : null;

      this.updateXRRigForSeat();
      this.tryConfigureUnderlayLayers(session);
      this.callbacks.onXRStatus?.('Entered VR session', 'info');
      this.callbacks.onXRSessionChange?.(true);
    } finally {
      window.clearTimeout(pendingTimer);
      this.enteringVR = false;
    }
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

    const layers: XRLayer[] = [];
    const remoteLayer = this.remoteScreen.tryCreateXRLayer(binding, refSpace);
    if (remoteLayer) layers.push(remoteLayer);
    const localLayer = this.localScreen.tryCreateXRLayer(binding, refSpace);
    if (localLayer) layers.push(localLayer);

    if (layers.length > 0) {
      projection.blendTextureSourceAlpha = true;
      layers.push(projection);
      try {
        anySession.updateRenderState({ layers });
        console.info('[vr-lobby][xr] XRQuadLayer underlay active; layerCount=', layers.length);
      } catch (err) {
        console.warn('[LobbyScene] Failed to submit XRQuadLayer underlay stack:', err);
        this.localScreen.clearXRLayer();
        this.remoteScreen.clearXRLayer();
      }
    }
  }

  private renderFrame(timeMs: number, xrFrame?: XRFrame | null): void {
    const dtSec = Math.min(0.1, Math.max(0.001, (timeMs - this.lastFrameMs) / 1000));
    this.lastFrameMs = timeMs;

    if (xrFrame) {
      this.xrFrameCount++;
    } else if (!this.xrSession) {
      this.updatePreviewCamera(dtSec);
    }

    this.localScreen.update(this.renderer, xrFrame ?? null, this.xrBinding);
    this.remoteScreen.update(this.renderer, xrFrame ?? null, this.xrBinding);

    this.callbacks.onFrame(dtSec, timeMs, xrFrame ?? null, this.xrBinding);
    this.renderer.render(this.scene, this.camera);
  }

  private updatePreviewCamera(dtSec: number): void {
    const speed = 1.65 * dtSec;
    const forward = new THREE.Vector3(-Math.sin(this.previewYaw), 0, -Math.cos(this.previewYaw));
    const right = new THREE.Vector3(Math.cos(this.previewYaw), 0, -Math.sin(this.previewYaw));
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) this.previewPos.addScaledVector(forward, speed);
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) this.previewPos.addScaledVector(forward, -speed);
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) this.previewPos.addScaledVector(right, speed);
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) this.previewPos.addScaledVector(right, -speed);
    if (this.keys.has('KeyE')) this.previewPos.y += speed * 0.7;
    if (this.keys.has('KeyQ')) this.previewPos.y = Math.max(0.5, this.previewPos.y - speed * 0.7);

    this.camera.position.copy(this.previewPos);
    const euler = new THREE.Euler(this.previewPitch, this.previewYaw, 0, 'YXZ');
    this.camera.quaternion.setFromEuler(euler);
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
      this.keys.add(e.code);
    };
    const onKeyUp = (e: KeyboardEvent) => this.keys.delete(e.code);
    const onPointerDown = (e: PointerEvent) => {
      if (e.target !== canvas) return;
      this.dragging = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.previewYaw -= dx * 0.004;
      this.previewPitch = Math.max(-1.2, Math.min(1.2, this.previewPitch - dy * 0.004));
    };
    const onPointerUp = () => {
      this.dragging = false;
    };

    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointerdown', onPointerDown);

    this.disposeHandlers.push(() => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointerdown', onPointerDown);
    });
  }

  dispose(): void {
    this.renderer.setAnimationLoop(null);
    this.disposeHandlers.forEach((fn) => fn());
    this.localScreen.dispose();
    this.remoteScreen.dispose();
    this.renderer.dispose();
  }
}
