import * as THREE from 'three';

export interface CanvasHoverRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CanvasMaterialOptions {
  map?: THREE.Texture | null;
  alphaTest?: number;
  depthTest?: boolean;
  depthWrite?: boolean;
  opacity?: number;
  /** Canvas pixel dimensions when GPU-side rounded-rect hover overlay uniforms are enabled. */
  hoverCanvasSize?: readonly [number, number];
}

const CANVAS_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const CANVAS_FRAG_BASE = /* glsl */ `
  precision mediump float;
  uniform sampler2D uMap;
  uniform float uHasMap;
  uniform float uAlphaTest;
  uniform float uOpacity;
  varying vec2 vUv;

  void main() {
    if (uHasMap < 0.5) discard;
    vec4 c = texture2D(uMap, vUv);
    c.a *= uOpacity;
    if (c.a < uAlphaTest) discard;
    // Canvas2D pixels are already display sRGB, matching WebGL canvas, XRWebGLLayer, and SceneCapture RGBA8 targets.
    gl_FragColor = c;
  }
`;

const CANVAS_FRAG_HOVER = /* glsl */ `
  precision highp float;
  uniform sampler2D uMap;
  uniform float uHasMap;
  uniform float uAlphaTest;
  uniform float uOpacity;
  uniform vec2 uCanvasSize;
  uniform vec4 uHoverRect;
  uniform vec3 uHoverStyle;
  varying vec2 vUv;

  void main() {
    if (uHasMap < 0.5) discard;
    vec4 c = texture2D(uMap, vUv);
    if (uHoverRect.z > 0.0 && uHoverRect.w > 0.0) {
      vec2 p = vec2(vUv.x, 1.0 - vUv.y) * uCanvasSize;
      if (p.x >= uHoverStyle.z) {
        vec2 halfSize = uHoverRect.zw * 0.5;
        vec2 center = uHoverRect.xy + halfSize;
        float r = min(uHoverStyle.x, min(halfSize.x, halfSize.y));
        vec2 q = abs(p - center) - (halfSize - vec2(r));
        float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
        float fillMask = 1.0 - smoothstep(-1.5, 0.5, sd);
        c.rgb = mix(c.rgb, mix(c.rgb, vec3(0.32, 0.56, 0.80), 0.28), fillMask);
        float bw = uHoverStyle.y;
        if (bw > 0.0) {
          float strokeMask = 1.0 - smoothstep(bw * 0.5 - 1.5, bw * 0.5 + 1.5, abs(sd));
          c.rgb = mix(c.rgb, vec3(1.0), strokeMask);
          c.a = max(c.a, strokeMask);
        }
      }
    }
    c.a *= uOpacity;
    if (c.a < uAlphaTest) discard;
    // Canvas2D pixels are already display sRGB, matching WebGL canvas, XRWebGLLayer, and SceneCapture RGBA8 targets.
    gl_FragColor = c;
  }
`;

/**
 * Creates a CanvasTexture stored as `GL_RGBA8` (`THREE.NoColorSpace`) instead of `GL_SRGB8_ALPHA8`,
 * keeping Chrome/ANGLE D3D11 on its GPU-to-GPU blit fast path instead of synchronous CPU readback.
 */
export function createCanvasTexture(canvas: HTMLCanvasElement, anisotropy = 4): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  if (anisotropy > 1) tex.anisotropy = anisotropy;
  return tex;
}

/** Creates a display-sRGB ShaderMaterial for `createCanvasTexture` panels, optionally with GPU hover uniforms. */
export function createCanvasMaterial(options: CanvasMaterialOptions = {}): THREE.ShaderMaterial {
  const opacity = options.opacity ?? 1;
  const hasHover = options.hoverCanvasSize !== undefined;
  const uniforms: Record<string, THREE.IUniform<unknown>> = {
    uMap: { value: options.map ?? null },
    uHasMap: { value: options.map ? 1 : 0 },
    uAlphaTest: { value: options.alphaTest ?? 0 },
    uOpacity: { value: opacity },
  };
  if (hasHover) {
    uniforms.uCanvasSize = { value: new THREE.Vector2(options.hoverCanvasSize![0], options.hoverCanvasSize![1]) };
    uniforms.uHoverRect = { value: new THREE.Vector4(0, 0, 0, 0) };
    uniforms.uHoverStyle = { value: new THREE.Vector3(18, 7, 0) };
  }
  return new THREE.ShaderMaterial({
    name: hasHover ? 'ui-canvas-hover' : 'ui-canvas',
    transparent: true,
    toneMapped: false,
    depthTest: options.depthTest ?? true,
    depthWrite: options.depthWrite ?? true,
    opacity,
    uniforms,
    vertexShader: CANVAS_VERT,
    fragmentShader: hasHover ? CANVAS_FRAG_HOVER : CANVAS_FRAG_BASE,
  });
}

export function setCanvasMaterialMap(mat: THREE.ShaderMaterial, tex: THREE.Texture | null): void {
  mat.uniforms.uMap!.value = tex;
  mat.uniforms.uHasMap!.value = tex ? 1 : 0;
}

export function setCanvasMaterialOpacity(mat: THREE.ShaderMaterial, opacity: number): void {
  mat.opacity = opacity;
  mat.uniforms.uOpacity!.value = opacity;
}

export function setCanvasMaterialHover(
  mat: THREE.ShaderMaterial,
  rect: CanvasHoverRect | null,
  radius = 18,
  borderWidth = 7,
  minClipX = 0,
): void {
  const hoverRect = mat.uniforms.uHoverRect?.value as THREE.Vector4 | undefined;
  const hoverStyle = mat.uniforms.uHoverStyle?.value as THREE.Vector3 | undefined;
  if (!hoverRect || !hoverStyle) return;
  if (!rect || rect.w <= 0 || rect.h <= 0) {
    hoverRect.set(0, 0, 0, 0);
    return;
  }
  hoverRect.set(rect.x, rect.y, rect.w, rect.h);
  hoverStyle.set(radius, borderWidth, minClipX);
}
