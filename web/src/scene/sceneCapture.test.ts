import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VirtualScreen } from '../screen/virtualScreen.ts';
import { CAPTURE_VIEWS } from './captureTypes.ts';
import { SceneCapture, flipRows, type CaptureRenderer, type CaptureRequest } from './sceneCapture.ts';

/** No WebGL here: this renderer notes what it is asked to draw, and with which settings. */
function fakeRenderer() {
  const calls: Array<{ xr: boolean; target: unknown; screens: THREE.Material[]; hidden: boolean }> = [];
  let target: unknown = 'headset';
  const mark = new THREE.Group();
  const renderer = {
    xr: { enabled: true },
    getRenderTarget: () => target,
    getActiveCubeFace: () => 0,
    getActiveMipmapLevel: () => 0,
    setRenderTarget: (next: unknown) => void (target = next),
    render(scene: THREE.Scene) {
      const screens: THREE.Material[] = [];
      scene.traverseVisible((o) => {
        if (o.name.startsWith('virtual-screen-')) screens.push((o as THREE.Mesh).material as THREE.Material);
      });
      calls.push({ xr: renderer.xr.enabled, target, screens, hidden: !mark.visible });
    },
    readRenderTargetPixelsAsync: async (_t: unknown, _x: number, _y: number, _w: number, _h: number, out: Uint8Array) => out,
  };
  return { renderer: renderer as unknown as CaptureRenderer, calls, mark, current: () => target };
}

const track = {} as MediaStreamTrack;
const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;

/** The room with a screen that is being shared, drawn the way `path` says. */
function room(path: 'texture' | 'layer') {
  const scene = new THREE.Scene();
  const screens = ['mine', 'friend'].map((label) => new VirtualScreen({ label, widthM: 2, heightM: 1, maxAnisotropy: 1 }));
  for (const screen of screens) {
    scene.add(screen.group);
    screen.setStream(stream, 'Secret window title');
    screen.setControlHint('View only');
    if (path === 'layer') {
      const binding = { createQuadLayer: () => ({}) } as unknown as XRWebGLBinding;
      expect(screen.tryCreateXRLayer(binding, {} as XRReferenceSpace)).not.toBeNull();
      expect(screen.isUsingXRLayer).toBe(true);
    }
  }
  const request: CaptureRequest = {
    view: 'player',
    width: 256,
    head: { position: new THREE.Vector3(0, 1.5, 2), quaternion: new THREE.Quaternion() },
    hide: [],
    showScreens: () => {
      const undo = screens.map((s) => s.drawInScene());
      return () => undo.forEach((fn) => fn());
    },
  };
  const materials = () => screens.map((s) => (s.group.children[1] as THREE.Mesh).material);
  const hints = () => screens.map((s) => s.group.children[2].visible);
  return { scene, screens, request, materials, hints };
}

beforeEach(() => {
  vi.stubGlobal('document', {
    createElement: (tag: string) =>
      tag === 'canvas' ? { width: 0, height: 0, getContext: () => null } : { play: async () => {}, readyState: 4 },
  });
  vi.stubGlobal('MediaStream', class {});
  vi.stubGlobal('XRRigidTransform', class {});
  vi.stubGlobal('ImageData', class {});
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext = () => ({ putImageData: () => {} });
      convertToBlob = async () => new Blob(['jpeg']);
    },
  );
});
afterEach(() => void vi.unstubAllGlobals());

describe('SceneCapture', () => {
  it.each(['texture', 'layer'] as const)('draws the shared screens, shown as a %s', async (path) => {
    for (const view of CAPTURE_VIEWS) {
      const { scene, request, materials, hints } = room(path);
      const before = materials();
      const { renderer, calls, current } = fakeRenderer();
      const shot = await new SceneCapture().capture(renderer, scene, { ...request, view });
      expect(shot).toMatchObject({ width: 256, height: 192 });
      expect(calls).toHaveLength(1);
      // The video itself, not the hole that shows the layer behind it.
      expect(calls[0].screens).toHaveLength(2);
      for (const m of calls[0].screens) expect((m as THREE.ShaderMaterial).uniforms.uMap.value).toBeInstanceOf(THREE.VideoTexture);
      // Everything is back before anything else is drawn.
      expect(materials()).toEqual(before);
      expect(hints()).toEqual([true, true]);
      expect(calls[0].xr).toBe(false);
      expect(renderer.xr.enabled).toBe(true);
      expect(calls[0].target).not.toBe('headset');
      expect(current()).toBe('headset');
    }
  });

  it('shows the room without what is lit up for the player alone, and puts that back', async () => {
    const { scene, request } = room('texture');
    const { renderer, calls } = fakeRenderer();
    let plain = false;
    const seen: boolean[] = [];
    const render = renderer.render;
    renderer.render = (...args: Parameters<typeof render>) => {
      seen.push(plain);
      return render(...args);
    };
    await new SceneCapture().capture(renderer, scene, {
      ...request,
      plain: () => {
        plain = true;
        return () => (plain = false);
      },
    });
    expect(calls).toHaveLength(1);
    expect(seen).toEqual([true]);
    expect(plain).toBe(false);
  });

  it('leaves out what it is told to, and puts the room back when drawing fails', async () => {
    const { scene, request, materials } = room('texture');
    const before = materials();
    const { renderer, calls, mark, current } = fakeRenderer();
    scene.add(mark);
    await new SceneCapture().capture(renderer, scene, { ...request, hide: [mark] });
    expect(calls[0].hidden).toBe(true);
    expect(mark.visible).toBe(true);
    renderer.render = () => {
      throw new Error('lost');
    };
    await expect(new SceneCapture().capture(renderer, scene, { ...request, hide: [mark] })).rejects.toThrow('lost');
    expect(mark.visible).toBe(true);
    expect(materials()).toEqual(before);
    expect(current()).toBe('headset');
  });

  it('turns the picture the right way up', () => {
    const px = (n: number): number[] => [n, n, n, 255];
    expect([...flipRows(Uint8Array.from([...px(1), ...px(2), ...px(3), ...px(4)]), 2, 2)]).toEqual([...px(3), ...px(4), ...px(1), ...px(2)]);
  });
});
