import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { wristQuatFromJointMatrices } from './xrHands.ts';
import {
  bindXRSession,
  captureThreeXRSessionEnd,
  CLEAR_COLOR_HEX,
  createXRCompatibleWebGL2Context,
  ensureXRCompatibleContext,
  hasXRLayerFeature,
  probeEyeResolutionScale,
  waitForWebGLContextRestored,
  watchXRFirstFrame,
  withThreeXRLayersFallback,
  XRSessionHost,
  type XRRendererLike,
  type XRSessionHostContext,
  type XRWebGLContextLike,
} from './xrSession.ts';
import type { QuatTuple } from '../protocol/packets.ts';
import { quadLayerHalfExtents } from '../screen/virtualScreen.ts';

function createFakeTarget(): EventTarget {
  return new EventTarget();
}

async function flushMicrotasks(ticks = 12): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

function createFakeSession(extra: Record<string, unknown> = {}): XRSession & EventTarget {
  const target = new EventTarget();
  return Object.assign(target, {
    visibilityState: 'visible' as XRVisibilityState,
    enabledFeatures: ['local-floor', 'layers'],
    end: vi.fn().mockResolvedValue(undefined),
    ...extra,
  }) as unknown as XRSession & EventTarget;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('WebXR layer helpers', () => {
  it('converts full screen dimensions in meters to XRQuadLayer half-extents', () => {
    expect(quadLayerHalfExtents(1.92, 1.08)).toEqual({ width: 0.96, height: 0.54 });
    expect(quadLayerHalfExtents(2.0, 1.0)).toEqual({ width: 1.0, height: 0.5 });
  });

  it('checks enabledFeatures for the layers WebXR feature', () => {
    expect(hasXRLayerFeature({ enabledFeatures: new Set(['local-floor', 'layers']) })).toBe(true);
    expect(hasXRLayerFeature({ enabledFeatures: ['local-floor', 'layers'] })).toBe(true);
    expect(hasXRLayerFeature({ enabledFeatures: new Set(['local-floor']) })).toBe(false);
    expect(hasXRLayerFeature({})).toBe(true);
  });

  it('requests a high-performance xrCompatible webgl2 context upfront', () => {
    const fakeCtx = {} as WebGL2RenderingContext;
    const getContext = vi.fn().mockReturnValue(fakeCtx);
    const ctx = createXRCompatibleWebGL2Context({ getContext } as unknown as Pick<
      HTMLCanvasElement,
      'getContext'
    >);
    expect(ctx).toBe(fakeCtx);
    expect(getContext).toHaveBeenCalledWith(
      'webgl2',
      expect.objectContaining({
        xrCompatible: true,
        powerPreference: 'high-performance',
        alpha: true,
        antialias: true,
      }),
    );
  });

  it('hides XRWebGLBinding.prototype.createProjectionLayer only when layers feature is absent and always restores it', async () => {
    const g = globalThis as unknown as { XRWebGLBinding?: unknown };
    const hadPrev = 'XRWebGLBinding' in g;
    const prev = g.XRWebGLBinding;

    class MockXRWebGLBinding {
      createProjectionLayer(): void {}
    }
    g.XRWebGLBinding = MockXRWebGLBinding;

    try {
      // Without 'layers': hidden inside callback, restored after success
      await withThreeXRLayersFallback({ enabledFeatures: ['local-floor'] }, async () => {
        expect('createProjectionLayer' in MockXRWebGLBinding.prototype).toBe(false);
      });
      expect('createProjectionLayer' in MockXRWebGLBinding.prototype).toBe(true);

      // Without 'layers': restored even if callback throws
      await expect(
        withThreeXRLayersFallback({ enabledFeatures: ['local-floor'] }, async () => {
          expect('createProjectionLayer' in MockXRWebGLBinding.prototype).toBe(false);
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect('createProjectionLayer' in MockXRWebGLBinding.prototype).toBe(true);

      // With 'layers': kept visible inside callback
      await withThreeXRLayersFallback({ enabledFeatures: ['local-floor', 'layers'] }, async () => {
        expect('createProjectionLayer' in MockXRWebGLBinding.prototype).toBe(true);
      });
      expect('createProjectionLayer' in MockXRWebGLBinding.prototype).toBe(true);

      // With 'layers' and forceFallback=true: hidden inside callback, restored after
      await withThreeXRLayersFallback(
        { enabledFeatures: ['local-floor', 'layers'] },
        async () => {
          expect('createProjectionLayer' in MockXRWebGLBinding.prototype).toBe(false);
        },
        true,
      );
      expect('createProjectionLayer' in MockXRWebGLBinding.prototype).toBe(true);
    } finally {
      if (hadPrev) g.XRWebGLBinding = prev;
      else delete g.XRWebGLBinding;
    }
  });

  it('captures Three.js end listener without ending the session and restores addEventListener', async () => {
    const end = vi.fn();
    const removed = vi.fn();
    const sessionListeners = new Map<string, EventListenerOrEventListenerObject[]>();
    const origAdd = (type: string, listener: EventListenerOrEventListenerObject | null) => {
      if (!listener) return;
      const list = sessionListeners.get(type) ?? [];
      list.push(listener);
      sessionListeners.set(type, list);
    };
    const fakeSession = {
      addEventListener: origAdd,
      removeEventListener: removed,
      end,
    };
    const internalOnEnd = vi.fn();

    const { detach } = await captureThreeXRSessionEnd(
      fakeSession as unknown as EventTarget,
      async () => {
        fakeSession.addEventListener('end', internalOnEnd);
      },
    );

    expect(fakeSession.addEventListener).toBe(origAdd);
    expect(internalOnEnd).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();

    detach();
    detach(); // idempotent
    expect(internalOnEnd).toHaveBeenCalledTimes(1);
    expect(end).not.toHaveBeenCalled();
  });

  it('extracts the wrist quaternion from the first matrix in fillPoses output', () => {
    const out: QuatTuple = [0, 0, 0, 1];
    const buf = new Float32Array(32);
    const cases = [
      new THREE.Quaternion(),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0.35, -1.1, 0.42, 'YXZ')),
    ];
    for (const expected of cases) {
      const mat = new THREE.Matrix4().compose(
        new THREE.Vector3(1.2, 0.8, -0.4),
        expected,
        new THREE.Vector3(1, 1, 1),
      );
      buf.set(mat.elements, 0);
      wristQuatFromJointMatrices(buf, out);
      const dot = Math.abs(out[0] * expected.x + out[1] * expected.y + out[2] * expected.z + out[3] * expected.w);
      expect(dot).toBeCloseTo(1, 6);
    }
  });
});

describe('waitForWebGLContextRestored', () => {
  it('returns immediately when the context is not lost', async () => {
    const canvas = createFakeTarget();
    await waitForWebGLContextRestored(canvas, { isContextLost: () => false }, 50);
  });

  it('waits until webglcontextrestored fires when lost', async () => {
    const canvas = createFakeTarget();
    let lost = true;
    let settled = false;
    const promise = waitForWebGLContextRestored(canvas, { isContextLost: () => lost }, 500).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    lost = false;
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    await promise;
    expect(settled).toBe(true);
  });

  it('rejects on timeout when context is never restored', async () => {
    vi.useFakeTimers();
    const canvas = createFakeTarget();
    const promise = waitForWebGLContextRestored(canvas, { isContextLost: () => true }, 200);
    const expectation = expect(promise).rejects.toThrow('Timed out waiting for WebGL context restore');
    await vi.advanceTimersByTimeAsync(200);
    await expectation;
  });
});

describe('ensureXRCompatibleContext', () => {
  it('is a no-op when context is already xrCompatible and alive', async () => {
    const canvas = createFakeTarget();
    const makeXRCompatible = vi.fn().mockResolvedValue(undefined);
    const gl: XRWebGLContextLike = {
      isContextLost: () => false,
      getContextAttributes: () => ({ xrCompatible: true }),
      makeXRCompatible,
    };
    await ensureXRCompatibleContext(canvas, gl, 200);
    expect(makeXRCompatible).not.toHaveBeenCalled();
  });

  it('waits for restore before calling makeXRCompatible when already lost', async () => {
    const canvas = createFakeTarget();
    let lost = true;
    let compatible = false;
    const order: string[] = [];
    const gl: XRWebGLContextLike = {
      isContextLost: () => lost,
      getContextAttributes: () => ({ xrCompatible: compatible }),
      makeXRCompatible: vi.fn(async () => {
        order.push('makeXRCompatible');
        expect(lost).toBe(false);
        compatible = true;
      }),
    };

    const promise = ensureXRCompatibleContext(canvas, gl, 500);
    await Promise.resolve();
    expect(gl.makeXRCompatible).not.toHaveBeenCalled();
    order.push('restore');
    lost = false;
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    await promise;
    expect(order).toEqual(['restore', 'makeXRCompatible']);
  });

  it('waits for webglcontextrestored when makeXRCompatible loses context and resolves before restore', async () => {
    const canvas = createFakeTarget();
    let lost = false;
    let compatible = false;
    let finished = false;
    const gl: XRWebGLContextLike = {
      isContextLost: () => lost,
      getContextAttributes: () => ({ xrCompatible: compatible }),
      makeXRCompatible: vi.fn(async () => {
        if (!compatible) {
          lost = true;
          canvas.dispatchEvent(new Event('webglcontextlost'));
        }
      }),
    };

    const promise = ensureXRCompatibleContext(canvas, gl, 500).then(() => {
      finished = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(finished).toBe(false);

    lost = false;
    compatible = true;
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    await promise;
    expect(finished).toBe(true);
    expect(gl.makeXRCompatible).toHaveBeenCalledTimes(1);
  });

  it('waits for restore and retries once when makeXRCompatible rejects due to context loss', async () => {
    const canvas = createFakeTarget();
    let lost = false;
    let compatible = false;
    let calls = 0;
    const gl: XRWebGLContextLike = {
      isContextLost: () => lost,
      getContextAttributes: () => ({ xrCompatible: compatible }),
      makeXRCompatible: vi.fn(async () => {
        calls++;
        if (calls === 1) {
          lost = true;
          canvas.dispatchEvent(new Event('webglcontextlost'));
          throw new Error('Context lost during makeXRCompatible');
        }
        compatible = true;
      }),
    };

    const promise = ensureXRCompatibleContext(canvas, gl, 500);
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);
    lost = false;
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    await promise;
    expect(calls).toBe(2);
  });

  it('handles synchronous loss and restore before makeXRCompatible resolves without timing out', async () => {
    vi.useFakeTimers();
    const canvas = createFakeTarget();
    let compatible = false;
    const gl: XRWebGLContextLike = {
      isContextLost: () => false,
      getContextAttributes: () => ({ xrCompatible: compatible }),
      makeXRCompatible: vi.fn(async () => {
        canvas.dispatchEvent(new Event('webglcontextlost'));
        compatible = true;
        canvas.dispatchEvent(new Event('webglcontextrestored'));
      }),
    };
    await ensureXRCompatibleContext(canvas, gl, 200);
    expect(gl.makeXRCompatible).toHaveBeenCalledTimes(1);
  });

  it('propagates non-context-loss rejections immediately', async () => {
    const canvas = createFakeTarget();
    const gl: XRWebGLContextLike = {
      isContextLost: () => false,
      getContextAttributes: () => ({ xrCompatible: false }),
      makeXRCompatible: vi.fn().mockRejectedValue(new Error('No XR adapter')),
    };
    await expect(ensureXRCompatibleContext(canvas, gl, 200)).rejects.toThrow('No XR adapter');
    expect(gl.makeXRCompatible).toHaveBeenCalledTimes(1);
  });
});

describe('bindXRSession', () => {
  it('probes eye resolution and resets renderer state and clear color before setSession', async () => {
    const callOrder: string[] = [];
    const probeCtor = vi.fn().mockImplementation(function MockXRWebGLLayer() {
      callOrder.push('probe');
      return { framebufferWidth: 2400 };
    });
    vi.stubGlobal('XRWebGLLayer', probeCtor);

    const canvas = createFakeTarget();
    const session = createFakeSession();
    const gl: XRWebGLContextLike = {
      isContextLost: () => false,
      getContextAttributes: () => ({ xrCompatible: true }),
    };
    const renderer: XRRendererLike = {
      getContext: () => gl,
      setClearColor: vi.fn((color, alpha) => {
        callOrder.push(`clearColor:${color}:${alpha}`);
      }),
      state: {
        reset: vi.fn(() => {
          callOrder.push('reset');
        }),
      },
      xr: {
        setFramebufferScaleFactor: vi.fn((scale) => {
          callOrder.push(`scale:${scale}`);
        }),
        setSession: vi.fn(async () => {
          callOrder.push('setSession');
        }),
      },
    };

    const bound = await bindXRSession({
      session,
      canvas,
      renderer,
      graphics: { id: 'full', eyeWidthPx: 1200, maxEyeWidthPx: null },
      clearColorHex: CLEAR_COLOR_HEX,
      signal: new AbortController().signal,
      ensureCompatible: async () => {
        callOrder.push('ensureCompatible');
      },
    });
    expect(bound).not.toBeNull();
    expect(callOrder).toEqual([
      'ensureCompatible',
      'probe',
      'scale:1',
      'reset',
      `clearColor:${CLEAR_COLOR_HEX}:1`,
      'setSession',
    ]);
  });

  it('probes eyeScale > 1 up to native framebuffer scale factor without creating a throwaway layer', () => {
    const session = createFakeSession();
    const gl: XRWebGLContextLike = {
      isContextLost: () => false,
      getContextAttributes: () => ({ xrCompatible: true }),
    };
    const probeCtor = vi.fn();
    Object.assign(probeCtor, { getNativeFramebufferScaleFactor: () => 2 });
    vi.stubGlobal('XRWebGLLayer', probeCtor);

    expect(probeEyeResolutionScale(session, gl, { eyeWidthPx: null, maxEyeWidthPx: null, eyeScale: 1 })).toEqual({
      defaultEyePx: 0,
      scale: 1,
    });
    expect(probeEyeResolutionScale(session, gl, { eyeWidthPx: null, maxEyeWidthPx: null, eyeScale: 1.25 })).toEqual({
      defaultEyePx: 0,
      scale: 1.25,
    });
    expect(probeEyeResolutionScale(session, gl, { eyeWidthPx: null, maxEyeWidthPx: null, eyeScale: 1.8 })).toEqual({
      defaultEyePx: 0,
      scale: 1.8,
    });
    expect(probeCtor).not.toHaveBeenCalled();
  });

  it('detaches and retries once when context is lost during setSession', async () => {
    const canvas = createFakeTarget();
    const session = createFakeSession();
    let lost = false;
    let attempt = 0;
    const detachSpy = vi.fn();
    const gl: XRWebGLContextLike = {
      isContextLost: () => lost,
      getContextAttributes: () => ({ xrCompatible: true }),
    };
    const renderer: XRRendererLike = {
      getContext: () => gl,
      setClearColor: vi.fn(),
      state: { reset: vi.fn() },
      xr: {
        setFramebufferScaleFactor: vi.fn(),
        setSession: vi.fn(async () => {
          attempt++;
          if (attempt === 1) {
            session.addEventListener('end', detachSpy);
            lost = true;
          }
        }),
      },
    };

    const bindPromise = bindXRSession({
      session,
      canvas,
      renderer,
      graphics: { id: 'full', eyeWidthPx: null, maxEyeWidthPx: null },
      clearColorHex: CLEAR_COLOR_HEX,
      signal: new AbortController().signal,
      ensureCompatible: async () => {
        /* already compatible */
      },
      timeoutMs: 500,
    });
    await flushMicrotasks();
    expect(detachSpy).toHaveBeenCalledTimes(1);
    expect(attempt).toBe(1);

    lost = false;
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    const bound = await bindPromise;
    expect(bound).not.toBeNull();
    expect(attempt).toBe(2);
  });

  it('detaches cleanly and returns null when aborted mid-await', async () => {
    const canvas = createFakeTarget();
    const session = createFakeSession();
    const abort = new AbortController();
    const detachSpy = vi.fn();
    let resolveSetSession = (): void => {
      /* replaced when setSession runs */
    };
    const gl: XRWebGLContextLike = {
      isContextLost: () => false,
      getContextAttributes: () => ({ xrCompatible: true }),
    };
    const renderer: XRRendererLike = {
      getContext: () => gl,
      setClearColor: vi.fn(),
      state: { reset: vi.fn() },
      xr: {
        setFramebufferScaleFactor: vi.fn(),
        setSession: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              session.addEventListener('end', detachSpy);
              resolveSetSession = resolve;
            }),
        ),
      },
    };

    const bindPromise = bindXRSession({
      session,
      canvas,
      renderer,
      graphics: { id: 'full', eyeWidthPx: null, maxEyeWidthPx: null },
      clearColorHex: CLEAR_COLOR_HEX,
      signal: abort.signal,
      ensureCompatible: async () => {
        /* already compatible */
      },
    });
    await flushMicrotasks();
    abort.abort();
    resolveSetSession();
    const bound = await bindPromise;
    expect(bound).toBeNull();
    expect(detachSpy).toHaveBeenCalledTimes(1);
  });
});

describe('watchXRFirstFrame', () => {
  it('disarms permanently once a frame is rendered', async () => {
    vi.useFakeTimers();
    const session = createFakeSession();
    const recover = vi.fn().mockResolvedValue(true);
    const onStalled = vi.fn();
    const watchdog = watchXRFirstFrame({
      session,
      signal: new AbortController().signal,
      hasRenderedFrame: () => false,
      hasReceivedXRFrame: () => false,
      isContextLost: () => false,
      recover,
      onStalled,
      recoverDelayMs: 1000,
      warnDelayMs: 1000,
    });
    await vi.advanceTimersByTimeAsync(500);
    watchdog.notifyFrameRendered();
    await vi.advanceTimersByTimeAsync(5000);
    expect(recover).not.toHaveBeenCalled();
    expect(onStalled).not.toHaveBeenCalled();
  });

  it('pauses while visibilityState is not visible and re-arms on visible', async () => {
    vi.useFakeTimers();
    const session = createFakeSession({ visibilityState: 'visible-blurred' });
    const recover = vi.fn().mockResolvedValue(false);
    const onStalled = vi.fn();
    watchXRFirstFrame({
      session,
      signal: new AbortController().signal,
      hasRenderedFrame: () => false,
      hasReceivedXRFrame: () => false,
      isContextLost: () => false,
      recover,
      onStalled,
      recoverDelayMs: 1000,
      warnDelayMs: 1500,
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(recover).not.toHaveBeenCalled();
    expect(onStalled).not.toHaveBeenCalled();

    Object.defineProperty(session, 'visibilityState', { value: 'visible', configurable: true });
    session.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(recover).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1500);
    expect(onStalled).toHaveBeenCalledWith('no-frames');
  });

  it.each([
    { isLost: false, receivedFrame: false, expected: 'no-frames' },
    { isLost: false, receivedFrame: true, expected: 'no-pose' },
    { isLost: true, receivedFrame: true, expected: 'context-lost' },
  ] as const)('reports $expected when recovery fails to produce a pose frame', async (tc) => {
    vi.useFakeTimers();
    const session = createFakeSession();
    const recover = vi.fn().mockResolvedValue(false);
    const onStalled = vi.fn();
    watchXRFirstFrame({
      session,
      signal: new AbortController().signal,
      hasRenderedFrame: () => false,
      hasReceivedXRFrame: () => tc.receivedFrame,
      isContextLost: () => tc.isLost,
      recover,
      onStalled,
      recoverDelayMs: 500,
      warnDelayMs: 750,
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(recover).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(750);
    expect(onStalled).toHaveBeenCalledTimes(1);
    expect(onStalled).toHaveBeenCalledWith(tc.expected);
  });
});

describe('XRSessionHost', () => {
  function createHostHarness(opts: { compatible?: boolean; lost?: boolean } = {}) {
    const canvas = createFakeTarget() as unknown as HTMLCanvasElement;
    let lost = opts.lost ?? false;
    let compatible = opts.compatible ?? false;
    const makeXRCompatible = vi.fn(async () => {
      compatible = true;
    });
    const setClearColor = vi.fn();
    const stateReset = vi.fn();
    const setSession = vi.fn().mockResolvedValue(undefined);
    const gl: XRWebGLContextLike = {
      isContextLost: () => lost,
      getContextAttributes: () => ({ xrCompatible: compatible }),
      makeXRCompatible,
    };
    const renderer = {
      getContext: () => gl,
      setClearColor,
      state: { reset: stateReset },
      xr: {
        setFramebufferScaleFactor: vi.fn(),
        setSession,
        getReferenceSpace: () => null,
        getBaseLayer: () => null,
        getBinding: () => null,
      },
    } as unknown as THREE.WebGLRenderer;
    const onContextRestored = vi.fn();
    const onXRSessionChange = vi.fn();
    const onXRStatus = vi.fn();
    const ctx: XRSessionHostContext = {
      canvas,
      renderer,
      camera: new THREE.PerspectiveCamera(),
      xrRig: new THREE.Group(),
      graphics: { id: 'full', eyeWidthPx: null, maxEyeWidthPx: null } as unknown as XRSessionHostContext['graphics'],
      clearColorHex: CLEAR_COLOR_HEX,
      screens: {
        clearLayers: vi.fn(),
        createLayers: vi.fn(() => []),
        syncLayers: vi.fn(),
      } as unknown as XRSessionHostContext['screens'],
      callbacks: { onFrame: vi.fn(), onXRSessionChange, onXRStatus },
      getHeadWorldPos: () => new THREE.Vector3(),
      applyRig: vi.fn(),
      onSelect: vi.fn(),
      onButton: vi.fn(),
      onReset: vi.fn(),
      onSessionStarted: vi.fn(),
      onSessionEnded: vi.fn(),
      onContextRestored,
      onLayersSynced: vi.fn(),
    };
    const host = new XRSessionHost(ctx);
    return {
      host,
      canvas,
      makeXRCompatible,
      setClearColor,
      stateReset,
      setSession,
      onContextRestored,
      onXRSessionChange,
      setLost: (next: boolean) => {
        lost = next;
      },
    };
  }

  it('warmUpXRContext deduplicates makeXRCompatible calls and skips when already compatible', async () => {
    const cold = createHostHarness({ compatible: false });
    await Promise.all([cold.host.warmUpXRContext(), cold.host.warmUpXRContext()]);
    expect(cold.makeXRCompatible).toHaveBeenCalledTimes(1);
    cold.host.dispose();

    const warm = createHostHarness({ compatible: true });
    await warm.host.warmUpXRContext();
    expect(warm.makeXRCompatible).not.toHaveBeenCalled();
    warm.host.dispose();
  });

  it('restores state, clear color, and active XR session on webglcontextrestored', async () => {
    const h = createHostHarness({ compatible: true });
    const session = createFakeSession();
    await h.host.adoptXRSession(session);
    expect(h.host.session).toBe(session);
    expect(h.setSession).toHaveBeenCalledTimes(1);

    h.stateReset.mockClear();
    h.setClearColor.mockClear();
    h.canvas.dispatchEvent(new Event('webglcontextlost'));
    expect(h.host.contextLost).toBe(true);
    h.host.recordPoseFrameRendered();
    expect(h.host.poseFrameCount).toBe(0);

    h.setLost(false);
    h.canvas.dispatchEvent(new Event('webglcontextrestored'));
    await flushMicrotasks();

    expect(h.stateReset).toHaveBeenCalled();
    expect(h.setClearColor).toHaveBeenCalledWith(CLEAR_COLOR_HEX, 1);
    expect(h.onContextRestored).toHaveBeenCalledTimes(1);
    expect(h.setSession).toHaveBeenCalledTimes(2);
    h.host.recordPoseFrameRendered();
    expect(h.host.poseFrameCount).toBe(1);
    h.host.dispose();
  });

  it('calls navigator.xr.requestSession synchronously inside enterVR', async () => {
    const h = createHostHarness({ compatible: true });
    const session = createFakeSession();
    let requestedSync = false;
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    vi.stubGlobal('navigator', {
      xr: {
        requestSession: vi.fn(() => {
          requestedSync = true;
          return Promise.resolve(session);
        }),
      },
    });
    const enterPromise = h.host.enterVR();
    expect(requestedSync).toBe(true);
    await enterPromise;
    expect(h.host.session).toBe(session);
    expect(h.onXRSessionChange).toHaveBeenCalledWith(true);
    h.host.dispose();
  });

  it('rebinds an active XR session only when eyeScaleChanged is true', async () => {
    const h = createHostHarness({ compatible: true });
    const session = createFakeSession();
    await h.host.adoptXRSession(session);
    expect(h.setSession).toHaveBeenCalledTimes(1);

    h.host.applyGraphicsChange(false);
    await flushMicrotasks();
    expect(h.setSession).toHaveBeenCalledTimes(1);

    h.host.applyGraphicsChange(true);
    await flushMicrotasks();
    expect(h.setSession).toHaveBeenCalledTimes(2);
    h.host.dispose();
  });
});
