import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VirtualScreen } from '../screen/virtualScreen.ts';
import { CAPTURE_VIEWS } from './captureTypes.ts';
import { SceneCapture, flipRows, showsVideo, type CaptureRenderer, type CaptureRequest } from './sceneCapture.ts';

/** No WebGL here: this renderer notes what it is asked to draw, and with which settings. */
function fakeRenderer() {
  const calls: Array<{ video: boolean; xr: boolean; target: unknown; screens: THREE.Material[]; hidden: boolean }> = [];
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
      calls.push({ video: showsVideo(scene), xr: renderer.xr.enabled, target, screens, hidden: !mark.visible });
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
    blankScreens: () => {
      const undo = screens.map((s) => s.blankForCapture());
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
  it.each(['texture', 'layer'] as const)('never draws a shared screen, shown as a %s', async (path) => {
    for (const view of CAPTURE_VIEWS) {
      const { scene, request, materials, hints } = room(path);
      const before = materials();
      if (path === 'texture') expect(showsVideo(scene)).toBe(true); // or the test would prove nothing
      const { renderer, calls, current } = fakeRenderer();
      const shot = await new SceneCapture().capture(renderer, scene, { ...request, view });
      expect(shot).toMatchObject({ width: 256, height: 192 });
      expect(calls).toHaveLength(1);
      expect(calls[0].video).toBe(false);
      // Neither the video nor the hole that shows the layer behind it.
      expect(calls[0].screens).toHaveLength(2);
      for (const m of calls[0].screens) {
        expect(before).not.toContain(m);
        expect(m.opacity).toBe(1);
      }
      // Everything is back before anything else is drawn.
      expect(materials()).toEqual(before);
      expect(hints()).toEqual([true, true]);
      expect(calls[0].xr).toBe(false);
      expect(renderer.xr.enabled).toBe(true);
      expect(calls[0].target).not.toBe('headset');
      expect(current()).toBe('headset');
    }
  });

  it.each(['a map', 'a uniform'])('takes no picture when a video is left somewhere as %s', async (how) => {
    const { scene, request, materials } = room('texture');
    const before = materials();
    const video = new THREE.VideoTexture({} as HTMLVideoElement);
    const material =
      how === 'a map' ? new THREE.MeshBasicMaterial({ map: video }) : new THREE.ShaderMaterial({ uniforms: { u: { value: video } } });
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material));
    const { renderer, calls, current } = fakeRenderer();
    await expect(new SceneCapture().capture(renderer, scene, request)).rejects.toThrow(/could not be blanked/);
    expect(calls).toHaveLength(0);
    expect(materials()).toEqual(before);
    expect(renderer.xr.enabled).toBe(true);
    expect(current()).toBe('headset');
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

  // A screen shown in a window is the same desktop again (ui/videoPlayer.ts).
  it('never draws what marks itself as private, and shows it again afterwards', async () => {
    const { renderer, calls } = fakeRenderer();
    const { scene, request } = room('texture');
    const videos = new THREE.Group();
    videos.userData.captureHidden = true;
    const video = { play: async () => {} } as unknown as HTMLVideoElement;
    videos.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: new THREE.VideoTexture(video) })));
    const window = new THREE.Group();
    window.add(videos);
    scene.add(window);
    await new SceneCapture().capture(renderer, scene, request);
    expect(calls[0]!.video).toBe(false);
    expect(videos.visible).toBe(true);
  });

  it('turns the picture the right way up', () => {
    const px = (n: number): number[] => [n, n, n, 255];
    expect([...flipRows(Uint8Array.from([...px(1), ...px(2), ...px(3), ...px(4)]), 2, 2)]).toEqual([...px(3), ...px(4), ...px(1), ...px(2)]);
  });
});
