import * as THREE from 'three';
import { CaptureRefused, type CaptureView } from './captureTypes.ts';

const ASPECT = 4 / 3;
const JPEG_QUALITY = 0.85;
/** A lost WebGL context never answers. */
const READ_TIMEOUT_MS = 4000;

export interface Capture {
  jpeg: Blob;
  width: number;
  height: number;
  /** Time it took on the thread that draws, for the diagnostics. */
  drawMs: number;
  encodeMs: number;
}

export interface CaptureRequest {
  view: CaptureView;
  width: number;
  /** The player's eyes in the room frame. */
  head: { position: THREE.Vector3; quaternion: THREE.Quaternion };
  /** For the view `puppet`: its eyes, in the room frame. */
  eye?: { position: THREE.Vector3; quaternion: THREE.Quaternion };
  /** Blanks the shared screens, and gives back what undoes it. */
  blankScreens: () => () => void;
  /** Left out of the picture. */
  hide: readonly THREE.Object3D[];
  /** Turns labels towards an eye point. */
  faceLabels?: (eye: THREE.Vector3) => void;
  /** Takes away what is drawn for the player alone, such as the glow of what they point at, and gives back what undoes it. */
  plain?: () => () => void;
}

/** The parts of the renderer that are used, so that tests can do without WebGL. */
export type CaptureRenderer = Pick<
  THREE.WebGLRenderer,
  'getRenderTarget' | 'getActiveCubeFace' | 'getActiveMipmapLevel' | 'setRenderTarget' | 'render' | 'readRenderTargetPixelsAsync'
> & { xr: { enabled: boolean } };

const isLive = (value: unknown): boolean => {
  const texture = value as { isTexture?: boolean; isVideoTexture?: boolean; image?: unknown } | null;
  if (!texture?.isTexture) return false;
  return texture.isVideoTexture === true || (typeof HTMLVideoElement !== 'undefined' && texture.image instanceof HTMLVideoElement);
};

/** Something that would be drawn shows a video. The only videos in the room are the shared screens. */
export function showsVideo(root: THREE.Object3D): boolean {
  let found = false;
  root.traverseVisible((object) => {
    const { material } = object as THREE.Mesh;
    if (found || !material) return;
    for (const m of Array.isArray(material) ? material : [material]) {
      const { uniforms } = m as THREE.ShaderMaterial;
      if (Object.values(m).some(isLive) || (uniforms && Object.values(uniforms).some((u) => isLive(u?.value)))) found = true;
    }
  });
  return found;
}

/**
 * Pictures of the room for the player's AI agent. A shared screen is somebody's desktop and must never
 * be in one: the screens are blanked for the moment of drawing, and should a video be left all the same,
 * there is no picture.
 */
export class SceneCapture {
  private target: THREE.WebGLRenderTarget | null = null;
  private readonly camera = new THREE.PerspectiveCamera(70, ASPECT, 0.05, 80);
  private readonly labelEye = new THREE.Vector3();

  /**
   * Draws now and reads the pixels back without waiting for the GPU. One at a time: the render target
   * is shared.
   */
  async capture(renderer: CaptureRenderer, scene: THREE.Scene, request: CaptureRequest): Promise<Capture> {
    const { width } = request;
    const height = Math.round(width / ASPECT);
    const startMs = performance.now();
    this.aim(request);
    const target = this.targetFor(width, height);
    this.draw(renderer, scene, target, request);
    const reading = renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height, new Uint8Array(width * height * 4));
    const drawMs = performance.now() - startMs;
    const pixels = (await withTimeout(reading, READ_TIMEOUT_MS)) as Uint8Array;
    const encodeStartMs = performance.now();
    const encoding = encodeJpeg(pixels, width, height);
    const encodeMs = performance.now() - encodeStartMs;
    return { jpeg: await encoding, width, height, drawMs, encodeMs };
  }

  dispose(): void {
    this.target?.dispose();
    this.target = null;
  }

  private draw(renderer: CaptureRenderer, scene: THREE.Scene, target: THREE.WebGLRenderTarget, request: CaptureRequest): void {
    const hidden = request.hide.filter((object) => object.visible);
    // What marks itself as private, wherever it is: the videos in windows.
    scene.traverseVisible((object) => {
      if (object.userData.captureHidden) hidden.push(object);
    });
    // Inside a WebXR frame the renderer is already pointed at the headset; put it back after.
    const before = renderer.getRenderTarget();
    const face = renderer.getActiveCubeFace();
    const level = renderer.getActiveMipmapLevel();
    const xrEnabled = renderer.xr.enabled;
    const unblank = request.blankScreens();
    const restyle = request.plain?.();
    try {
      for (const object of hidden) object.visible = false;
      if (showsVideo(scene)) throw new CaptureRefused('a shared screen could not be blanked, so no picture was taken; try again when nothing is shared');
      // From above, labels are tilted a little towards the player: that way their text is upright.
      request.faceLabels?.(request.view === 'top' ? this.labelEye.copy(this.camera.position).setZ(5) : this.camera.position);
      renderer.xr.enabled = false;
      renderer.setRenderTarget(target);
      renderer.render(scene, this.camera);
    } finally {
      renderer.setRenderTarget(before, face, level);
      renderer.xr.enabled = xrEnabled;
      for (const object of hidden) object.visible = true;
      unblank();
      restyle?.();
      request.faceLabels?.(request.head.position);
    }
  }

  private aim({ view, head, eye }: CaptureRequest): void {
    const { camera } = this;
    camera.up.set(0, 1, 0);
    if (view === 'player' || view === 'puppet') {
      const from = view === 'puppet' && eye ? eye : head;
      camera.fov = 70;
      camera.position.copy(from.position);
      camera.quaternion.copy(from.quaternion);
    } else if (view === 'overview') {
      camera.fov = 58;
      camera.position.set(0, 2.9, 4.3);
      camera.lookAt(0, 0.9, 0.3);
    } else {
      camera.fov = 55;
      camera.position.set(0, 6.5, 0.4);
      camera.up.set(0, 0, -1);
      camera.lookAt(0, 0, 0.4);
    }
    camera.updateProjectionMatrix();
  }

  private targetFor(width: number, height: number): THREE.WebGLRenderTarget {
    if (!this.target) {
      this.target = new THREE.WebGLRenderTarget(width, height, { samples: 4, generateMipmaps: false });
      // Drawn like the canvas and the headset are, already in display colours. Three.js then uses the
      // shaders it has, where any other target would make it compile a second set and stall the frame.
      (this.target as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
      this.target.texture.colorSpace = THREE.SRGBColorSpace;
      // Plain storage, or the GPU would encode the colours a second time.
      this.target.texture.internalFormat = 'RGBA8';
    } else {
      this.target.setSize(width, height);
    }
    return this.target;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the graphics card did not answer')), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** WebGL gives the bottom row first. */
export function flipRows(pixels: Uint8Array, width: number, height: number): Uint8ClampedArray<ArrayBuffer> {
  const row = width * 4;
  const out = new Uint8ClampedArray(row * height);
  for (let y = 0; y < height; y++) out.set(pixels.subarray(y * row, (y + 1) * row), (height - 1 - y) * row);
  return out;
}

function encodeJpeg(pixels: Uint8Array, width: number, height: number): Promise<Blob> {
  const image = new ImageData(flipRows(pixels, width, height), width, height);
  // Without alpha: what is see-through in the room must not come out black.
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d', { alpha: false })!.putImageData(image, 0, 0);
    return canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d', { alpha: false })!.putImageData(image, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('could not encode the picture'))), 'image/jpeg', JPEG_QUALITY);
  });
}
