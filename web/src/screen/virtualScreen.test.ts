import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VirtualScreen, createCrispScreenMaterial } from './virtualScreen.ts';

beforeEach(() => {
  vi.stubGlobal('document', {
    createElement: (tag: string) =>
      tag === 'canvas' ? { width: 0, height: 0, getContext: () => null } : { play: async () => {}, readyState: 4 },
  });
  vi.stubGlobal('MediaStream', class {});
});

afterEach(() => void vi.unstubAllGlobals());

describe('createCrispScreenMaterial', () => {
  it('sets expected uniforms and clamps sharpness into [0, 1]', () => {
    const mat = createCrispScreenMaterial();
    expect(mat.name).toBe('virtual-screen-crisp');
    expect(mat.toneMapped).toBe(false);
    expect(mat.uniforms.uMap.value).toBeNull();
    expect(mat.uniforms.uTexSize.value).toBeInstanceOf(THREE.Vector2);
    expect(mat.uniforms.uTexSize.value.toArray()).toEqual([1920, 1080]);
    expect(mat.uniforms.uSharpness.value).toBeCloseTo(0.45);
    expect(mat.fragmentShader).toContain('dFdx');
    expect(mat.fragmentShader).toContain('#include <colorspace_fragment>');

    expect(createCrispScreenMaterial(-1).uniforms.uSharpness.value).toBe(0);
    expect(createCrispScreenMaterial(2.5).uniforms.uSharpness.value).toBe(1);
    mat.dispose();
  });
});

describe('VirtualScreen crisp fallback material', () => {
  it('keeps anisotropy up to 16, binds video texture to uMap, and restores material after capture blanking', () => {
    const screen = new VirtualScreen({ label: 'Desktop', widthM: 2, heightM: 1.125, maxAnisotropy: 16, sharpness: 0.45 });
    const stream = { getVideoTracks: () => [{} as MediaStreamTrack] } as unknown as MediaStream;
    screen.setStream(stream);

    const mesh = screen.group.children[1] as THREE.Mesh;
    const mat = mesh.material as THREE.ShaderMaterial;
    expect(mat).toBeInstanceOf(THREE.ShaderMaterial);
    expect(mat.name).toBe('virtual-screen-crisp');
    expect(mat.uniforms.uMap.value).toBeInstanceOf(THREE.VideoTexture);
    expect((mat.uniforms.uMap.value as THREE.VideoTexture).anisotropy).toBe(16);
    expect(mat.uniforms.uSharpness.value).toBeCloseTo(0.45);

    const restore = screen.blankForCapture();
    expect(mesh.material).not.toBe(mat);
    restore();
    expect(mesh.material).toBe(mat);

    screen.setStream(null);
    expect(mat.uniforms.uMap.value).toBeNull();
    screen.dispose();
  });
});
