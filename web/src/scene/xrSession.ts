import * as THREE from 'three';
import type { ScreenRoom } from '../screen/screenRoom.ts';
import type { Handedness } from '../xr/hands.ts';
import { profileFramebufferScale, type GraphicsProfile } from './graphicsProfile.ts';
import type { LobbySceneCallbacks, ScreenButton } from './types.ts';
import { resolveHandedness } from './xrInputs.ts';

export const CLEAR_COLOR_HEX = 0x07101c;

export interface XRWebGLContextLike {
  isContextLost(): boolean;
  getContextAttributes(): (WebGLContextAttributes & { xrCompatible?: boolean | undefined }) | null;
  makeXRCompatible?: () => Promise<void>;
}

export interface XRRendererLike {
  getContext(): XRWebGLContextLike;
  setClearColor(color: number, alpha?: number): void;
  state: { reset(): void };
  xr: {
    setFramebufferScaleFactor(scale: number): void;
    setSession(session: XRSession): Promise<void>;
  };
}

export interface BindXRSessionOptions {
  session: XRSession;
  canvas: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  renderer: XRRendererLike;
  graphics: Pick<GraphicsProfile, 'id' | 'eyeWidthPx' | 'maxEyeWidthPx' | 'eyeScale'>;
  clearColorHex: number;
  signal: AbortSignal;
  ensureCompatible: () => Promise<void>;
  forceBaseLayer?: boolean;
  timeoutMs?: number;
}

export type XRStallReason = 'context-lost' | 'no-frames' | 'no-pose';

export interface XRFrameWatchdog {
  notifyFrameRendered(): void;
  dispose(): void;
}

export interface XRFrameWatchdogOptions {
  session: Pick<XRSession, 'visibilityState' | 'addEventListener'>;
  signal: AbortSignal;
  hasRenderedFrame: () => boolean;
  hasReceivedXRFrame: () => boolean;
  isContextLost: () => boolean;
  recover: () => Promise<boolean>;
  onStalled: (reason: XRStallReason) => void;
  recoverDelayMs?: number;
  warnDelayMs?: number;
}

export interface XRDiagnostics {
  frames: number;
  poseFrames: number;
  recoveries: number;
  contextLost: boolean;
  xrCompatible: boolean;
  visibilityState: XRVisibilityState | null;
}

export const hasFiniteTransform = (t: XRRigidTransform): boolean =>
  Number.isFinite(t.position.x) &&
  Number.isFinite(t.position.y) &&
  Number.isFinite(t.position.z) &&
  Number.isFinite(t.orientation.x) &&
  Number.isFinite(t.orientation.y) &&
  Number.isFinite(t.orientation.z) &&
  Number.isFinite(t.orientation.w);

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
  forceFallback = false,
): Promise<T> {
  if (!forceFallback && hasXRLayerFeature(session)) {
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
        forceFallback
          ? '[vr-lobby][xr] Forcing XRWebGLLayer baseLayer path'
          : '[vr-lobby][xr] "layers" feature not enabled; forcing XRWebGLLayer baseLayer path',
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

export async function waitForWebGLContextRestored(
  canvas: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  gl: Pick<XRWebGLContextLike, 'isContextLost'>,
  timeoutMs = 4000,
): Promise<void> {
  if (!gl.isContextLost()) return;
  let timer = 0;
  let onRestored: (() => void) | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      onRestored = () => resolve();
      canvas.addEventListener('webglcontextrestored', onRestored, { once: true });
      timer = globalThis.setTimeout(
        () => reject(new Error('Timed out waiting for WebGL context restore')),
        timeoutMs,
      ) as unknown as number;
    });
  } finally {
    globalThis.clearTimeout(timer);
    if (onRestored) canvas.removeEventListener('webglcontextrestored', onRestored);
  }
}

function isCompatibleAndAlive(gl: XRWebGLContextLike): boolean {
  return gl.getContextAttributes()?.xrCompatible === true && !gl.isContextLost();
}

async function runMakeXRCompatibleAttempt(
  canvas: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  gl: XRWebGLContextLike & { makeXRCompatible: () => Promise<void> },
  timeoutMs: number,
): Promise<void> {
  let sawLost = false;
  let sawRestored = false;
  let resolveRestored: (() => void) | null = null;
  const restoredPromise = new Promise<void>((resolve) => {
    resolveRestored = resolve;
  });
  const onLost = () => {
    sawLost = true;
  };
  const onRestored = () => {
    sawRestored = true;
    resolveRestored?.();
  };
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);
  let timer = 0;
  try {
    try {
      await gl.makeXRCompatible();
    } catch (err) {
      if (!gl.isContextLost() && !sawLost) throw err;
    }
    if (gl.isContextLost() || (sawLost && !sawRestored)) {
      await Promise.race([
        restoredPromise,
        new Promise<void>((_, reject) => {
          timer = globalThis.setTimeout(
            () => reject(new Error('Timed out waiting for WebGL context restore after makeXRCompatible()')),
            timeoutMs,
          ) as unknown as number;
        }),
      ]);
    }
  } finally {
    globalThis.clearTimeout(timer);
    canvas.removeEventListener('webglcontextlost', onLost);
    canvas.removeEventListener('webglcontextrestored', onRestored);
  }
}

export async function ensureXRCompatibleContext(
  canvas: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  gl: XRWebGLContextLike,
  timeoutMs = 4000,
): Promise<void> {
  if (gl.isContextLost()) {
    await waitForWebGLContextRestored(canvas, gl, timeoutMs);
  }
  if (isCompatibleAndAlive(gl)) return;
  if (typeof gl.makeXRCompatible !== 'function') return;

  const compatGl = gl as XRWebGLContextLike & { makeXRCompatible: () => Promise<void> };
  for (let attempt = 0; attempt < 2; attempt++) {
    await runMakeXRCompatibleAttempt(canvas, compatGl, timeoutMs);
    if (isCompatibleAndAlive(gl)) return;
  }
}

function nativeMaxFramebufferScale(session: XRSession): number {
  try {
    const fn = (
      globalThis as { XRWebGLLayer?: { getNativeFramebufferScaleFactor?: (s: XRSession) => number } }
    ).XRWebGLLayer?.getNativeFramebufferScaleFactor;
    const nativeMax = fn?.(session);
    return typeof nativeMax === 'number' && Number.isFinite(nativeMax)
      ? Math.min(2, Math.max(1.5, nativeMax))
      : 1.5;
  } catch {
    return 1.5;
  }
}

/**
 * Computes the framebuffer scale factor for the profile using a throwaway layer.
 * Must run before Three.js creates the session's real layer.
 */
export function probeEyeResolutionScale(
  session: XRSession,
  gl: XRWebGLContextLike,
  graphics: Pick<GraphicsProfile, 'eyeWidthPx' | 'maxEyeWidthPx' | 'eyeScale'>,
): { defaultEyePx: number; scale: number } {
  const eyeScale = graphics.eyeScale ?? 1;
  if (graphics.eyeWidthPx === null && graphics.maxEyeWidthPx === null) {
    if (eyeScale === 1) return { defaultEyePx: 0, scale: 1 };
    const maxScale = nativeMaxFramebufferScale(session);
    return { defaultEyePx: 0, scale: Math.min(maxScale, Math.max(0.5, eyeScale)) };
  }
  try {
    const probe = new XRWebGLLayer(session, gl as unknown as WebGL2RenderingContext, {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      ignoreDepthValues: true,
    });
    // Both eyes share the framebuffer side by side.
    const defaultEyePx = probe.framebufferWidth / 2;
    const maxScale = nativeMaxFramebufferScale(session);
    return { defaultEyePx, scale: profileFramebufferScale(graphics, defaultEyePx, maxScale) };
  } catch (err) {
    console.warn('[vr-lobby][xr] Could not read the default eye resolution; keeping it:', err);
    return { defaultEyePx: 0, scale: 1 };
  }
}

async function attachXRSessionOnce(opts: BindXRSessionOptions): Promise<{ detach: () => void } | null> {
  await opts.ensureCompatible();
  if (opts.signal.aborted) return null;

  const gl = opts.renderer.getContext();
  const { defaultEyePx, scale } = probeEyeResolutionScale(opts.session, gl, opts.graphics);
  opts.renderer.xr.setFramebufferScaleFactor(scale);
  if (defaultEyePx > 0) {
    console.info(
      `[vr-lobby][xr] ${opts.graphics.id} graphics; eye ${Math.round(defaultEyePx)}px -> scale ${scale.toFixed(3)}`,
    );
  }
  // Reset cached GL state after probing/context restore so Three.js re-syncs bindings and clear color.
  opts.renderer.state.reset();
  opts.renderer.setClearColor(opts.clearColorHex, 1);

  const sessionWithFeatures = opts.session as unknown as { enabledFeatures?: Iterable<string> };
  const { detach } = await captureThreeXRSessionEnd(opts.session, () =>
    withThreeXRLayersFallback(
      sessionWithFeatures,
      () => opts.renderer.xr.setSession(opts.session),
      opts.forceBaseLayer === true,
    ),
  );
  if (opts.signal.aborted) {
    detach();
    return null;
  }
  return { detach };
}

export async function bindXRSession(
  opts: BindXRSessionOptions,
): Promise<{ detach: () => void } | null> {
  const gl = opts.renderer.getContext();
  const bound = await attachXRSessionOnce(opts);
  if (!bound) return null;
  if (!gl.isContextLost()) return bound;

  console.warn('[vr-lobby][xr] WebGL context lost during setSession(); waiting for restore and rebinding once');
  bound.detach();
  await waitForWebGLContextRestored(opts.canvas, gl, opts.timeoutMs);
  if (opts.signal.aborted) return null;
  return attachXRSessionOnce(opts);
}

function stallReasonFor(opts: XRFrameWatchdogOptions): XRStallReason {
  if (opts.isContextLost()) return 'context-lost';
  return opts.hasReceivedXRFrame() ? 'no-pose' : 'no-frames';
}

export function watchXRFirstFrame(opts: XRFrameWatchdogOptions): XRFrameWatchdog {
  const recoverDelayMs = opts.recoverDelayMs ?? 2000;
  const warnDelayMs = opts.warnDelayMs ?? 2500;
  let done = false;
  let attemptedRecovery = false;
  let timer = 0;

  const clearTimer = (): void => {
    if (timer !== 0) {
      globalThis.clearTimeout(timer);
      timer = 0;
    }
  };

  const canWait = (): boolean =>
    !done && !opts.signal.aborted && opts.session.visibilityState === 'visible' && !opts.hasRenderedFrame();

  const armWarn = (): void => {
    clearTimer();
    if (!canWait()) return;
    timer = globalThis.setTimeout(() => {
      timer = 0;
      if (!canWait()) return;
      done = true;
      opts.onStalled(stallReasonFor(opts));
    }, warnDelayMs) as unknown as number;
  };

  const armRecover = (): void => {
    clearTimer();
    if (!canWait()) return;
    timer = globalThis.setTimeout(() => {
      timer = 0;
      if (!canWait()) return;
      attemptedRecovery = true;
      void opts
        .recover()
        .catch((err) => {
          console.warn('[vr-lobby][xr] First-frame recovery attempt failed:', err);
          return false;
        })
        .finally(() => {
          if (canWait()) armWarn();
        });
    }, recoverDelayMs) as unknown as number;
  };

  const schedule = (): void => {
    if (!canWait()) {
      clearTimer();
      return;
    }
    if (attemptedRecovery) armWarn();
    else armRecover();
  };

  const dispose = (): void => {
    done = true;
    clearTimer();
  };

  opts.session.addEventListener('visibilitychange', schedule, { signal: opts.signal });
  opts.signal.addEventListener('abort', dispose, { once: true });
  schedule();

  return {
    notifyFrameRendered: dispose,
    dispose,
  };
}

export interface XRSessionHostContext {
  canvas: HTMLCanvasElement;
  renderer: THREE.WebGLRenderer;
  camera: THREE.PerspectiveCamera;
  xrRig: THREE.Group;
  graphics: GraphicsProfile;
  getGraphics?: () => GraphicsProfile;
  clearColorHex: number;
  screens: ScreenRoom;
  callbacks: LobbySceneCallbacks;
  getHeadWorldPos(): THREE.Vector3;
  applyRig(): void;
  onSelect(ev: XRInputSourceEvent, down: boolean): void;
  onButton(side: Handedness, button: ScreenButton, down: boolean): void;
  onReset(): void;
  onSessionStarted(recenter: boolean): void;
  onSessionEnded(): void;
  onContextRestored(): void;
  onLayersSynced(): void;
}

/** Manages the WebXR session lifecycle, context warmup/recovery, underlay layer submission, and live-update handoff. */
export class XRSessionHost {
  session: XRSession | null = null;
  binding: XRWebGLBinding | null = null;
  refSpace: XRReferenceSpace | null = null;
  entering = false;
  starting = false;
  frameCount = 0;
  poseFrameCount = 0;
  recoveryCount = 0;
  contextLost = false;
  private sessionAbort: AbortController | null = null;
  private detachThreeXR: (() => void) | null = null;
  private xrCompatPromise: Promise<void> | null = null;
  private xrWatchdog: XRFrameWatchdog | null = null;
  private readonly tmpMat = new THREE.Matrix4();
  private readonly onContextLost = (): void => {
    this.contextLost = true;
    console.warn('[vr-lobby][xr] WebGL context lost');
  };
  private readonly onContextRestored = (): void => {
    this.contextLost = false;
    this.ctx.renderer.state.reset();
    this.ctx.renderer.setClearColor(this.ctx.clearColorHex, 1);
    this.ctx.onContextRestored();
    if (this.session && !this.starting) {
      void this.rebindActiveXRSession(false, 'webglcontextrestored');
    }
  };

  constructor(private readonly ctx: XRSessionHostContext) {
    ctx.canvas.addEventListener('webglcontextlost', this.onContextLost);
    ctx.canvas.addEventListener('webglcontextrestored', this.onContextRestored);
  }

  get xrDiagnostics(): XRDiagnostics {
    const gl = this.ctx.renderer.getContext();
    const attrs = gl.getContextAttributes() as (WebGLContextAttributes & { xrCompatible?: boolean }) | null;
    return {
      frames: this.frameCount,
      poseFrames: this.poseFrameCount,
      recoveries: this.recoveryCount,
      contextLost: this.contextLost || gl.isContextLost(),
      xrCompatible: attrs?.xrCompatible === true,
      visibilityState: this.session?.visibilityState ?? null,
    };
  }

  recordPoseFrameRendered(): void {
    if (!this.contextLost && !this.ctx.renderer.getContext().isContextLost()) {
      this.poseFrameCount++;
      this.xrWatchdog?.notifyFrameRendered();
    }
  }

  warmUpXRContext(): Promise<void> {
    if (this.session || this.starting) return Promise.resolve();
    const gl = this.ctx.renderer.getContext();
    const attrs = gl.getContextAttributes() as (WebGLContextAttributes & { xrCompatible?: boolean }) | null;
    if (!gl.isContextLost() && attrs?.xrCompatible === true) {
      return Promise.resolve();
    }
    return this.ensureXRContext();
  }

  private ensureXRContext(): Promise<void> {
    if (this.xrCompatPromise) return this.xrCompatPromise;
    const gl = this.ctx.renderer.getContext();
    const task = ensureXRCompatibleContext(this.ctx.canvas, gl).finally(() => {
      if (this.xrCompatPromise === task) this.xrCompatPromise = null;
    });
    this.xrCompatPromise = task;
    return task;
  }

  private attachRefSpace(abort: AbortController, forceBaseLayer = false): void {
    const prevRefSpace = this.refSpace;
    const nextRefSpace = this.ctx.renderer.xr.getReferenceSpace();
    this.refSpace = nextRefSpace;
    if (nextRefSpace && nextRefSpace !== prevRefSpace) {
      nextRefSpace.addEventListener?.('reset', () => this.ctx.onReset(), { signal: abort.signal });
    }
    const sessionWithFeatures = (this.session ?? {}) as { enabledFeatures?: Iterable<string> };
    this.binding =
      !forceBaseLayer &&
      hasXRLayerFeature(sessionWithFeatures) &&
      typeof this.ctx.renderer.xr.getBinding === 'function'
        ? this.ctx.renderer.xr.getBinding()
        : null;
  }

  private reportXRStall(reason: XRStallReason): void {
    console.warn(
      '[vr-lobby][xr] VR presentation stalled:',
      reason,
      this.xrDiagnostics,
      'baseLayer=',
      this.baseLayerName,
    );
    const messages: Record<XRStallReason, string> = {
      'context-lost':
        'VR graphics context was lost and could not recover — exit VR and re-enter, or reload the page.',
      'no-frames':
        'VR session started but the headset is not receiving frames — exit VR and try again, or restart Chrome/SteamVR.',
      'no-pose':
        'VR session started but no head pose arrived — wake/put on the headset or recenter in SteamVR.',
    };
    this.ctx.callbacks.onXRStatus?.(messages[reason], 'warn');
  }

  private startXRWatchdog(session: XRSession, abort: AbortController): void {
    this.xrWatchdog?.dispose();
    this.xrWatchdog = watchXRFirstFrame({
      session,
      signal: abort.signal,
      hasRenderedFrame: () => this.poseFrameCount > 0,
      hasReceivedXRFrame: () => this.frameCount > 0,
      isContextLost: () => this.contextLost || this.ctx.renderer.getContext().isContextLost(),
      recover: () => {
        if (this.contextLost || this.ctx.renderer.getContext().isContextLost()) {
          return this.rebindActiveXRSession(false, 'context-lost');
        }
        if (this.frameCount === 0) {
          return this.rebindActiveXRSession(true, 'zero-frames');
        }
        return Promise.resolve(false);
      },
      onStalled: (reason) => this.reportXRStall(reason),
    });
  }

  private get currentGraphics(): GraphicsProfile {
    return this.ctx.getGraphics?.() ?? this.ctx.graphics;
  }

  applyGraphicsChange(eyeScaleChanged: boolean): void {
    if (this.session && eyeScaleChanged && !this.starting) {
      void this.rebindActiveXRSession(
        !hasXRLayerFeature(this.session as unknown as { enabledFeatures?: Iterable<string> }),
        'graphics-settings',
      );
    }
  }

  private async rebindActiveXRSession(forceBaseLayer: boolean, reason: string): Promise<boolean> {
    const session = this.session;
    const abort = this.sessionAbort;
    if (!session || this.starting || !abort || abort.signal.aborted) return false;
    this.starting = true;
    console.warn('[vr-lobby][xr] Rebinding active XRSession:', reason, { forceBaseLayer });
    this.detachThreeXR?.();
    this.detachThreeXR = null;
    this.ctx.screens.clearLayers();
    try {
      const bound = await bindXRSession({
        session,
        canvas: this.ctx.canvas,
        renderer: this.ctx.renderer,
        graphics: this.currentGraphics,
        clearColorHex: this.ctx.clearColorHex,
        forceBaseLayer,
        signal: abort.signal,
        ensureCompatible: () => this.ensureXRContext(),
      });
      if (!bound || abort.signal.aborted || this.session !== session) {
        bound?.detach();
        return false;
      }
      this.detachThreeXR = bound.detach;
      this.attachRefSpace(abort, forceBaseLayer);
      this.recoveryCount++;
      this.ctx.applyRig();
      if (!forceBaseLayer) this.configureUnderlayLayers(session);
      return true;
    } catch (err) {
      console.warn('[vr-lobby][xr] Active XRSession rebind failed:', err);
      return false;
    } finally {
      this.starting = false;
    }
  }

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

    this.starting = true;
    this.frameCount = 0;
    this.poseFrameCount = 0;
    this.recoveryCount = 0;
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
      const bound = await bindXRSession({
        session,
        canvas: this.ctx.canvas,
        renderer: this.ctx.renderer,
        graphics: this.currentGraphics,
        clearColorHex: this.ctx.clearColorHex,
        signal: abort.signal,
        ensureCompatible: () => this.ensureXRContext(),
      });
      if (!bound || abort.signal.aborted) {
        if (this.sessionAbort === abort) this.starting = false;
        return;
      }
      this.detachThreeXR = bound.detach;
      this.session = session;
    } catch (err) {
      console.error('[vr-lobby][xr] renderer.xr.setSession failed:', err);
      abort.abort();
      this.xrWatchdog?.dispose();
      this.xrWatchdog = null;
      this.starting = false;
      this.detachThreeXR = null;
      this.session = null;
      this.sessionAbort = null;
      this.binding = null;
      this.refSpace = null;
      void session.end().catch(() => {
        /* session may already be ended */
      });
      throw err;
    }

    console.info('[vr-lobby][xr] baseLayer ready:', this.baseLayerName);

    this.attachRefSpace(abort);
    this.ctx.camera.position.set(0, 0, 0);
    this.ctx.camera.quaternion.identity();
    this.ctx.onSessionStarted(recenter);
    this.configureUnderlayLayers(session);
    this.startXRWatchdog(session, abort);
    this.starting = false;
    this.ctx.callbacks.onXRSessionChange?.(true);
  }

  private onSessionEnded(): void {
    this.xrWatchdog?.dispose();
    this.xrWatchdog = null;
    this.sessionAbort?.abort();
    this.sessionAbort = null;
    this.detachThreeXR = null;
    this.session = null;
    this.binding = null;
    this.refSpace = null;
    this.starting = false;
    this.frameCount = 0;
    this.poseFrameCount = 0;
    this.recoveryCount = 0;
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
    this.xrWatchdog?.dispose();
    this.xrWatchdog = null;
    this.sessionAbort?.abort();
    this.sessionAbort = null;
    this.detachThreeXR?.();
    this.detachThreeXR = null;
    this.session = null;
    this.binding = null;
    this.refSpace = null;
    this.starting = false;
    return session;
  }

  dispose(): void {
    this.xrWatchdog?.dispose();
    this.xrWatchdog = null;
    this.starting = false;
    this.ctx.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.ctx.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
  }
}
