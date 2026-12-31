import * as THREE from 'three';
import { createCanvasMaterial, createCanvasTexture, setCanvasMaterialHover, setCanvasMaterialMap, type CanvasHoverRect } from '../ui/canvasMaterial.ts';
import type { Picture } from '../ui/mirror.ts';
import { StatusScreen } from '../ui/picture.ts';
import { Tag } from '../ui/tag.ts';
import { PALETTE } from '../ui/theme.ts';

interface WebXRQuadLayerLike extends XRLayer {
  width: number;
  height: number;
  transform: XRRigidTransform;
  space: XRSpace;
  readonly textureWidth: number;
  readonly textureHeight: number;
  readonly needsRedraw?: boolean;
}

interface WebXRWebGLBindingExt {
  createQuadLayer?: (init: {
    space: XRSpace;
    viewPixelWidth: number;
    viewPixelHeight: number;
    width: number;
    height: number;
    transform: XRRigidTransform;
    layout: 'mono';
    isStatic?: boolean;
    clearOnAccess?: boolean;
  }) => WebXRQuadLayerLike;
  getSubImage?: (layer: WebXRQuadLayerLike, frame: XRFrame) => { colorTexture: WebGLTexture };
}

/** What of a screen a ray is on: the picture, or its owner's corner. */
export type ScreenPart = 'body' | 'resize';

/** What a screen of one's own has besides its picture. */
export interface ScreenChrome {
  /** The friend sees it, which it says. */
  shared: boolean;
}

/** The height of a letter of that, on a screen of the usual width. */
const MARK_LETTER_M = 0.045;
const HINT_LETTER_M = 0.036;
const GRIP = 0.12;

/** A screen's picture straight from a canvas of this page, with no video in between. */
export interface ScreenCanvas extends Pick<Picture, 'canvas' | 'area'> {
  /** Changes with every painting. */
  paints(): number;
  /** What the pointer is on, in the canvas's pixels, lit by the GPU. */
  lit?(): { rect: CanvasHoverRect; radius: number } | null;
}

/** The part `area` of a canvas as texture coordinates: the canvas counts from its top, a flipped texture from its bottom. */
export function canvasUv(area: Picture['area'], width: number, height: number): { u0: number; v0: number; u1: number; v1: number } {
  const { x, y, w, h } = area ?? { x: 0, y: 0, w: width, h: height };
  return { u0: x / width, v0: 1 - (y + h) / height, u1: (x + w) / width, v1: 1 - y / height };
}

export type ScreenFilterMode = 'fast' | 'rgss';

export interface VirtualScreenOptions {
  label: string;
  widthM: number;
  heightM: number;
  maxAnisotropy: number;
  /** Mild CAS sharpening strength (0..1) for the eye-buffer fallback shader. */
  sharpness?: number;
  /** Video filter mode: fast 5-tap CAS (default) or 4-tap linear-light RGSS + CAS. */
  filter?: ScreenFilterMode;
}

const MAX_QUAD_W = 3840;
const MAX_QUAD_H = 2160;

function quadPixelSize(width: number, height: number): [number, number] {
  return [
    Math.min(MAX_QUAD_W, Math.max(1280, width)),
    Math.min(MAX_QUAD_H, Math.max(720, height)),
  ];
}

const CRISP_SCREEN_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const CRISP_SCREEN_FRAG = /* glsl */ `
  precision highp float;
  uniform sampler2D uMap;
  uniform vec2 uTexSize;
  uniform float uSharpness;
  varying vec2 vUv;

  void main() {
    vec3 c = texture2D(uMap, vUv, -0.5).rgb;
    if (uSharpness > 0.001) {
      vec2 dx = dFdx(vUv);
      vec2 dy = dFdy(vUv);
      vec2 texel = 1.0 / max(uTexSize, vec2(1.0));
      float lx = length(dx);
      float ly = length(dy);
      vec2 stepX = lx > 1e-6 ? dx * max(1.0, texel.x / lx) : vec2(texel.x, 0.0);
      vec2 stepY = ly > 1e-6 ? dy * max(1.0, texel.y / ly) : vec2(0.0, texel.y);
      vec3 n = texture2D(uMap, vUv + stepY, -0.5).rgb;
      vec3 s = texture2D(uMap, vUv - stepY, -0.5).rgb;
      vec3 e = texture2D(uMap, vUv + stepX, -0.5).rgb;
      vec3 w = texture2D(uMap, vUv - stepX, -0.5).rgb;
      vec3 mn = min(min(min(n, s), min(e, w)), c);
      vec3 mx = max(max(max(n, s), max(e, w)), c);
      vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
      float peak = -1.0 / mix(8.0, 5.0, uSharpness);
      vec3 wgt = amp * peak;
      c = clamp((c + (n + s + e + w) * wgt) / (1.0 + 4.0 * wgt), 0.0, 1.0);
    }
    // The video is uploaded as RGBA8 display sRGB, matching the WebGL/XR display output.
    gl_FragColor = vec4(c, 1.0);
  }
`;

const CRISP_RGSS_FRAG = /* glsl */ `
  precision highp float;
  uniform sampler2D uMap;
  uniform vec2 uTexSize;
  uniform float uSharpness;
  varying vec2 vUv;

  vec3 toLinear(vec3 s) {
    return mix(pow(max(s * 0.9478672986 + vec3(0.0521327014), vec3(0.0)), vec3(2.4)), s * 0.0773993808, step(s, vec3(0.04045)));
  }
  vec3 toSrgb(vec3 l) {
    return mix(pow(max(l, vec3(0.0)), vec3(0.4166666667)) * 1.055 - vec3(0.055), l * 12.92, step(l, vec3(0.0031308)));
  }

  void main() {
    vec2 dx = dFdx(vUv);
    vec2 dy = dFdy(vUv);
    // 4-tap rotated-grid supersampling at -1.0 mip bias in linear light so thin text strokes keep contrast.
    vec3 lin = (
      toLinear(texture2D(uMap, vUv + 0.375 * dx + 0.125 * dy, -1.0).rgb) +
      toLinear(texture2D(uMap, vUv - 0.375 * dx - 0.125 * dy, -1.0).rgb) +
      toLinear(texture2D(uMap, vUv - 0.125 * dx + 0.375 * dy, -1.0).rgb) +
      toLinear(texture2D(uMap, vUv + 0.125 * dx - 0.375 * dy, -1.0).rgb)
    ) * 0.25;
    vec3 c = toSrgb(lin);

    if (uSharpness > 0.001) {
      vec2 texel = 1.0 / max(uTexSize, vec2(1.0));
      float lx = length(dx);
      float ly = length(dy);
      vec2 stepX = lx > 1e-6 ? dx * max(1.0, texel.x / lx) : vec2(texel.x, 0.0);
      vec2 stepY = ly > 1e-6 ? dy * max(1.0, texel.y / ly) : vec2(0.0, texel.y);
      vec3 n = texture2D(uMap, vUv + stepY, -0.5).rgb;
      vec3 s = texture2D(uMap, vUv - stepY, -0.5).rgb;
      vec3 e = texture2D(uMap, vUv + stepX, -0.5).rgb;
      vec3 w = texture2D(uMap, vUv - stepX, -0.5).rgb;
      vec3 mn = min(min(min(n, s), min(e, w)), c);
      vec3 mx = max(max(max(n, s), max(e, w)), c);
      vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
      float peak = -1.0 / mix(8.0, 5.0, uSharpness);
      vec3 wgt = amp * peak;
      c = clamp((c + (n + s + e + w) * wgt) / (1.0 + 4.0 * wgt), 0.0, 1.0);
    }
    // The video is uploaded as RGBA8 display sRGB, matching the WebGL/XR display output.
    gl_FragColor = vec4(c, 1.0);
  }
`;

/** Creates the eye-buffer video material: 5-tap zero-pow perceptual CAS sharpening. */
export function createCrispScreenMaterial(sharpness = 0.45): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'virtual-screen-crisp',
    toneMapped: false,
    uniforms: {
      uMap: { value: null as THREE.Texture | null },
      uTexSize: { value: new THREE.Vector2(1920, 1080) },
      uSharpness: { value: Math.min(1, Math.max(0, sharpness)) },
    },
    vertexShader: CRISP_SCREEN_VERT,
    fragmentShader: CRISP_SCREEN_FRAG,
  });
}

/** Creates the high-quality eye-buffer video material: 4-tap linear-light RGSS + perceptual CAS. */
export function createRgssScreenMaterial(sharpness = 0.5): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'virtual-screen-rgss',
    toneMapped: false,
    uniforms: {
      uMap: { value: null as THREE.Texture | null },
      uTexSize: { value: new THREE.Vector2(1920, 1080) },
      uSharpness: { value: Math.min(1, Math.max(0, sharpness)) },
    },
    vertexShader: CRISP_SCREEN_VERT,
    fragmentShader: CRISP_RGSS_FRAG,
  });
}

const DEFAULT_WIDTH_M = 1.92;

/** W3C WebXR Layers spec defines XRQuadLayer width/height as half-extents in meters. */
export function quadLayerHalfExtents(
  widthM: number,
  heightM: number,
): { width: number; height: number } {
  return { width: widthM * 0.5, height: heightM * 0.5 };
}

/**
 * Virtual floating Steam screen supporting:
 * 1. Chrome 147+ WebXR XRQuadLayer underlay + alpha punch-through (single-resample crisp text),
 *    uploading video frames strictly on requestVideoFrameCallback().
 * 2. Video texture eye-buffer fallback (display sRGB, mipmaps on rvfc, up to 16x anisotropy, 5-tap CAS shader).
 */
export class VirtualScreen {
  readonly group = new THREE.Group();
  readonly video: HTMLVideoElement;
  widthM: number;
  heightM: number;

  private readonly bezelMesh: THREE.Mesh;
  private readonly screenMesh: THREE.Mesh;
  private canvas: ScreenCanvas | null = null;
  private canvasTex: ReturnType<typeof createCanvasTexture> | null = null;
  private canvasMat: THREE.ShaderMaterial | null = null;
  private canvasPainted = -1;
  private canvasW = 0;
  private canvasH = 0;
  private fallbackMat: THREE.ShaderMaterial;
  private readonly punchThroughMat: THREE.MeshBasicMaterial;
  private readonly waiting: StatusScreen;
  private readonly hint: Tag;
  private readonly hintHolder = new THREE.Group();
  private statusText = 'Waiting for video…';
  /** Stands in for the screen in pictures for an AI agent; made for the first one. */
  private videoTex: THREE.Texture | null = null;
  /** The size the video texture's storage was made for; 0 before the first upload. */
  private videoTexW = 0;
  private videoTexH = 0;
  private maxAnisotropy: number;
  private sharpness: number;
  private filter: ScreenFilterMode;
  private label: string;
  private hasStream = false;
  private frameDirty = false;
  private rvfcHandle: number | null = null;
  private xrLayer: WebXRQuadLayerLike | null = null;
  /** Holds a video frame whose size differs from the layer's, for scaling it on the GPU. */
  private blit: { gl: WebGL2RenderingContext; tex: WebGLTexture; read: WebGLFramebuffer; draw: WebGLFramebuffer } | null =
    null;
  private usingUnderlay = false;
  private sourceWidth = 1920;
  private sourceHeight = 1080;
  private hintKey = '';
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();
  /** Width / height of the picture. */
  private aspect = 16 / 9;
  /**
   * The owner's: a corner to resize it, and the mark that it is shared. Null on the friend's screens. It is
   * moved and set up by its gizmo (place/).
   */
  private chrome: (ScreenChrome & { grip: Tag; mark: Tag; holder: THREE.Group }) | null = null;
  /** The size or shape changed since the layer was last placed. */
  layoutDirty = false;
  /** The video resolution changed relative to the active XRQuadLayer texture size. */
  layerSizeDirty = false;

  constructor(options: VirtualScreenOptions) {
    this.label = options.label;
    this.widthM = options.widthM;
    this.heightM = options.heightM;
    this.maxAnisotropy = Math.min(16, Math.max(1, options.maxAnisotropy));
    this.sharpness = Math.min(1, Math.max(0, options.sharpness ?? 0.45));
    this.filter = options.filter ?? 'fast';

    this.video = document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.autoplay = true;
    this.video.crossOrigin = 'anonymous';

    // Subtle dark glass bezel framing the virtual screen.
    const bezelGeo = new THREE.BoxGeometry(1, 1, 0.018);
    const bezelMat = new THREE.MeshStandardMaterial({
      color: 0x0f1726,
      roughness: 0.35,
      metalness: 0.4,
      transparent: true,
      opacity: 0.86,
    });
    this.bezelMesh = new THREE.Mesh(bezelGeo, bezelMat);
    this.bezelMesh.position.z = -0.012;
    // The bezel and the screen change only in layoutMeshes, which updates their matrices.
    this.bezelMesh.matrixAutoUpdate = false;
    this.group.add(this.bezelMesh);

    const screenGeo = new THREE.PlaneGeometry(1, 1);
    this.fallbackMat =
      this.filter === 'rgss'
        ? createRgssScreenMaterial(this.sharpness)
        : createCrispScreenMaterial(this.sharpness);
    // Alpha-0 depth-writing hole material for XRQuadLayer underlay punch-through.
    this.punchThroughMat = new THREE.MeshBasicMaterial({
      color: 0x000000,
      opacity: 0,
      transparent: true,
      blending: THREE.NoBlending,
      depthWrite: true,
      colorWrite: true,
      toneMapped: false,
    });

    this.screenMesh = new THREE.Mesh(screenGeo, this.fallbackMat);
    this.screenMesh.name = `virtual-screen-${options.label}`;
    this.screenMesh.visible = false;
    this.screenMesh.matrixAutoUpdate = false;
    this.group.add(this.screenMesh);

    this.hint = new Tag({ size: HINT_LETTER_M, px: 36, face: 'pill', wrapEm: 48, maxLines: 2 });
    this.hintHolder.add(this.hint.mesh);
    this.hintHolder.visible = false;
    this.group.add(this.hintHolder);

    // Waiting screen is painted lazily so live screens never allocate a texture.
    this.waiting = new StatusScreen(this.widthM);
    this.group.add(this.waiting.mesh);
    this.layoutMeshes();
  }

  private layoutMeshes(): void {
    const w = this.widthM;
    const h = this.heightM;
    this.screenMesh.scale.set(w, h, 1);
    this.waiting.resize(w, h);
    this.bezelMesh.scale.set(w + 0.07, h + 0.07, 1);
    this.screenMesh.updateMatrix();
    this.bezelMesh.updateMatrix();
    if (this.chrome) {
      this.chrome.grip.mesh.position.set(w / 2 + GRIP * 0.65, -h / 2 - GRIP * 0.4, 0.01);
      this.layoutMark();
    }
    this.layoutHint();
    this.layoutDirty = true;
  }

  private layoutHint(): void {
    const w = this.hint.mesh.scale.x;
    const h = this.hint.mesh.scale.y;
    const maxW = Math.min(this.widthM, DEFAULT_WIDTH_M);
    const scale = w > maxW && w > 0 ? maxW / w : 1;
    this.hintHolder.scale.setScalar(scale);
    this.hintHolder.position.set(0, -this.heightM / 2 - 0.05 - (h * scale) / 2, 0);
  }

  /** Sets the picture's width in metres; the height follows its shape. */
  setWidth(widthM: number): void {
    const height = widthM / this.aspect;
    if (widthM === this.widthM && height === this.heightM) return;
    this.widthM = widthM;
    this.heightM = height;
    this.layoutMeshes();
  }

  /** Width / height, until the picture says. */
  setAspect(aspect: number): void {
    if (!Number.isFinite(aspect) || aspect < 0.2 || aspect > 8 || Math.abs(aspect - this.aspect) < 0.005) return;
    this.aspect = aspect;
    this.setWidth(this.widthM);
  }

  /** Shows the owner's corner and mark, or takes them away. */
  setChrome(chrome: ScreenChrome | null): void {
    if (!chrome) {
      if (!this.chrome) return;
      const { grip, mark, holder } = this.chrome;
      this.group.remove(grip.mesh, holder);
      grip.dispose();
      mark.dispose();
      this.chrome = null;
      return;
    }
    if (!this.chrome) {
      const grip = new Tag({ size: GRIP, px: 76, face: 'plate' });
      grip.show({ glyph: 'resize', color: PALETTE.accent, edge: PALETTE.edge });
      const mark = new Tag({ size: MARK_LETTER_M, face: 'pill' });
      const holder = new THREE.Group();
      holder.add(mark.mesh);
      this.group.add(grip.mesh, holder);
      this.chrome = { ...chrome, grip, mark, holder };
      this.layoutMeshes();
    }
    this.chrome.shared = chrome.shared;
    this.chrome.mark.show({ text: chrome.shared ? '● Shared' : '', color: PALETTE.good, edge: PALETTE.good });
    this.layoutMark();
  }

  /** Over the picture's top left corner, clear of the gizmo over its middle. */
  private layoutMark(): void {
    if (!this.chrome) return;
    const { mark, holder } = this.chrome;
    const scale = Math.min(2, Math.max(0.6, this.widthM / DEFAULT_WIDTH_M));
    holder.scale.setScalar(scale);
    holder.position.set(-this.widthM / 2 + (mark.mesh.scale.x * scale) / 2, this.heightM / 2 + 0.04 + (mark.mesh.scale.y * scale) / 2, 0);
  }

  /**
   * Shows a one-line strip under the screen saying whether clicks reach this desktop, and if
   * not, why — it is readable in VR, where the page's own controls are not visible.
   */
  setControlHint(text: string | null, enabled = false): void {
    const key = `${enabled ? 1 : 0}|${text ?? ''}`;
    if (key === this.hintKey) return;
    this.hintKey = key;
    const tone = enabled ? PALETTE.good : PALETTE.warn;
    const shown = this.hint.show({ text: text ?? '', color: tone, edge: tone });
    this.hintHolder.visible = shown;
    if (shown) this.layoutHint();
  }

  get isSharing(): boolean {
    return this.hasStream || this.canvas !== null;
  }

  /** It shows a canvas of this page: there is no video and no layer. */
  get isCanvas(): boolean {
    return this.canvas !== null;
  }

  /** Shows a canvas of this page as it is painted. */
  setCanvas(source: ScreenCanvas, label?: string): void {
    if (label) this.label = label;
    this.releaseCanvas();
    this.releaseVideo();
    this.canvas = source;
    this.waiting.mesh.visible = false;
    this.screenMesh.visible = true;
    this.uploadCanvas();
  }

  private uploadCanvas(): void {
    const source = this.canvas!;
    const { canvas, area } = source;
    if (!this.canvasTex || canvas.width !== this.canvasW || canvas.height !== this.canvasH) {
      this.canvasW = canvas.width;
      this.canvasH = canvas.height;
      this.canvasTex?.dispose();
      this.canvasTex = createCanvasTexture(canvas, this.maxAnisotropy);
      this.canvasMat ??= createCanvasMaterial({ alphaTest: 0.5, hoverCanvasSize: [canvas.width, canvas.height] });
      setCanvasMaterialMap(this.canvasMat, this.canvasTex);
      (this.canvasMat.uniforms.uCanvasSize!.value as THREE.Vector2).set(canvas.width, canvas.height);
      this.screenMesh.material = this.canvasMat;
      this.setUv(canvasUv(area, canvas.width, canvas.height));
      this.setAspect(area ? area.w / area.h : canvas.width / canvas.height);
      this.canvasPainted = source.paints();
    } else if (source.paints() !== this.canvasPainted) {
      this.canvasPainted = source.paints();
      this.canvasTex.needsUpdate = true;
    }
    const lit = source.lit?.() ?? null;
    setCanvasMaterialHover(this.canvasMat!, lit?.rect ?? null, lit?.radius, 6);
  }

  /** The plane's corners, in its own order: top left, top right, bottom left, bottom right. */
  private setUv({ u0, v0, u1, v1 }: ReturnType<typeof canvasUv>): void {
    const uv = this.screenMesh.geometry.getAttribute('uv') as THREE.BufferAttribute;
    uv.setXY(0, u0, v1);
    uv.setXY(1, u1, v1);
    uv.setXY(2, u0, v0);
    uv.setXY(3, u1, v0);
    uv.needsUpdate = true;
  }

  private releaseCanvas(): void {
    if (!this.canvas) return;
    this.canvas = null;
    this.canvasTex?.dispose();
    this.canvasTex = null;
    this.canvasMat?.dispose();
    this.canvasMat = null;
    this.screenMesh.material = this.fallbackMat;
    this.setUv({ u0: 0, v0: 0, u1: 1, v1: 1 });
  }

  get isUsingXRLayer(): boolean {
    return this.usingUnderlay && this.xrLayer !== null;
  }

  setStream(stream: MediaStream | null, label?: string): void {
    if (label) this.label = label;
    this.cancelRvfc();
    this.releaseCanvas();

    if (!stream || stream.getVideoTracks().length === 0) {
      this.releaseVideo();
      this.screenMesh.visible = false;
      this.waiting.mesh.visible = true;
      this.setAspect(16 / 9);
      this.waiting.show({ tone: 'accent', title: this.label, text: this.statusText });
      return;
    }

    this.hasStream = true;
    this.video.srcObject = new MediaStream([stream.getVideoTracks()[0]]);
    void this.video.play().catch(() => {});

    this.videoTex?.dispose();
    this.videoTex = this.createVideoTexture();
    this.videoTexW = 0;
    this.videoTexH = 0;
    this.fallbackMat.uniforms.uMap.value = this.videoTex;
    this.fallbackMat.uniforms.uTexSize.value.set(this.sourceWidth, this.sourceHeight);
    this.screenMesh.material = this.usingUnderlay ? this.punchThroughMat : this.fallbackMat;
    this.screenMesh.visible = true;
    this.waiting.mesh.visible = false;
    this.frameDirty = true;
    this.scheduleRvfc();
  }

  private releaseVideo(): void {
    this.cancelRvfc();
    this.hasStream = false;
    this.video.srcObject = null;
    this.videoTex?.dispose();
    this.videoTex = null;
    this.videoTexW = 0;
    this.videoTexH = 0;
    this.fallbackMat.uniforms.uMap.value = null;
    this.usingUnderlay = false;
    this.screenMesh.material = this.fallbackMat;
  }

  /**
   * A plain texture rather than a THREE.VideoTexture: Three.js gives it immutable storage once and then
   * only updates it in place, instead of allocating it again for every frame.
   */
  private createVideoTexture(): THREE.Texture {
    const tex = new THREE.Texture(this.video);
    // RGBA8 holding display sRGB, which the crisp shader writes out as it is.
    tex.colorSpace = THREE.NoColorSpace;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.anisotropy = this.maxAnisotropy;
    tex.generateMipmaps = true;
    return tex;
  }

  /** Updates anisotropy, sharpening, and filter mode live without rebuilding the screen mesh. */
  setQuality(opts: { maxAnisotropy?: number; sharpness?: number; filter?: ScreenFilterMode }): void {
    if (opts.maxAnisotropy !== undefined) {
      const nextAniso = Math.min(16, Math.max(1, opts.maxAnisotropy));
      if (nextAniso !== this.maxAnisotropy) {
        this.maxAnisotropy = nextAniso;
        if (this.videoTex && this.videoTex.anisotropy !== nextAniso) {
          this.videoTex.anisotropy = nextAniso;
          this.videoTex.needsUpdate = true;
        }
        if (this.canvasTex && this.canvasTex.anisotropy !== nextAniso) {
          this.canvasTex.anisotropy = nextAniso;
          this.canvasTex.needsUpdate = true;
        }
      }
    }
    if (opts.sharpness !== undefined) {
      this.sharpness = Math.min(1, Math.max(0, opts.sharpness));
      this.fallbackMat.uniforms.uSharpness.value = this.sharpness;
    }
    if (opts.filter !== undefined && opts.filter !== this.filter) {
      this.filter = opts.filter;
      const prev = this.fallbackMat;
      const next =
        this.filter === 'rgss'
          ? createRgssScreenMaterial(this.sharpness)
          : createCrispScreenMaterial(this.sharpness);
      next.uniforms.uMap.value = prev.uniforms.uMap.value;
      (next.uniforms.uTexSize.value as THREE.Vector2).copy(prev.uniforms.uTexSize.value as THREE.Vector2);
      this.fallbackMat = next;
      if (this.screenMesh.material === prev) {
        this.screenMesh.material = next;
      }
      prev.dispose();
    }
  }

  private checkLayerSize(width: number, height: number): void {
    if (!this.xrLayer || !(width > 0 && height > 0)) return;
    const [wantW, wantH] = quadPixelSize(width, height);
    if (this.xrLayer.textureWidth !== wantW || this.xrLayer.textureHeight !== wantH) {
      this.layerSizeDirty = true;
    }
  }

  /** Marks the video's current frame for upload; false while the video does not know its size. */
  private flagVideoUpload(): boolean {
    const { videoWidth: w, videoHeight: h } = this.video;
    if (!this.videoTex || !(w > 0 && h > 0)) return false;
    this.checkLayerSize(w, h);
    if (w !== this.videoTexW || h !== this.videoTexH) {
      // Three.js sizes the storage from the element's width and height, which stay 0 unless set.
      this.video.width = w;
      this.video.height = h;
      // Storage cannot be resized, so another size takes another texture.
      if (this.videoTexW > 0) {
        this.videoTex.dispose();
        this.videoTex = this.createVideoTexture();
        this.fallbackMat.uniforms.uMap.value = this.videoTex;
      }
      this.videoTexW = w;
      this.videoTexH = h;
    }
    this.videoTex.needsUpdate = true;
    return true;
  }

  /**
   * A quad layer is not part of the scene, only the hole that shows it. Puts the video on the mesh
   * for a picture drawn from the scene. Call what it returns to go back.
   */
  drawInScene(): () => void {
    if (this.screenMesh.material !== this.punchThroughMat) return () => {};
    // Frames go to the layer alone, so the texture has none of its own until asked here.
    if (this.video.videoWidth > 0 && this.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) this.flagVideoUpload();
    this.screenMesh.material = this.fallbackMat;
    return () => void (this.screenMesh.material = this.punchThroughMat);
  }

  setStatusText(subtitle: string): void {
    this.statusText = subtitle;
    if (!this.isSharing) {
      this.waiting.show({ tone: 'accent', title: this.label, text: subtitle });
    }
  }

  private scheduleRvfc(): void {
    if (!this.hasStream) return;
    if (typeof this.video.requestVideoFrameCallback === 'function') {
      this.rvfcHandle = this.video.requestVideoFrameCallback(() => {
        this.frameDirty = true;
        if (this.video.videoWidth > 0 && this.video.videoHeight > 0) {
          this.sourceWidth = this.video.videoWidth;
          this.sourceHeight = this.video.videoHeight;
          this.fallbackMat.uniforms.uTexSize.value.set(this.sourceWidth, this.sourceHeight);
          this.setAspect(this.sourceWidth / this.sourceHeight);
          this.checkLayerSize(this.sourceWidth, this.sourceHeight);
        }
        this.scheduleRvfc();
      });
    }
  }

  private cancelRvfc(): void {
    if (this.rvfcHandle !== null && typeof this.video.cancelVideoFrameCallback === 'function') {
      this.video.cancelVideoFrameCallback(this.rvfcHandle);
    }
    this.rvfcHandle = null;
  }

  /**
   * Attempts to attach a WebXR XRQuadLayer underlay inside an active immersive-vr session.
   * Returns the created layer so lobbyScene can place it in [quadLayer, projectionLayer] order.
   */
  tryCreateXRLayer(
    binding: XRWebGLBinding | null,
    refSpace: XRReferenceSpace | null,
    refFromWorld?: THREE.Matrix4,
  ): XRLayer | null {
    const ext = binding as unknown as WebXRWebGLBindingExt | null;
    if (!ext?.createQuadLayer || !refSpace || this.canvas) {
      this.usingUnderlay = false;
      return null;
    }

    const transform = this.layerTransform(refFromWorld);

    const halfExtents = quadLayerHalfExtents(this.widthM, this.heightM);
    const [viewPixelWidth, viewPixelHeight] = quadPixelSize(this.sourceWidth, this.sourceHeight);
    try {
      const layer = ext.createQuadLayer({
        space: refSpace,
        viewPixelWidth,
        viewPixelHeight,
        width: halfExtents.width,
        height: halfExtents.height,
        transform,
        layout: 'mono',
        isStatic: false,
        clearOnAccess: false,
      });
      this.xrLayer = layer;
      this.usingUnderlay = true;
      this.layerSizeDirty = false;
      if (this.hasStream) {
        this.screenMesh.material = this.punchThroughMat;
      }
      return layer;
    } catch (err) {
      console.warn('[VirtualScreen] XRQuadLayer unavailable, using VideoTexture fallback:', err);
      this.xrLayer = null;
      this.usingUnderlay = false;
      return null;
    }
  }

  clearXRLayer(): void {
    (this.xrLayer as { destroy?: () => void } | null)?.destroy?.();
    this.xrLayer = null;
    this.usingUnderlay = false;
    this.layerSizeDirty = false;
    this.screenMesh.material = this.canvasMat ?? this.fallbackMat;
    // The texture was not fed while the layer showed the video, and a still picture sends no new frame.
    if (this.hasStream) this.frameDirty = true;
  }

  /**
   * Screen pose in the XR reference space. The play-space rig offsets the reference space from
   * lobby world coordinates, so the layer must be placed with the inverse rig transform.
   */
  private layerTransform(refFromWorld?: THREE.Matrix4): XRRigidTransform {
    this.group.updateMatrixWorld(true);
    this.tmpMat.copy(this.group.matrixWorld);
    if (refFromWorld) this.tmpMat.premultiply(refFromWorld);
    this.tmpMat.decompose(this.tmpPos, this.tmpQuat, this.tmpScale);
    return new XRRigidTransform(
      { x: this.tmpPos.x, y: this.tmpPos.y, z: this.tmpPos.z, w: 1 },
      { x: this.tmpQuat.x, y: this.tmpQuat.y, z: this.tmpQuat.z, w: this.tmpQuat.w },
    );
  }

  syncXRLayerTransform(refFromWorld?: THREE.Matrix4): void {
    this.layoutDirty = false;
    if (!this.xrLayer || typeof XRRigidTransform === 'undefined') return;
    this.xrLayer.transform = this.layerTransform(refFromWorld);
    const half = quadLayerHalfExtents(this.widthM, this.heightM);
    this.xrLayer.width = half.width;
    this.xrLayer.height = half.height;
  }

  /**
   * Intersects a world-space ray with the screen and its controls. Returns the part hit, the hit in screen
   * UV (u right, v down, 0..1 on the picture) and the distance along the ray, or null on a miss.
   */
  intersectRay(origin: THREE.Vector3, direction: THREE.Vector3, bothSides = false): { part: ScreenPart; u: number; v: number; distance: number } | null {
    const local = this.projectRay(origin, direction, bothSides);
    if (!local) return null;
    const { x, y, distance } = local;
    const part = this.partAt(x, y);
    return part && { part, u: x / this.widthM + 0.5, v: 0.5 - y / this.heightM, distance };
  }

  /** Where a ray meets the screen's plane, in metres from the centre (x right, y up); front-only by default. */
  projectRay(origin: THREE.Vector3, direction: THREE.Vector3, bothSides = false): { x: number; y: number; distance: number } | null {
    this.group.updateWorldMatrix(true, false);
    this.tmpMat.copy(this.group.matrixWorld).invert();
    const o = this.tmpPos.copy(origin).applyMatrix4(this.tmpMat);
    const d = this.tmpScale.copy(direction).transformDirection(this.tmpMat);
    if (bothSides) {
      if (Math.abs(d.z) < 1e-5) return null;
      const t = -o.z / d.z;
      if (t <= 0) return null;
      return { x: o.x + d.x * t, y: o.y + d.y * t, distance: t };
    }
    // Only the front face (+Z) is interactive.
    if (d.z > -1e-5 || o.z <= 0) return null;
    const t = -o.z / d.z;
    return { x: o.x + d.x * t, y: o.y + d.y * t, distance: t };
  }

  private partAt(x: number, y: number): ScreenPart | null {
    const w = this.widthM / 2;
    const h = this.heightM / 2;
    // The corner lies mostly outside the picture, so it takes few clicks from the desktop.
    if (this.chrome && x >= w - GRIP * 0.3 && x <= w + GRIP * 1.2 && y <= -h + GRIP * 0.3 && y >= -h - GRIP) return 'resize';
    return Math.abs(x) <= w && Math.abs(y) <= h ? 'body' : null;
  }

  /**
   * Call once per render frame. Uploads new video frames into XRQuadLayer (when active)
   * or updates the video texture and its mipmaps strictly when rvfc marks a frame dirty.
   */
  update(renderer: THREE.WebGLRenderer, xrFrame?: XRFrame | null, binding?: XRWebGLBinding | null): void {
    if (this.canvas) {
      this.uploadCanvas();
      return;
    }
    if (!this.hasStream || this.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      return;
    }

    const hasRvfc = typeof this.video.requestVideoFrameCallback === 'function';
    const needsRedraw = Boolean(this.xrLayer?.needsRedraw);
    const shouldUpload = this.frameDirty || !hasRvfc || needsRedraw;
    if (!shouldUpload) return;

    const ext = binding as unknown as WebXRWebGLBindingExt | null;
    if (this.xrLayer && xrFrame && ext?.getSubImage) {
      try {
        const sub = ext.getSubImage(this.xrLayer, xrFrame);
        const gl = renderer.getContext() as WebGL2RenderingContext;
        if (sub?.colorTexture) {
          this.uploadVideoToGLTexture(gl, sub.colorTexture, this.xrLayer.textureWidth, this.xrLayer.textureHeight);
          this.frameDirty = false;
          return;
        }
      } catch {
        // Fall through to the eye-buffer texture update
      }
    }

    // Stays dirty until the video knows its size.
    this.frameDirty = !this.flagVideoUpload();
  }

  private uploadVideoToGLTexture(
    gl: WebGL2RenderingContext,
    target: WebGLTexture,
    targetW: number,
    targetH: number,
  ): void {
    const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null;
    const prevFlipY = Boolean(gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL));
    try {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.bindTexture(gl.TEXTURE_2D, target);
      if (this.video.videoWidth === targetW && this.video.videoHeight === targetH) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
      } else {
        this.blitVideo(gl, target, targetW, targetH);
      }
    } finally {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlipY);
      gl.bindTexture(gl.TEXTURE_2D, prevTex);
    }
  }

  /** Upload at the video's own size, then let the GPU scale it into the layer. */
  private blitVideo(gl: WebGL2RenderingContext, target: WebGLTexture, targetW: number, targetH: number): void {
    if (this.blit?.gl !== gl || !gl.isTexture(this.blit.tex)) {
      this.blit = { gl, tex: gl.createTexture(), read: gl.createFramebuffer(), draw: gl.createFramebuffer() };
    }
    const { tex, read, draw } = this.blit;
    const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const scissor = gl.isEnabled(gl.SCISSOR_TEST);
    try {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
      gl.disable(gl.SCISSOR_TEST);
      const { videoWidth: w, videoHeight: h } = this.video;
      gl.blitFramebuffer(0, 0, w, h, 0, 0, targetW, targetH, gl.COLOR_BUFFER_BIT, gl.LINEAR);
    } finally {
      if (scissor) gl.enable(gl.SCISSOR_TEST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevRead);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDraw);
    }
  }

  dispose(): void {
    this.cancelRvfc();
    this.setChrome(null);
    this.clearXRLayer();
    this.releaseCanvas();
    if (this.blit) {
      const { gl, tex, read, draw } = this.blit;
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(read);
      gl.deleteFramebuffer(draw);
      this.blit = null;
    }
    this.video.srcObject = null;
    this.videoTex?.dispose();
    this.hint.dispose();
    this.waiting.dispose();
    this.fallbackMat.dispose();
    this.punchThroughMat.dispose();
    this.screenMesh.geometry.dispose();
    this.bezelMesh.geometry.dispose();
    if (this.bezelMesh.material instanceof THREE.Material) {
      this.bezelMesh.material.dispose();
    }
  }
}
