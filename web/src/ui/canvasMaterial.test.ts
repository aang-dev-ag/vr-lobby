import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  createCanvasMaterial,
  createCanvasMaterial as makeMat,
  createCanvasTexture,
  getUiAnisotropy,
  setCanvasMaterialHover,
  setCanvasMaterialMap,
  setCanvasMaterialOpacity,
  setUiQuality,
} from './canvasMaterial.ts';

describe('canvasMaterial', () => {
  it('creates RGBA8 NoColorSpace CanvasTextures with requested anisotropy', () => {
    const tex = createCanvasTexture({ width: 64, height: 64 } as HTMLCanvasElement, 4);
    expect(tex.colorSpace).toBe(THREE.NoColorSpace);
    expect(tex.anisotropy).toBe(4);

    const defaultAniso = createCanvasTexture({ width: 64, height: 64 } as HTMLCanvasElement, 1);
    expect(defaultAniso.colorSpace).toBe(THREE.NoColorSpace);
    expect(defaultAniso.anisotropy).toBe(1);
    tex.dispose();
    defaultAniso.dispose();
  });

  it('configures base material flags and updates map and opacity uniforms', () => {
    const mat = createCanvasMaterial({ alphaTest: 0.5, depthTest: false, depthWrite: false, opacity: 0.75 });
    expect(mat.transparent).toBe(true);
    expect(mat.toneMapped).toBe(false);
    expect(mat.depthTest).toBe(false);
    expect(mat.depthWrite).toBe(false);
    expect(mat.opacity).toBe(0.75);
    expect(mat.uniforms.uHasMap!.value).toBe(0);
    expect(mat.uniforms.uAlphaTest!.value).toBe(0.5);
    expect(mat.uniforms.uOpacity!.value).toBe(0.75);
    expect(mat.uniforms.uHoverRect).toBeUndefined();

    const tex = createCanvasTexture({ width: 32, height: 32 } as HTMLCanvasElement, 4);
    setCanvasMaterialMap(mat, tex);
    expect(mat.uniforms.uMap!.value).toBe(tex);
    expect(mat.uniforms.uHasMap!.value).toBe(1);

    setCanvasMaterialMap(mat, null);
    expect(mat.uniforms.uMap!.value).toBeNull();
    expect(mat.uniforms.uHasMap!.value).toBe(0);

    setCanvasMaterialOpacity(mat, 0.25);
    expect(mat.opacity).toBe(0.25);
    expect(mat.uniforms.uOpacity!.value).toBe(0.25);

    tex.dispose();
    mat.dispose();
  });

  it('initializes, sets, and clears hover overlay uniforms', () => {
    const tex = createCanvasTexture({ width: 100, height: 50 } as HTMLCanvasElement, 4);
    const mat = makeMat({ map: tex, hoverCanvasSize: [1696, 1184] });
    expect(mat.uniforms.uHasMap!.value).toBe(1);
    expect((mat.uniforms.uCanvasSize!.value as THREE.Vector2).toArray()).toEqual([1696, 1184]);
    expect((mat.uniforms.uHoverRect!.value as THREE.Vector4).toArray()).toEqual([0, 0, 0, 0]);
    expect((mat.uniforms.uHoverStyle!.value as THREE.Vector3).toArray()).toEqual([18, 7, 0]);

    setCanvasMaterialHover(mat, { x: 100, y: 200, w: 300, h: 96 }, 14, 6, 960);
    expect((mat.uniforms.uHoverRect!.value as THREE.Vector4).toArray()).toEqual([100, 200, 300, 96]);
    expect((mat.uniforms.uHoverStyle!.value as THREE.Vector3).toArray()).toEqual([14, 6, 960]);

    setCanvasMaterialHover(mat, null);
    expect((mat.uniforms.uHoverRect!.value as THREE.Vector4).toArray()).toEqual([0, 0, 0, 0]);

    setCanvasMaterialHover(mat, { x: 10, y: 20, w: 0, h: 40 });
    expect((mat.uniforms.uHoverRect!.value as THREE.Vector4).toArray()).toEqual([0, 0, 0, 0]);

    tex.dispose();
    mat.dispose();
  });

  it('updates managed textures and materials live via setUiQuality and stops updating after dispose', () => {
    setUiQuality({ anisotropy: 4, lodBias: 0, smoothCutout: true });
    const managed = createCanvasTexture({ width: 64, height: 64 } as HTMLCanvasElement);
    const explicit = createCanvasTexture({ width: 64, height: 64 } as HTMLCanvasElement, 2);
    const mat = createCanvasMaterial({ alphaTest: 0.5 });

    expect(getUiAnisotropy()).toBe(4);
    expect(managed.anisotropy).toBe(4);
    expect(explicit.anisotropy).toBe(2);
    expect(mat.uniforms.uLodBias!.value).toBe(0);
    expect(mat.uniforms.uSmoothCutout!.value).toBe(1);

    const startVersion = managed.version;
    setUiQuality({ anisotropy: 16, lodBias: -0.65, smoothCutout: false });
    expect(getUiAnisotropy()).toBe(16);
    expect(managed.anisotropy).toBe(16);
    expect(managed.version).toBe(startVersion + 1);
    expect(explicit.anisotropy).toBe(2);
    expect(mat.uniforms.uLodBias!.value).toBe(-0.65);
    expect(mat.uniforms.uSmoothCutout!.value).toBe(0);

    // Repeating the same anisotropy must not trigger another texture upload.
    setUiQuality({ anisotropy: 16, lodBias: -0.25 });
    expect(managed.version).toBe(startVersion + 1);
    expect(mat.uniforms.uLodBias!.value).toBe(-0.25);

    managed.dispose();
    mat.dispose();
    setUiQuality({ anisotropy: 4, lodBias: 0, smoothCutout: true });
    expect(managed.anisotropy).toBe(16);
    expect(mat.uniforms.uLodBias!.value).toBe(-0.25);
    explicit.dispose();
  });
});
