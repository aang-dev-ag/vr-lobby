import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { Backdrop } from './backdrops.ts';
import { SkyBaker } from './skyBaker.ts';

function createMockRenderer(opts: {
  isContextLost?: () => boolean;
  onRender?: () => void;
  initialTarget?: THREE.WebGLRenderTarget | null;
  initialCubeFace?: number;
  initialMipLevel?: number;
  initialXrEnabled?: boolean;
  initialAutoClear?: boolean;
}) {
  let target: THREE.WebGLRenderTarget | null = opts.initialTarget ?? null;
  let cubeFace = opts.initialCubeFace ?? 2;
  let mipLevel = opts.initialMipLevel ?? 1;
  const renderer = {
    coordinateSystem: THREE.WebGLCoordinateSystem,
    autoClear: opts.initialAutoClear ?? false,
    xr: { enabled: opts.initialXrEnabled ?? true },
    getContext: () => ({
      isContextLost: opts.isContextLost ?? (() => false),
    }),
    getRenderTarget: () => target,
    getActiveCubeFace: () => cubeFace,
    getActiveMipmapLevel: () => mipLevel,
    setRenderTarget: vi.fn((next: THREE.WebGLRenderTarget | null, face = 0, level = 0) => {
      target = next;
      cubeFace = face;
      mipLevel = level;
    }),
    render: vi.fn(() => {
      opts.onRender?.();
    }),
  };
  return renderer as unknown as THREE.WebGLRenderer & {
    render: ReturnType<typeof vi.fn>;
    setRenderTarget: ReturnType<typeof vi.fn>;
  };
}

describe('SkyBaker', () => {
  it('skips rendering and advancing when the WebGL context is already lost', () => {
    const geom = new THREE.SphereGeometry(10, 8, 6);
    const baker = new SkyBaker(geom, 16);
    const sky = new THREE.MeshBasicMaterial();
    const renderer = createMockRenderer({ isContextLost: () => true });

    baker.start(sky);
    expect(baker.step(renderer)).toBe(false);
    expect(renderer.render).not.toHaveBeenCalled();
    expect(baker.material.uniforms.uSky?.value).toBeNull();

    baker.dispose();
    sky.dispose();
    geom.dispose();
  });

  it('does not advance face or publish cubemap when context is lost during render, and restores renderer state', () => {
    const geom = new THREE.SphereGeometry(10, 8, 6);
    const baker = new SkyBaker(geom, 16);
    const sky = new THREE.MeshBasicMaterial();
    const prevTarget = new THREE.WebGLRenderTarget(4, 4);
    let lost = false;
    let loseOnRender = true;
    let sawAutoClear = false;
    let sawXrEnabled = true;

    const renderer = createMockRenderer({
      isContextLost: () => lost,
      initialTarget: prevTarget,
      initialCubeFace: 3,
      initialMipLevel: 2,
      initialXrEnabled: true,
      initialAutoClear: false,
      onRender: () => {
        sawAutoClear = renderer.autoClear;
        sawXrEnabled = renderer.xr.enabled;
        if (loseOnRender) {
          loseOnRender = false;
          lost = true;
        }
      },
    });

    baker.start(sky);
    expect(baker.step(renderer)).toBe(false);
    expect(sawAutoClear).toBe(true);
    expect(sawXrEnabled).toBe(false);
    expect(renderer.xr.enabled).toBe(true);
    expect(renderer.autoClear).toBe(false);
    expect(renderer.getRenderTarget()).toBe(prevTarget);
    expect(renderer.getActiveCubeFace()).toBe(3);
    expect(renderer.getActiveMipmapLevel()).toBe(2);
    expect(baker.material.uniforms.uSky?.value).toBeNull();

    // Context recovers: all 6 faces must still render before completing because the lost face did not advance.
    lost = false;
    for (let i = 0; i < 5; i++) {
      expect(baker.step(renderer)).toBe(false);
    }
    expect(baker.step(renderer)).toBe(true);
    expect(baker.material.uniforms.uSky?.value).not.toBeNull();

    baker.dispose();
    prevTarget.dispose();
    sky.dispose();
    geom.dispose();
  });

  it('invalidates both in-flight jobs and published cubemap textures', () => {
    const geom = new THREE.SphereGeometry(10, 8, 6);
    const baker = new SkyBaker(geom, 16);
    const sky = new THREE.MeshBasicMaterial();
    const renderer = createMockRenderer({});

    baker.start(sky);
    for (let i = 0; i < 6; i++) baker.step(renderer);
    expect(baker.material.uniforms.uSky?.value).not.toBeNull();

    baker.start(sky);
    baker.invalidate();
    expect(baker.material.uniforms.uSky?.value).toBeNull();
    expect(baker.step(renderer)).toBe(false);
    expect(renderer.render).toHaveBeenCalledTimes(6);

    baker.dispose();
    sky.dispose();
    geom.dispose();
  });
});

describe('Backdrop restore and deferred baking', () => {
  it('switches immediately back to live shader on restore() and starts a fresh re-bake', () => {
    const backdrop = new Backdrop({ bakeSkies: true, skyFacePx: 16 });
    const renderer = createMockRenderer({});

    expect(backdrop.set('synthwave')).toBe(true);
    expect(backdrop.baked).toBe(false);
    for (let i = 0; i < 6; i++) backdrop.update(0.016, renderer);
    expect(backdrop.baked).toBe(true);

    backdrop.restore();
    expect(backdrop.baked).toBe(false);

    // allowBake=false must not advance the baker even across many updates.
    const callsBefore = renderer.render.mock.calls.length;
    for (let i = 0; i < 10; i++) backdrop.update(0.016, renderer, false);
    expect(renderer.render).toHaveBeenCalledTimes(callsBefore);
    expect(backdrop.baked).toBe(false);

    // Once baking is allowed again, 6 frames complete the fresh bake.
    for (let i = 0; i < 6; i++) backdrop.update(0.016, renderer, true);
    expect(backdrop.baked).toBe(true);

    backdrop.dispose();
  });

  it('switches cleanly between baked and live skies and updates grid smoothing', () => {
    const backdrop = new Backdrop({ bakeSkies: true, skyFacePx: 16 });
    const renderer = createMockRenderer({});
    const grid = backdrop.group.children[2] as THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
    expect(grid.material.name).toBe('backdrop-grid');
    expect(grid.material.uniforms.uSmooth!.value).toBe(1);

    backdrop.set('synthwave');
    for (let i = 0; i < 6; i++) backdrop.update(0.016, renderer);
    expect(backdrop.baked).toBe(true);

    backdrop.setQuality({ bakeSkies: false, skyFacePx: 16, smoothGrid: false });
    expect(backdrop.baked).toBe(false);
    expect(grid.material.uniforms.uSmooth!.value).toBe(0);

    backdrop.setQuality({ bakeSkies: true, skyFacePx: 32, smoothGrid: true });
    expect(grid.material.uniforms.uSmooth!.value).toBe(1);
    for (let i = 0; i < 6; i++) backdrop.update(0.016, renderer);
    expect(backdrop.baked).toBe(true);

    backdrop.dispose();
  });
});
