import * as THREE from 'three';
import type { ScreenRoom } from '../screen/screenRoom.ts';
import type { Handedness } from '../xr/hands.ts';
import { profileFramebufferScale, type GraphicsProfile } from './graphicsProfile.ts';
import type { LobbySceneCallbacks, ScreenButton } from './types.ts';
import { resolveHandedness } from './xrInputs.ts';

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

async function ensureXRCompatibleContext(
  canvas: HTMLCanvasElement,
  renderer: THREE.WebGLRenderer,
): Promise<void> {
  const gl = renderer.getContext() as WebGL2RenderingContext & {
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
  canvas.addEventListener('webglcontextrestored', onRestored, { once: true });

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
    canvas.removeEventListener('webglcontextrestored', onRestored);
  }
}

/**
 * Asks for the profile's eye resolution. WebXR only takes a factor of the browser's own default,
 * which a throwaway layer reveals. Must run before three.js creates the session's real layer.
 */
function applyEyeResolution(
  session: XRSession,
  renderer: THREE.WebGLRenderer,
  graphics: GraphicsProfile,
): void {
  if (graphics.eyeWidthPx === null && graphics.maxEyeWidthPx === null) return;
  let defaultEyePx = 0;
  let scale = 1;
  try {
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const probe = new XRWebGLLayer(session, gl, { antialias: false, depth: false, stencil: false });
    // Both eyes share the framebuffer side by side.
    defaultEyePx = probe.framebufferWidth / 2;
    scale = profileFramebufferScale(graphics, defaultEyePx);
  } catch (err) {
    console.warn('[vr-lobby][xr] Could not read the default eye resolution; keeping it:', err);
  }
  renderer.xr.setFramebufferScaleFactor(scale);
  console.info(`[vr-lobby][xr] ${graphics.id} graphics; eye ${Math.round(defaultEyePx)}px -> scale ${scale.toFixed(3)}`);
}

export interface XRSessionHostContext {
  canvas: HTMLCanvasElement;
  renderer: THREE.WebGLRenderer;
  camera: THREE.PerspectiveCamera;
  xrRig: THREE.Group;
  graphics: GraphicsProfile;
  screens: ScreenRoom;
  callbacks: LobbySceneCallbacks;
  getHeadWorldPos(): THREE.Vector3;
  onSelect(ev: XRInputSourceEvent, down: boolean): void;
  onButton(side: Handedness, button: ScreenButton, down: boolean): void;
  onReset(): void;
  onSessionStarted(recenter: boolean): void;
  onSessionEnded(): void;
  onLayersSynced(): void;
}

/** Manages the WebXR session lifecycle, underlay layer submission, and live-update handoff. */
export class XRSessionHost {
  session: XRSession | null = null;
  binding: XRWebGLBinding | null = null;
  refSpace: XRReferenceSpace | null = null;
  entering = false;
  frameCount = 0;
  private sessionAbort: AbortController | null = null;
  private detachThreeXR: (() => void) | null = null;
  private readonly tmpMat = new THREE.Matrix4();

  constructor(private readonly ctx: XRSessionHostContext) {}

  async isVRSupported(): Promise<boolean> {
    if (!navigator.xr?.isSessionSupported) return false;
    try {
      return await navigator.xr.isSessionSupported('immersive-vr');
    } catch {
      return false;
    }
  }

  get baseLayerName(): string | null {
    if (typeof this.ctx.renderer.xr.getBaseLayer !== 'function') return null;
    const layer = this.ctx.renderer.xr.getBaseLayer() as unknown as { constructor?: { name?: string } } | null;
    return layer?.constructor?.name ?? null;
  }

  async enterVR(): Promise<void> {
    if (this.session) {
      await this.session.end();
      return;
    }
    if (this.entering) {
      this.ctx.callbacks.onXRStatus?.(
        'VR session request already waiting — check the full Windows Desktop view (or laptop screen) for Chrome’s "Allow VR" popup.',
        'warn',
      );
      return;
    }
    if (!navigator.xr) {
      throw new Error('WebXR is not available in this browser.');
    }

    this.entering = true;
    // CRITICAL: Call requestSession synchronously BEFORE any await to preserve Chrome's transient user activation.
    const sessionPromise = navigator.xr.requestSession('immersive-vr', {
      optionalFeatures: ['local-floor', 'layers', 'hand-tracking'],
    });
    console.info('[vr-lobby][xr] requestSession(immersive-vr) called');
    this.ctx.callbacks.onXRStatus?.(
      'Requesting VR session… If Chrome shows an "Allow VR" prompt, accept it on the full Windows Desktop view (single-window VR view hides Chrome permission popups).',
      'info',
    );
    const pendingTimer = window.setTimeout(() => {
      this.ctx.callbacks.onXRStatus?.(
        'Still waiting for Chrome VR permission or SteamVR — look at the laptop screen or switch to full Desktop View in SteamVR and click "Allow" on Chrome’s VR popup.',
        'warn',
      );
    }, 4000);

    try {
      const session = await sessionPromise;
      window.clearTimeout(pendingTimer);
      this.ctx.callbacks.onXRStatus?.('VR session granted — initializing WebGL/OpenXR…', 'info');
      await this.beginSession(session, true);
      this.ctx.callbacks.onXRStatus?.('Entered VR session', 'info');
    } finally {
      window.clearTimeout(pendingTimer);
      this.entering = false;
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

    this.session = session;
    this.frameCount = 0;
    const abort = new AbortController();
    this.sessionAbort = abort;
    const opts = { signal: abort.signal };

    // Keep XRSession & WebRTC alive across SteamVR Dashboard -> Desktop View ('visible-blurred').
    session.addEventListener(
      'visibilitychange',
      () => this.ctx.callbacks.onXRVisibilityChange?.(session.visibilityState),
      opts,
    );
    session.addEventListener('end', () => this.onSessionEnded(), opts);
    session.addEventListener('selectstart', (ev) => this.ctx.onSelect(ev, true), opts);
    session.addEventListener('selectend', (ev) => this.ctx.onSelect(ev, false), opts);
    session.addEventListener(
      'squeezestart',
      (ev) => {
        const side = resolveHandedness(ev.inputSource.handedness);
        if (side) this.ctx.onButton(side, 'right', true);
      },
      opts,
    );
    session.addEventListener(
      'squeezeend',
      (ev) => {
        const side = resolveHandedness(ev.inputSource.handedness);
        if (side) this.ctx.onButton(side, 'right', false);
      },
      opts,
    );

    try {
      await ensureXRCompatibleContext(this.ctx.canvas, this.ctx.renderer);
      applyEyeResolution(session, this.ctx.renderer, this.ctx.graphics);
      const { detach } = await captureThreeXRSessionEnd(session, () =>
        withThreeXRLayersFallback(sessionWithFeatures, () => this.ctx.renderer.xr.setSession(session)),
      );
      this.detachThreeXR = detach;
    } catch (err) {
      console.error('[vr-lobby][xr] renderer.xr.setSession failed:', err);
      abort.abort();
      this.detachThreeXR = null;
      this.session = null;
      this.sessionAbort = null;
      this.binding = null;
      this.refSpace = null;
      void session.end().catch(() => {});
      throw err;
    }

    console.info('[vr-lobby][xr] baseLayer ready:', this.baseLayerName);

    this.refSpace = this.ctx.renderer.xr.getReferenceSpace();
    this.refSpace?.addEventListener?.('reset', () => this.ctx.onReset(), opts);
    this.binding =
      hasXRLayerFeature(sessionWithFeatures) && typeof this.ctx.renderer.xr.getBinding === 'function'
        ? this.ctx.renderer.xr.getBinding()
        : null;

    this.ctx.camera.position.set(0, 0, 0);
    this.ctx.camera.quaternion.identity();
    this.ctx.onSessionStarted(recenter);
    this.configureUnderlayLayers(session);
    this.ctx.callbacks.onXRSessionChange?.(true);
  }

  private onSessionEnded(): void {
    this.sessionAbort?.abort();
    this.sessionAbort = null;
    this.detachThreeXR = null;
    this.session = null;
    this.binding = null;
    this.refSpace = null;
    this.frameCount = 0;
    this.ctx.onSessionEnded();
    this.ctx.screens.clearLayers();
    this.ctx.callbacks.onXRSessionChange?.(false);
  }

  configureUnderlayLayers(session: XRSession): void {
    if (!hasXRLayerFeature(session as unknown as { enabledFeatures?: Iterable<string> })) {
      console.info('[vr-lobby][xr] "layers" feature not enabled; using VideoTexture fallback');
      return;
    }

    const binding = this.binding;
    const refSpace = this.refSpace;
    const anySession = session as unknown as {
      renderState?: { layers?: XRLayer[] };
      updateRenderState?: (state: { layers?: XRLayer[] }) => void;
    };
    if (!binding || !refSpace || typeof anySession.updateRenderState !== 'function') {
      return;
    }

    const baseLayer =
      typeof this.ctx.renderer.xr.getBaseLayer === 'function'
        ? (this.ctx.renderer.xr.getBaseLayer() as unknown as XRLayer | null)
        : null;
    const projection = (
      baseLayer && 'blendTextureSourceAlpha' in baseLayer
        ? baseLayer
        : anySession.renderState?.layers?.find((l) => 'blendTextureSourceAlpha' in l)
    ) as (XRLayer & { blendTextureSourceAlpha: boolean }) | undefined;
    if (!projection) return;

    const refFromWorld = this.tmpMat.copy(this.ctx.xrRig.matrixWorld).invert();
    const head = this.ctx.getHeadWorldPos().clone();
    const layers = this.ctx.screens.createLayers(binding, refSpace, refFromWorld, head);
    this.ctx.onLayersSynced();

    // Set even with no screen left, so that the layers that were destroyed are not composed again.
    projection.blendTextureSourceAlpha = true;
    layers.push(projection);
    try {
      anySession.updateRenderState({ layers });
      console.info('[vr-lobby][xr] layers set; layerCount=', layers.length);
    } catch (err) {
      console.warn('[LobbyScene] Failed to submit XRQuadLayer underlay stack:', err);
      this.ctx.screens.clearLayers();
    }
  }

  /** Releases listeners and Three.js's XR loop WITHOUT ending the session, for live-update handoff. */
  detachForHandoff(): XRSession | null {
    const session = this.session;
    this.sessionAbort?.abort();
    this.sessionAbort = null;
    this.detachThreeXR?.();
    this.detachThreeXR = null;
    this.session = null;
    this.binding = null;
    this.refSpace = null;
    return session;
  }
}
