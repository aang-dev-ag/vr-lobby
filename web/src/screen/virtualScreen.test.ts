import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VirtualScreen,
  canvasUv,
  createCrispScreenMaterial,
  createRgssScreenMaterial,
} from './virtualScreen.ts';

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

describe('createRgssScreenMaterial and live screen quality', () => {
  it('builds the 4-tap linear-light RGSS + CAS shader and swaps filter/anisotropy live', () => {
    const rgss = createRgssScreenMaterial(0.5);
    expect(rgss.name).toBe('virtual-screen-rgss');
    expect(rgss.toneMapped).toBe(false);
    expect(rgss.uniforms.uSharpness.value).toBeCloseTo(0.5);
    expect(rgss.fragmentShader).toContain('toLinear');
    expect(rgss.fragmentShader).toContain('0.375');
    rgss.dispose();

    const screen = new VirtualScreen({ label: 'Desktop', widthM: 2, heightM: 1.125, maxAnisotropy: 8, sharpness: 0.45, filter: 'fast' });
    const stream = { getVideoTracks: () => [{} as MediaStreamTrack] } as unknown as MediaStream;
    screen.setStream(stream);
    const mesh = screen.group.children[1] as THREE.Mesh;
    const oldMat = mesh.material as THREE.ShaderMaterial;
    const tex = oldMat.uniforms.uMap.value as THREE.Texture;
    expect(oldMat.name).toBe('virtual-screen-crisp');
    expect(tex.anisotropy).toBe(8);
    const oldDisposed = vi.fn();
    oldMat.addEventListener('dispose', oldDisposed);

    screen.setQuality({ maxAnisotropy: 16, sharpness: 0.6, filter: 'rgss' });
    const nextMat = mesh.material as THREE.ShaderMaterial;
    expect(nextMat).not.toBe(oldMat);
    expect(nextMat.name).toBe('virtual-screen-rgss');
    expect(nextMat.uniforms.uMap.value).toBe(tex);
    expect(nextMat.uniforms.uSharpness.value).toBeCloseTo(0.6);
    expect(tex.anisotropy).toBe(16);
    expect(tex.version).toBe(1);
    expect(oldDisposed).toHaveBeenCalledOnce();
    screen.dispose();
  });

  it('allows XRQuadLayer up to 4K and flags layerSizeDirty when video dimensions change', () => {
    const { screen, frame } = sharing();
    const createQuadLayer = vi.fn((init: { viewPixelWidth: number; viewPixelHeight: number }) => ({
      textureWidth: init.viewPixelWidth,
      textureHeight: init.viewPixelHeight,
    }));
    const binding = { createQuadLayer, getSubImage: () => ({ colorTexture: {} }) };
    vi.stubGlobal('XRRigidTransform', class {});

    frame(3840, 2160);
    screen.tryCreateXRLayer(binding as unknown as XRWebGLBinding, {} as XRReferenceSpace);
    expect(createQuadLayer).toHaveBeenCalledWith(expect.objectContaining({ viewPixelWidth: 3840, viewPixelHeight: 2160 }));
    expect(screen.layerSizeDirty).toBe(false);

    frame(2560, 1440);
    expect(screen.layerSizeDirty).toBe(true);
    screen.clearXRLayer();
    expect(screen.layerSizeDirty).toBe(false);
    screen.dispose();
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
    const tex = mat.uniforms.uMap.value as THREE.Texture;
    expect(tex).toBeInstanceOf(THREE.Texture);
    expect(tex).not.toBeInstanceOf(THREE.VideoTexture);
    expect(tex.anisotropy).toBe(16);
    expect(tex.colorSpace).toBe(THREE.NoColorSpace);
    expect(tex.generateMipmaps).toBe(true);
    expect(tex.minFilter).toBe(THREE.LinearMipmapLinearFilter);
    expect(tex.flipY).toBe(true);
    expect(tex.version).toBe(0);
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

/** A screen sharing a video whose frames and size the test hands out. */
function sharing() {
  let frame: (() => void) | null = null;
  const video = {
    play: async () => {},
    readyState: 4,
    videoWidth: 0,
    videoHeight: 0,
    width: 0,
    height: 0,
    requestVideoFrameCallback: (cb: () => void) => ((frame = cb), 1),
    cancelVideoFrameCallback: () => {},
  };
  vi.stubGlobal('document', { createElement: (tag: string) => (tag === 'canvas' ? { width: 0, height: 0, getContext: () => null } : video) });
  vi.stubGlobal('HTMLMediaElement', { HAVE_CURRENT_DATA: 2 });
  const screen = new VirtualScreen({ label: 'Desktop', widthM: 2, heightM: 1.125, maxAnisotropy: 8 });
  screen.setStream({ getVideoTracks: () => [{} as MediaStreamTrack] } as unknown as MediaStream);
  const mesh = screen.group.children[1] as THREE.Mesh;
  const mat = mesh.material as THREE.ShaderMaterial;
  return {
    screen,
    video,
    mesh,
    tex: () => mat.uniforms.uMap!.value as THREE.Texture,
    frame: (w: number, h: number) => {
      Object.assign(video, { videoWidth: w, videoHeight: h });
      frame!();
    },
    update: () => screen.update({ getContext: () => ({}) } as unknown as THREE.WebGLRenderer),
  };
}

describe('VirtualScreen uploading video frames', () => {
  it('waits for the size, sets it on the element and uploads only new frames into one texture', () => {
    const { screen, video, tex, frame, update } = sharing();
    const first = tex();
    update();
    expect(first.version).toBe(0);
    // The size arrives without another frame: the one still owed goes up.
    Object.assign(video, { videoWidth: 1920, videoHeight: 1080 });
    update();
    expect([video.width, video.height]).toEqual([1920, 1080]);
    expect(first.version).toBe(1);
    update();
    expect(first.version).toBe(1);
    frame(1920, 1080);
    update();
    expect(tex()).toBe(first);
    expect(first.version).toBe(2);
    screen.dispose();
  });

  it('takes another texture for another size, since its storage cannot be resized', () => {
    const { screen, video, tex, frame, update } = sharing();
    frame(1920, 1080);
    update();
    const first = tex();
    const disposed = vi.fn();
    first.addEventListener('dispose', disposed);
    frame(1280, 720);
    update();
    expect(disposed).toHaveBeenCalledOnce();
    expect(tex()).not.toBe(first);
    expect(tex().version).toBe(1);
    expect(tex().anisotropy).toBe(8);
    expect([video.width, video.height]).toEqual([1280, 720]);
    screen.dispose();
  });

  it('leaves the texture alone while the quad layer takes the frames, and feeds it when it is looked at', () => {
    const { screen, mesh, tex, frame } = sharing();
    const gl = { getParameter: () => null, pixelStorei: () => {}, bindTexture: () => {}, texSubImage2D: vi.fn() };
    const binding = { createQuadLayer: () => ({ textureWidth: 1920, textureHeight: 1080 }), getSubImage: () => ({ colorTexture: {} }) };
    vi.stubGlobal('XRRigidTransform', class {});
    screen.tryCreateXRLayer(binding as unknown as XRWebGLBinding, {} as XRReferenceSpace);
    const update = () =>
      screen.update({ getContext: () => gl } as unknown as THREE.WebGLRenderer, {} as XRFrame, binding as unknown as XRWebGLBinding);
    frame(1920, 1080);
    update();
    expect(gl.texSubImage2D).toHaveBeenCalledOnce();
    expect(tex().version).toBe(0);

    const restore = screen.drawInScene();
    expect((mesh.material as THREE.ShaderMaterial).name).toBe('virtual-screen-crisp');
    expect(tex().version).toBe(1);
    restore();

    // Leaving VR: a still picture sends no new frame, the last one must still show.
    screen.clearXRLayer();
    screen.update({} as THREE.WebGLRenderer);
    expect(tex().version).toBe(2);
    screen.dispose();
  });

  it('keeps the fixed meshes matrices in step with the screen size', () => {
    const { screen, mesh } = sharing();
    expect(mesh.matrixAutoUpdate).toBe(false);
    screen.setWidth(3);
    expect(new THREE.Vector3().setFromMatrixScale(mesh.matrix).x).toBeCloseTo(3);
    expect(new THREE.Vector3().setFromMatrixScale((screen.group.children[0] as THREE.Mesh).matrix).x).toBeCloseTo(3.07);
    screen.dispose();
  });
});

describe('VirtualScreen showing a canvas of the page', () => {
  it('turns an area counted from the canvas top into coordinates counted from the texture bottom', () => {
    expect(canvasUv(undefined, 200, 100)).toEqual({ u0: 0, v0: 0, u1: 1, v1: 1 });
    expect(canvasUv({ x: 50, y: 10, w: 100, h: 40 }, 200, 100)).toEqual({ u0: 0.25, v0: 0.5, u1: 0.75, v1: 0.9 });
  });

  it('crops by the corners, uploads only new paintings, lights on the GPU and needs no video or layer', () => {
    const screen = new VirtualScreen({ label: 'Panel', widthM: 1, heightM: 1, maxAnisotropy: 4 });
    const mesh = screen.group.children[1] as THREE.Mesh;
    const fallback = mesh.material;
    let paints = 1;
    let lit: { rect: { x: number; y: number; w: number; h: number }; radius: number } | null = null;
    const canvas = { width: 200, height: 100 } as HTMLCanvasElement;
    screen.setCanvas({ canvas, area: { x: 50, y: 10, w: 100, h: 40 }, paints: () => paints, lit: () => lit });
    const mat = mesh.material as THREE.ShaderMaterial;
    const tex = mat.uniforms.uMap!.value as THREE.CanvasTexture;
    expect(tex).toBeInstanceOf(THREE.CanvasTexture);
    expect(tex.colorSpace).toBe(THREE.NoColorSpace);
    expect([...mesh.geometry.getAttribute('uv').array]).toEqual([0.25, 0.9, 0.75, 0.9, 0.25, 0.5, 0.75, 0.5].map((n) => Math.fround(n)));
    expect(screen.heightM).toBeCloseTo(0.4);
    expect(screen.isSharing && screen.isCanvas).toBe(true);
    expect(screen.video.srcObject ?? null).toBeNull();
    expect(screen.tryCreateXRLayer({ createQuadLayer: vi.fn() } as unknown as XRWebGLBinding, {} as XRReferenceSpace)).toBeNull();
    screen.clearXRLayer();
    expect(mesh.material).toBe(mat);

    const version = tex.version;
    screen.update({} as THREE.WebGLRenderer);
    expect(tex.version).toBe(version);
    paints++;
    lit = { rect: { x: 60, y: 20, w: 30, h: 10 }, radius: 4 };
    screen.update({} as THREE.WebGLRenderer);
    expect(tex.version).toBe(version + 1);
    expect((mat.uniforms.uHoverRect!.value as THREE.Vector4).toArray()).toEqual([60, 20, 30, 10]);

    const gone = vi.fn();
    tex.addEventListener('dispose', gone);
    mat.addEventListener('dispose', gone);
    screen.setStream(null);
    expect(gone).toHaveBeenCalledTimes(2);
    expect(mesh.material).toBe(fallback);
    expect([...mesh.geometry.getAttribute('uv').array]).toEqual([0, 1, 1, 1, 0, 0, 1, 0]);
    screen.dispose();
  });
});

