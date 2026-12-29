import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { wristQuatFromJointMatrices } from './xrHands.ts';
import {
  captureThreeXRSessionEnd,
  createXRCompatibleWebGL2Context,
  hasXRLayerFeature,
  withThreeXRLayersFallback,
} from './xrSession.ts';
import type { QuatTuple } from '../protocol/packets.ts';
import { quadLayerHalfExtents } from '../screen/virtualScreen.ts';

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
