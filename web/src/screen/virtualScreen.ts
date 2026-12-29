import * as THREE from 'three';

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

/** What of a screen a ray is on: the picture, or a control of its owner's. */
export type ScreenPart = 'body' | 'bar' | 'tiltUp' | 'tiltDown' | 'share' | 'close' | 'resize';

export interface ScreenChrome {
  title: string;
  shared: boolean;
}

/** Metres. The bar is under the picture, within reach however large the screen is. */
export const BAR_H = 0.09;
export const BAR_GAP = 0.045;
/** The bar's buttons, from its right end. */
const BUTTONS = [
  ['close', 0.1],
  ['share', 0.24],
  ['tiltDown', 0.11],
  ['tiltUp', 0.11],
] as const;

/** Where the buttons are on a bar `widthM` wide, from its right end; on a narrow one they shrink. */
export function barButtons(widthM: number): { part: (typeof BUTTONS)[number][0]; right: number; width: number }[] {
  const scale = Math.min(1, widthM / 0.75);
  let right = widthM / 2;
  return BUTTONS.map(([part, width]) => {
    const button = { part, right, width: width * scale };
    right -= button.width;
    return button;
  });
}
const GRIP = 0.12;

export interface VirtualScreenOptions {
  label: string;
  widthM: number;
  heightM: number;
  maxAnisotropy: number;
  /** Mild CAS sharpening strength (0..1) for the eye-buffer fallback shader. */
  sharpness?: number;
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

  vec3 toLinear(vec3 s) {
    return mix(pow(s * 0.9478672986 + vec3(0.0521327014), vec3(2.4)), s * 0.0773993808, step(s, vec3(0.04045)));
  }
  vec3 toSrgb(vec3 l) {
    return mix(pow(max(l, vec3(0.0)), vec3(0.4166666667)) * 1.055 - vec3(0.055), l * 12.92, step(l, vec3(0.0031308)));
  }

  void main() {
    vec2 dx = dFdx(vUv);
    vec2 dy = dFdy(vUv);
    vec2 texel = 1.0 / max(uTexSize, vec2(1.0));
    // 4-tap rotated-grid supersampling at -1.0 mip bias in linear light so thin text strokes keep contrast.
    vec3 lin = (
      toLinear(texture2D(uMap, vUv + 0.375 * dx + 0.125 * dy, -1.0).rgb) +
      toLinear(texture2D(uMap, vUv - 0.375 * dx - 0.125 * dy, -1.0).rgb) +
      toLinear(texture2D(uMap, vUv - 0.125 * dx + 0.375 * dy, -1.0).rgb) +
      toLinear(texture2D(uMap, vUv + 0.125 * dx - 0.375 * dy, -1.0).rgb)
    ) * 0.25;
    vec3 c = toSrgb(lin);

    // Mild perceptual FidelityFX CAS along the screen-pixel step to pre-compensate lens warp and streaming blur.
    if (uSharpness > 0.001) {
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

    gl_FragColor = vec4(toLinear(c), 1.0);
    #include <colorspace_fragment>
  }
`;

/** Creates the eye-buffer video material: linear-light RGSS sampling with optional mild CAS sharpening. */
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

const DEFAULT_WIDTH_M = 1.92;

/** W3C WebXR Layers spec defines XRQuadLayer width/height as half-extents in meters. */
export function quadLayerHalfExtents(
  widthM: number,
  heightM: number,
): { width: number; height: number } {
  return { width: widthM * 0.5, height: heightM * 0.5 };
}

/** No name of a window or a player on it. */
function blankTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 288;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#1b2a3d';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#9db4cc';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '600 34px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText('Screen', canvas.width / 2, canvas.height / 2 - 20);
    ctx.font = '400 24px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText('not shown to agents', canvas.width / 2, canvas.height / 2 + 22);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/**
 * Virtual floating Steam screen supporting:
 * 1. Chrome 147+ WebXR XRQuadLayer underlay + alpha punch-through (single-resample crisp text),
 *    uploading video frames strictly on requestVideoFrameCallback().
 * 2. VideoTexture eye-buffer fallback (sRGB, mipmaps on rvfc, up to 16x anisotropy, linear-light RGSS + CAS).
 */
export class VirtualScreen {
  readonly group = new THREE.Group();
  readonly video: HTMLVideoElement;
  widthM: number;
  heightM: number;

  private readonly bezelMesh: THREE.Mesh;
  private readonly screenMesh: THREE.Mesh;
  private readonly fallbackMat: THREE.ShaderMaterial;
  private readonly punchThroughMat: THREE.MeshBasicMaterial;
  private readonly placeholderMat: THREE.MeshBasicMaterial;
  private readonly placeholderTex: THREE.CanvasTexture;
  /** Stands in for the screen in pictures for an AI agent; made for the first one. */
  private blankMat: THREE.MeshBasicMaterial | null = null;
  private videoTex: THREE.VideoTexture | null = null;
  private readonly maxAnisotropy: number;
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
  private readonly hintMesh: THREE.Mesh;
  private readonly hintTex: THREE.CanvasTexture;
  private hintKey = '';
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();
  /** Width / height of the picture. */
  private aspect = 16 / 9;
  /** The owner's controls: a bar to move it by, and a corner to resize it. Null on the friend's screens. */
  private chrome: (ScreenChrome & { bar: THREE.Mesh; canvas: HTMLCanvasElement; tex: THREE.CanvasTexture; grip: THREE.Mesh }) | null = null;
  /** The size or shape changed since the layer was last placed. */
  layoutDirty = false;

  constructor(options: VirtualScreenOptions) {
    this.label = options.label;
    this.widthM = options.widthM;
    this.heightM = options.heightM;
    this.maxAnisotropy = Math.min(16, Math.max(1, options.maxAnisotropy));

    this.video = document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.autoplay = true;
    this.video.crossOrigin = 'anonymous';

    // Placeholder canvas texture when idle.
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 576;
    this.placeholderTex = new THREE.CanvasTexture(canvas);
    this.placeholderTex.colorSpace = THREE.SRGBColorSpace;
    this.drawPlaceholder(options.label, 'No shared Steam window yet');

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
    this.group.add(this.bezelMesh);

    const screenGeo = new THREE.PlaneGeometry(1, 1);
    this.placeholderMat = new THREE.MeshBasicMaterial({
      map: this.placeholderTex,
      toneMapped: false,
    });
    this.fallbackMat = createCrispScreenMaterial(options.sharpness ?? 0.45);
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

    this.screenMesh = new THREE.Mesh(screenGeo, this.placeholderMat);
    this.screenMesh.name = `virtual-screen-${options.label}`;
    this.group.add(this.screenMesh);

    const hintCanvas = document.createElement('canvas');
    hintCanvas.width = 1536;
    hintCanvas.height = 72;
    this.hintTex = new THREE.CanvasTexture(hintCanvas);
    this.hintTex.colorSpace = THREE.SRGBColorSpace;
    this.hintMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, hintCanvas.height / hintCanvas.width),
      new THREE.MeshBasicMaterial({ map: this.hintTex, transparent: true, toneMapped: false }),
    );
    this.hintMesh.visible = false;
    this.group.add(this.hintMesh);
    this.layoutMeshes();
  }

  private layoutMeshes(): void {
    const w = this.widthM;
    const h = this.heightM;
    this.screenMesh.scale.set(w, h, 1);
    this.bezelMesh.scale.set(w + 0.07, h + 0.07, 1);
    if (this.chrome) {
      this.chrome.bar.scale.set(w, BAR_H, 1);
      this.chrome.bar.position.set(0, -h / 2 - BAR_GAP - BAR_H / 2, 0);
      this.chrome.grip.position.set(w / 2 + GRIP * 0.65, -h / 2 - GRIP * 0.4, 0.01);
      this.drawBar();
    }
    this.layoutHint();
    this.layoutDirty = true;
  }

  private layoutHint(): void {
    const width = Math.min(this.widthM, DEFAULT_WIDTH_M);
    const top = this.heightM / 2 + (this.chrome ? BAR_GAP + BAR_H + 0.03 : 0.05);
    this.hintMesh.scale.setScalar(width);
    this.hintMesh.position.set(0, -top - (width * 72) / 1536 / 2, 0);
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

  /** Where the middle of the owner's bar is, up from the screen's own middle: it lies under the picture. */
  get barY(): number {
    return -(this.heightM / 2 + BAR_GAP + BAR_H / 2);
  }

  /** Shows the owner's controls, or takes them away. */
  setChrome(chrome: ScreenChrome | null): void {
    if (!chrome) {
      if (!this.chrome) return;
      const { bar, tex, grip } = this.chrome;
      this.group.remove(bar, grip);
      tex.dispose();
      for (const mesh of [bar, grip]) {
        mesh.geometry.dispose();
        (mesh.material as THREE.Material).dispose();
      }
      this.chrome = null;
      this.layoutHint();
      return;
    }
    if (this.chrome) {
      if (this.chrome.title === chrome.title && this.chrome.shared === chrome.shared) return;
      Object.assign(this.chrome, chrome);
      this.drawBar();
      return;
    }
    const canvas = document.createElement('canvas');
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const bar = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: tex, toneMapped: false }));
    const corner = new THREE.Shape([new THREE.Vector2(-GRIP / 2, -GRIP / 2), new THREE.Vector2(GRIP / 2, -GRIP / 2), new THREE.Vector2(GRIP / 2, GRIP / 2)]);
    const grip = new THREE.Mesh(new THREE.ShapeGeometry(corner), new THREE.MeshBasicMaterial({ color: 0x7dd3fc, toneMapped: false }));
    this.group.add(bar, grip);
    this.chrome = { ...chrome, bar, canvas, tex, grip };
    this.layoutMeshes();
  }

  private drawBar(): void {
    if (!this.chrome) return;
    const { canvas, tex, title, shared } = this.chrome;
    const px = 96 / BAR_H;
    const width = Math.round(this.widthM * px);
    // A canvas of another size needs a new texture on the GPU.
    if (canvas.width !== width || canvas.height !== 96) tex.dispose();
    canvas.width = width;
    canvas.height = 96;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#15233a';
    ctx.fillRect(0, 0, width, 96);
    ctx.textBaseline = 'middle';
    ctx.font = '600 40px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const buttons = barButtons(this.widthM).map((b) => ({ part: b.part, x: width - (this.widthM / 2 - b.right + b.width) * px, w: b.width * px }));
    ctx.fillStyle = '#e6f1fc';
    ctx.textAlign = 'left';
    ctx.fillText(title, 24, 50, Math.max(1, buttons[buttons.length - 1].x - 40));
    ctx.textAlign = 'center';
    const labels = { close: ['✕', '#fca5a5'], share: [shared ? 'Shared' : 'Private', shared ? '#bbf7d0' : '#e4e4e7'], tiltDown: ['▼', '#e6f1fc'], tiltUp: ['▲', '#e6f1fc'] };
    for (const { part, x, w } of buttons) {
      if (part !== 'close') {
        ctx.fillStyle = part === 'share' ? (shared ? '#14532d' : '#3f3f46') : '#22385a';
        ctx.fillRect(x + 6, 10, w - 12, 76);
      }
      const [text, color] = labels[part];
      ctx.fillStyle = color;
      ctx.fillText(text, x + w / 2, 50, Math.max(1, w - 20));
    }
    tex.needsUpdate = true;
  }

  /**
   * Shows a one-line strip under the screen saying whether clicks reach this desktop, and if
   * not, why — it is readable in VR, where the page's own controls are not visible.
   */
  setControlHint(text: string | null, enabled = false): void {
    const key = `${enabled ? 1 : 0}|${text ?? ''}`;
    if (key === this.hintKey) return;
    this.hintKey = key;
    this.hintMesh.visible = text !== null;
    if (text === null) return;
    const canvas = this.hintTex.image as HTMLCanvasElement;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = enabled ? 'rgba(6, 46, 30, 0.9)' : 'rgba(40, 28, 8, 0.9)';
    ctx.beginPath();
    ctx.roundRect(4, 4, canvas.width - 8, canvas.height - 8, 20);
    ctx.fill();
    ctx.strokeStyle = enabled ? '#4ade80' : '#fbbf24';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = enabled ? '#bbf7d0' : '#fde68a';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '500 30px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 1, canvas.width - 48);
    this.hintTex.needsUpdate = true;
  }

  get isSharing(): boolean {
    return this.hasStream;
  }

  get isUsingXRLayer(): boolean {
    return this.usingUnderlay && this.xrLayer !== null;
  }

  get resolution(): { width: number; height: number } {
    return { width: this.sourceWidth, height: this.sourceHeight };
  }

  setStream(stream: MediaStream | null, label?: string): void {
    if (label) this.label = label;
    this.cancelRvfc();

    if (!stream || stream.getVideoTracks().length === 0) {
      this.hasStream = false;
      this.video.srcObject = null;
      this.videoTex?.dispose();
      this.videoTex = null;
      this.fallbackMat.uniforms.uMap.value = null;
      this.usingUnderlay = false;
      this.screenMesh.material = this.placeholderMat;
      this.setAspect(16 / 9);
      this.drawPlaceholder(this.label, 'No shared Steam window yet');
      return;
    }

    this.hasStream = true;
    this.video.srcObject = new MediaStream([stream.getVideoTracks()[0]]);
    void this.video.play().catch(() => {});

    this.videoTex?.dispose();
    const tex = new THREE.VideoTexture(this.video);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.anisotropy = this.maxAnisotropy;
    tex.generateMipmaps = true; // THREE.VideoTexture updates via requestVideoFrameCallback
    this.videoTex = tex;
    this.fallbackMat.uniforms.uMap.value = tex;
    this.fallbackMat.uniforms.uTexSize.value.set(this.sourceWidth, this.sourceHeight);
    this.screenMesh.material = this.usingUnderlay ? this.punchThroughMat : this.fallbackMat;
    this.frameDirty = true;
    this.scheduleRvfc();
  }

  /**
   * Makes the screen a blank panel, whichever way it is being drawn, for a picture that goes to an AI
   * agent: what is on it is somebody's desktop. The strip below goes too. Call what it returns to go back.
   */
  blankForCapture(): () => void {
    this.blankMat ??= new THREE.MeshBasicMaterial({ map: blankTexture(), toneMapped: false });
    const { material } = this.screenMesh;
    const hint = this.hintMesh.visible;
    // Its title is the name of a window.
    const bar = this.chrome?.bar;
    this.screenMesh.material = this.blankMat;
    this.hintMesh.visible = false;
    if (bar) bar.visible = false;
    return () => {
      this.screenMesh.material = material;
      this.hintMesh.visible = hint;
      if (bar) bar.visible = true;
    };
  }

  setStatusText(subtitle: string): void {
    if (!this.hasStream) {
      this.drawPlaceholder(this.label, subtitle);
    }
  }

  private drawPlaceholder(title: string, subtitle: string): void {
    const canvas = this.placeholderTex.image as HTMLCanvasElement;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const grad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
    grad.addColorStop(0, '#0d192b');
    grad.addColorStop(1, '#10273f');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.strokeStyle = 'rgba(125, 211, 252, 0.25)';
    ctx.lineWidth = 4;
    ctx.strokeRect(24, 24, canvas.width - 48, canvas.height - 48);

    ctx.fillStyle = '#e6f1fc';
    ctx.textAlign = 'center';
    ctx.font = '600 42px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText(title, canvas.width / 2, canvas.height / 2 - 22);

    ctx.fillStyle = 'rgba(186, 214, 240, 0.78)';
    ctx.font = '400 28px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText(subtitle, canvas.width / 2, canvas.height / 2 + 34);
    this.placeholderTex.needsUpdate = true;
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
    if (!ext?.createQuadLayer || !refSpace) {
      this.usingUnderlay = false;
      return null;
    }

    const transform = this.layerTransform(refFromWorld);

    const halfExtents = quadLayerHalfExtents(this.widthM, this.heightM);
    try {
      const layer = ext.createQuadLayer({
        space: refSpace,
        viewPixelWidth: Math.min(2560, Math.max(1280, this.sourceWidth)),
        viewPixelHeight: Math.min(1440, Math.max(720, this.sourceHeight)),
        width: halfExtents.width,
        height: halfExtents.height,
        transform,
        layout: 'mono',
        isStatic: false,
        clearOnAccess: false,
      });
      this.xrLayer = layer;
      this.usingUnderlay = true;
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
    this.screenMesh.material = this.hasStream ? this.fallbackMat : this.placeholderMat;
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
  intersectRay(origin: THREE.Vector3, direction: THREE.Vector3): { part: ScreenPart; u: number; v: number; distance: number } | null {
    const local = this.projectRay(origin, direction);
    if (!local) return null;
    const { x, y, distance } = local;
    const part = this.partAt(x, y);
    return part && { part, u: x / this.widthM + 0.5, v: 0.5 - y / this.heightM, distance };
  }

  /** Where a ray meets the screen's plane, from its front, in metres from the centre (x right, y up). */
  projectRay(origin: THREE.Vector3, direction: THREE.Vector3): { x: number; y: number; distance: number } | null {
    this.group.updateWorldMatrix(true, false);
    this.tmpMat.copy(this.group.matrixWorld).invert();
    const o = this.tmpPos.copy(origin).applyMatrix4(this.tmpMat);
    const d = this.tmpScale.copy(direction).transformDirection(this.tmpMat);
    // Only the front face (+Z) is interactive.
    if (d.z > -1e-5 || o.z <= 0) return null;
    const t = -o.z / d.z;
    return { x: o.x + d.x * t, y: o.y + d.y * t, distance: t };
  }

  private partAt(x: number, y: number): ScreenPart | null {
    const w = this.widthM / 2;
    const h = this.heightM / 2;
    if (this.chrome) {
      if (Math.abs(x) <= w && y <= -h - BAR_GAP && y >= -h - BAR_GAP - BAR_H) {
        return barButtons(this.widthM).find((button) => x >= button.right - button.width)?.part ?? 'bar';
      }
      // The corner lies mostly outside the picture, so it takes few clicks from the desktop.
      if (x >= w - GRIP * 0.3 && x <= w + GRIP * 1.2 && y <= -h + GRIP * 0.3 && y >= -h - GRIP) return 'resize';
    }
    return Math.abs(x) <= w && Math.abs(y) <= h ? 'body' : null;
  }

  /**
   * Call once per render frame. Uploads new video frames into XRQuadLayer (when active)
   * or updates the Three.js VideoTexture mipmaps strictly when rvfc marks a frame dirty.
   */
  update(renderer: THREE.WebGLRenderer, xrFrame?: XRFrame | null, binding?: XRWebGLBinding | null): void {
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
        // Fall through to eye-buffer VideoTexture update
      }
    }

    if (this.videoTex && !hasRvfc) {
      this.videoTex.needsUpdate = true;
    }
    this.frameDirty = false;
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
    if (this.blit) {
      const { gl, tex, read, draw } = this.blit;
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(read);
      gl.deleteFramebuffer(draw);
      this.blit = null;
    }
    this.video.srcObject = null;
    this.videoTex?.dispose();
    this.hintTex.dispose();
    this.hintMesh.geometry.dispose();
    (this.hintMesh.material as THREE.Material).dispose();
    this.placeholderTex.dispose();
    this.blankMat?.map?.dispose();
    this.blankMat?.dispose();
    this.fallbackMat.dispose();
    this.punchThroughMat.dispose();
    this.placeholderMat.dispose();
    this.screenMesh.geometry.dispose();
    this.bezelMesh.geometry.dispose();
    if (this.bezelMesh.material instanceof THREE.Material) {
      this.bezelMesh.material.dispose();
    }
  }
}
