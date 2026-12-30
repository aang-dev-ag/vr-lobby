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
    expect(mat.fragmentShader).not.toContain('pow(');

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

    const restore = screen.drawInScene();
    expect(mesh.material).toBe(mat);
    restore();
    expect(mesh.material).toBe(mat);

    screen.setStream(null);
    expect(mat.uniforms.uMap.value).toBeNull();
    screen.dispose();
  });

  it('switches between the waiting StatusScreen and live video mesh, and toggles the Tag hint strip', () => {
    const screen = new VirtualScreen({ label: 'Desktop', widthM: 2, heightM: 1.125, maxAnisotropy: 4 });
    const stream = { getVideoTracks: () => [{} as MediaStreamTrack] } as unknown as MediaStream;

    screen.setStatusText('Waiting for video…');
    expect(screen.group.children[1].visible).toBe(false);
    expect(screen.group.children[3].visible).toBe(true);

    screen.setControlHint('Click enabled', true);
    expect(screen.group.children[2].visible).toBe(true);
    screen.setControlHint(null);
    expect(screen.group.children[2].visible).toBe(false);

    screen.setStream(stream);
    expect(screen.group.children[1].visible).toBe(true);
    expect(screen.group.children[3].visible).toBe(false);

    screen.setStream(null);
    expect(screen.group.children[1].visible).toBe(false);
    expect(screen.group.children[3].visible).toBe(true);
    screen.dispose();
  });

  it('uses Tag components for chrome without disposing the shared Surface plane geometry', () => {
    const screen = new VirtualScreen({ label: 'Desktop', widthM: 2, heightM: 1.125, maxAnisotropy: 4 });
    const waitingMesh = screen.group.children[3] as THREE.Mesh;
    const planeDisposed = vi.fn();
    waitingMesh.geometry.addEventListener('dispose', planeDisposed);

    screen.setChrome({ shared: true });
    expect(screen.group.children.length).toBe(6);
    const gripMesh = screen.group.children[4] as THREE.Mesh;
    expect(gripMesh.geometry).toBe(waitingMesh.geometry);

    screen.setChrome(null);
    expect(screen.group.children.length).toBe(4);
    screen.dispose();
    expect(planeDisposed).not.toHaveBeenCalled();
  });

  it('hits only the front face by default and both sides when requested', () => {
    const screen = new VirtualScreen({ label: 'Desktop', widthM: 2, heightM: 1, maxAnisotropy: 4 });
    const frontOrigin = new THREE.Vector3(0, 0, 2);
    const frontDir = new THREE.Vector3(0, 0, -1);
    const backOrigin = new THREE.Vector3(0, 0, -2);
    const backDir = new THREE.Vector3(0, 0, 1);

    expect(screen.intersectRay(frontOrigin, frontDir)?.distance).toBeCloseTo(2);
    expect(screen.intersectRay(backOrigin, backDir)).toBeNull();
    expect(screen.intersectRay(backOrigin, backDir, true)?.distance).toBeCloseTo(2);
    expect(screen.intersectRay(backOrigin, frontDir, true)).toBeNull();
    screen.dispose();
  });
});
