import * as THREE from 'three';
import { LAYERS } from '../ui/layers.ts';
import type { GraphicsProfile } from './graphicsProfile.ts';
import { SKY_FACE_PX, SkyBaker } from './skyBaker.ts';

/**
 * The lobby's surroundings. Each backdrop is one cheap procedural sky shader (no textures to
 * download) plus matching floor and grid colours. The id is what goes on the wire, so keep ids
 * stable once released.
 */
export interface BackdropDef {
  id: string;
  name: string;
  /** Three CSS colours, top to bottom, standing in for the picture until it has been rendered. */
  swatch: readonly [string, string, string];
  floor: number;
  gridCenter: number;
  grid: number;
  gridOpacity: number;
  /** Cheap enough to draw per pixel even on a headset's own GPU, so it is never baked. */
  cheapSky?: boolean;
  /** GLSL body of `vec3 sky(vec3 d)`: `d` is the unit view direction (+Y up, -Z ahead). */
  sky: string;
}

/** GLSL literal of a hex colour, written to the (sRGB) framebuffer as is. */
function rgb(hex: number): string {
  return `vec3(${[hex >> 16, (hex >> 8) & 255, hex & 255].map((c) => (c / 255).toFixed(4)).join(',')})`;
}

/** The original sky's colours went to the shader in linear light; this keeps it looking the same. */
function linear(hex: number): string {
  return `vec3(${new THREE.Color(hex).toArray().map((c) => c.toFixed(5)).join(',')})`;
}

export const DEFAULT_BACKDROP_ID = 'void';

export const BACKDROPS: readonly BackdropDef[] = [
  {
    id: 'void',
    name: 'Night Void',
    swatch: ['#010308', '#071722', '#010205'],
    floor: 0x091320,
    gridCenter: 0x284e6f,
    grid: 0x162b40,
    gridOpacity: 0.36,
    cheapSky: true,
    sky: /* glsl */ `
      float y = d.y;
      vec3 col = y >= 0.0
        ? mix(${linear(0x132b44)}, ${linear(0x060d18)}, pow(y, 0.65))
        : mix(${linear(0x132b44)}, ${linear(0x050a12)}, pow(-y, 0.55));
      float band = exp(-pow((y - 0.22) * 5.2, 2.0)) * (0.55 + 0.45 * sin(d.x * 2.4 + d.z * 1.6));
      return col + ${linear(0x1d5f6e)} * band * 0.34;
    `,
  },
  {
    id: 'swirls',
    name: 'Painted Night',
    swatch: ['#14296b', '#3f74b8', '#e8c45a'],
    floor: 0x10203c,
    gridCenter: 0x5f86b8,
    grid: 0x2a4675,
    gridOpacity: 0.3,
    sky: /* glsl */ `
      // Wind the sky up around a few stars, then paint flowing brush strokes along the result.
      vec3 p = d;
      float glow = 0.0;
      float rings = 0.0;
      for (int i = 0; i < 6; i++) {
        vec3 c = i == 0 ? vec3(-0.40, 0.42, -0.81) : i == 1 ? vec3(0.46, 0.55, -0.70)
               : i == 2 ? vec3(0.87, 0.35, 0.34) : i == 3 ? vec3(-0.85, 0.40, 0.34)
               : i == 4 ? vec3(0.10, 0.45, 0.89) : vec3(0.05, 0.99, 0.10);
        c = normalize(c);
        float r = distance(d, c);
        float a = 3.6 * exp(-r * r * 9.0) * (mod(float(i), 2.0) * 2.0 - 1.0);
        p = p * cos(a) + cross(c, p) * sin(a) + c * dot(c, p) * (1.0 - cos(a));
        glow += exp(-r * r * 90.0);
        rings += exp(-r * r * 22.0) * (0.5 + 0.5 * sin(r * 85.0 - uTime * 0.5));
      }
      float flow = noise(p * 2.6 + vec3(0.0, uTime * 0.015, 0.0));
      float stroke = 0.5 + 0.5 * sin(flow * 48.0 + noise(d * 22.0) * 2.5);
      float tone = clamp(flow * 0.75 + stroke * 0.35 - 0.1, 0.0, 1.0);
      vec3 col = mix(${rgb(0x10205a)}, ${rgb(0x4b83bf)}, tone);
      col = mix(col, ${rgb(0x9cc3d5)}, smoothstep(0.72, 1.0, tone) * 0.6);
      col = mix(col, ${rgb(0xe9b949)}, clamp(rings * 0.75, 0.0, 0.8));
      col = mix(col, ${rgb(0xfff0b0)}, clamp(glow, 0.0, 1.0));
      // Dark rolling hills, painted with the same strokes.
      float hill = 0.05 + 0.13 * noise(vec3(d.x, 0.0, d.z) * 2.6 + 7.0);
      vec3 land = mix(${rgb(0x0c1a33)}, ${rgb(0x24506a)}, 0.5 + 0.5 * sin((d.y - hill) * 70.0 + noise(d * 9.0) * 5.0));
      land = mix(land, ${rgb(0x0b1730)}, smoothstep(0.0, -0.35, d.y));
      return mix(land, col, smoothstep(-0.006, 0.006, d.y - hill));
    `,
  },
  {
    id: 'synthwave',
    name: 'Synthwave Sunset',
    swatch: ['#160a38', '#8a1f7a', '#ff8a4c'],
    floor: 0x12062a,
    gridCenter: 0x35e0ff,
    grid: 0xd52fae,
    gridOpacity: 0.75,
    sky: /* glsl */ `
      float y = d.y;
      vec3 col = mix(${rgb(0xf0597a)}, ${rgb(0x7a1c78)}, smoothstep(0.0, 0.28, y));
      col = mix(col, ${rgb(0x130832)}, smoothstep(0.18, 0.75, y));
      col += stars(d, 70.0, 0.985) * smoothstep(0.3, 0.6, y);
      // A big striped sun straight ahead, its slits drifting slowly down.
      vec3 sunDir = normalize(vec3(0.0, 0.36, -1.0));
      float r = distance(d, sunDir);
      float h = (y - sunDir.y) / 0.3;
      float slit = smoothstep(0.0, 0.08, sin((h * 9.0 + uTime * 0.12) * 3.14159) + 0.95 + h * 1.4);
      vec3 sun = mix(${rgb(0xff3d8b)}, ${rgb(0xffd45e)}, smoothstep(-0.9, 0.9, h));
      col += ${rgb(0xff4f8a)} * 0.4 * exp(-r * r * 9.0);
      col = mix(col, sun, smoothstep(0.303, 0.297, r) * slit);
      // Wireframe-dark mountains, lower straight ahead so the sun stays visible.
      vec2 az = normalize(d.xz + 1e-5);
      float ridge = noise(vec3(az * 5.0, 1.0)) * 0.7 + noise(vec3(az * 14.0, 5.0)) * 0.3;
      float peak = ridge * mix(0.1, 0.26, smoothstep(-0.95, -0.3, az.y));
      float edge = y - peak;
      col = mix(${rgb(0x1a0838)}, col, smoothstep(-0.003, 0.003, edge));
      col += ${rgb(0x35e0ff)} * 0.7 * exp(-abs(edge) * 260.0);
      return mix(col, ${rgb(0x12062a)}, smoothstep(0.0, -0.05, y));
    `,
  },
  {
    id: 'nebula',
    name: 'Nebula',
    swatch: ['#0a0824', '#7a2f8f', '#2f7fa8'],
    floor: 0x0d0a22,
    gridCenter: 0x7d5bd0,
    grid: 0x33265f,
    gridOpacity: 0.34,
    sky: /* glsl */ `
      vec3 q = d * 1.7 + vec3(uTime * 0.006, 0.0, uTime * 0.004);
      float warp = fbm(q);
      float gas = fbm(q * 1.5 + warp * 2.4 + 3.0);
      float dust = smoothstep(0.35, 0.75, gas);
      vec3 col = mix(${rgb(0x070618)}, ${rgb(0x43207a)}, smoothstep(0.25, 0.7, warp));
      col = mix(col, ${rgb(0xc0438f)}, dust * 0.75);
      col = mix(col, ${rgb(0x39a3c4)}, smoothstep(0.55, 0.8, warp) * (1.0 - dust) * 0.9);
      col += ${rgb(0xffd0a8)} * pow(dust * warp, 3.0) * 1.3;
      return col + (stars(d, 60.0, 0.975) + stars(d.zxy, 110.0, 0.985) * 0.6) * (1.0 - dust * 0.7);
    `,
  },
  {
    id: 'ink-mountains',
    name: 'Ink Mountains',
    swatch: ['#8fa3a8', '#d9b99b', '#33474f'],
    floor: 0x26343a,
    gridCenter: 0x7f959a,
    grid: 0x4a5e64,
    gridOpacity: 0.28,
    sky: /* glsl */ `
      float y = d.y;
      vec3 col = mix(${rgb(0xd8b697)}, ${rgb(0x6f8a93)}, smoothstep(0.02, 0.6, y));
      col += (noise(d * 3.0 + uTime * 0.01) - 0.5) * 0.09;
      float r = distance(d, normalize(vec3(0.62, 0.5, -1.0)));
      col = mix(col, ${rgb(0xb8412f)}, smoothstep(0.123, 0.117, r) * 0.9);
      // Five ridges, each nearer one darker, with mist pooling at its foot.
      vec2 az = normalize(d.xz + 1e-5);
      for (int i = 0; i < 5; i++) {
        float n = float(i);
        float ridge = noise(vec3(az * (2.4 + n * 1.3), n * 9.0)) * 0.75
                    + noise(vec3(az * (9.0 + n * 4.0), n * 5.0)) * 0.25;
        float top = 0.27 - n * 0.075 + (ridge - 0.5) * 0.3;
        vec3 ink = mix(${rgb(0xa9aaa3)}, ${rgb(0x1f2f36)}, n / 4.0);
        ink = mix(ink, ${rgb(0xc9b8a4)}, smoothstep(0.02, 0.24, top - y) * 0.55 * (1.0 - n / 5.0));
        col = mix(ink, col, smoothstep(-0.004, 0.004, y - top));
      }
      return mix(col, ${rgb(0x1f2d33)}, smoothstep(-0.05, -0.4, y));
    `,
  },
  {
    id: 'stained-glass',
    name: 'Stained Glass',
    swatch: ['#1f5fae', '#c23a4b', '#e0a63a'],
    floor: 0x15131c,
    gridCenter: 0xb08a4a,
    grid: 0x4a3c36,
    gridOpacity: 0.3,
    sky: /* glsl */ `
      // Six leaded windows (cube faces), each cut into irregular panes.
      vec3 a = abs(d);
      vec3 f = a.x > a.y && a.x > a.z ? vec3(d.yz / a.x, 1.0 + sign(d.x))
             : a.y > a.z ? vec3(d.xz / a.y, 5.0 + sign(d.y)) : vec3(d.xy / a.z, 9.0 + sign(d.z));
      vec2 p = f.xy * 3.2;
      vec2 cell = floor(p);
      float near1 = 9.0;
      float near2 = 9.0;
      vec2 pane = cell;
      for (int j = -1; j <= 1; j++) {
        for (int i = -1; i <= 1; i++) {
          vec2 g = cell + vec2(float(i), float(j));
          vec2 o = vec2(hash(vec3(g, f.z)), hash(vec3(g, f.z + 31.0)));
          float dist = distance(p, g + 0.1 + 0.8 * o);
          if (dist < near1) { near2 = near1; near1 = dist; pane = g; }
          else if (dist < near2) { near2 = dist; }
        }
      }
      float h = hash(vec3(pane, f.z + 7.0));
      vec3 glass = h < 0.22 ? ${rgb(0x1c4fa3)} : h < 0.42 ? ${rgb(0xb32d44)} : h < 0.58 ? ${rgb(0xd99a2b)}
                 : h < 0.75 ? ${rgb(0x1f8a6d)} : h < 0.9 ? ${rgb(0x6b3a9c)} : ${rgb(0xcfdde0)};
      // Light moving slowly behind the glass, plus a little texture in each pane.
      float light = 0.35 + 0.65 * noise(d * 1.8 + vec3(0.0, uTime * 0.03, uTime * 0.05));
      glass *= light * (0.9 + 0.2 * noise(d * 26.0));
      float lead = smoothstep(0.045, 0.075, near2 - near1);
      lead *= smoothstep(0.0, 0.012, 1.0 - max(abs(f.x), abs(f.y)));
      return mix(vec3(0.03, 0.03, 0.04), glass, lead);
    `,
  },
  {
    id: 'aurora',
    name: 'Northern Lights',
    swatch: ['#0a1430', '#2fbf86', '#0b2430'],
    floor: 0x0c1c26,
    gridCenter: 0x3fa58c,
    grid: 0x1c4650,
    gridOpacity: 0.34,
    sky: /* glsl */ `
      float y = d.y;
      vec3 col = mix(${rgb(0x0e2c3c)}, ${rgb(0x070b22)}, smoothstep(0.0, 0.6, y));
      col += stars(d, 75.0, 0.98) * smoothstep(0.05, 0.3, y);
      // Curtains: contour lines of slow noise on a flat layer overhead.
      vec2 p = d.xz / (max(y, 0.0) + 0.28);
      for (int i = 0; i < 3; i++) {
        float n = float(i);
        float v = noise(vec3(p * (0.8 + n * 0.35) + n * 17.0, uTime * (0.03 + n * 0.01)));
        float curtain = pow(1.0 - min(1.0, abs(v - 0.5) * 3.2), 5.0);
        float rays = 0.6 + 0.4 * noise(vec3(p * 9.0, uTime * 0.12 + n * 4.0));
        vec3 tint = mix(${rgb(0x37e08f)}, ${rgb(0x8a4be0)}, clamp(y * 1.3 + n * 0.18, 0.0, 1.0));
        col += tint * curtain * rays * 0.62 * smoothstep(0.04, 0.24, y);
      }
      // Snowy hills catching some of the light.
      vec2 az = normalize(d.xz + 1e-5);
      float hill = 0.02 + 0.1 * noise(vec3(az * 3.5, 2.0));
      vec3 snow = mix(${rgb(0x0c1c26)}, ${rgb(0x2c6a6c)}, smoothstep(hill - 0.09, hill, y));
      return mix(snow, col, smoothstep(-0.004, 0.004, y - hill));
    `,
  },
  {
    id: 'marble',
    name: 'Liquid Marble',
    swatch: ['#0d3b45', '#1f7a80', '#d8a94a'],
    floor: 0x0b242b,
    gridCenter: 0xc79a45,
    grid: 0x2c5a60,
    gridOpacity: 0.32,
    sky: /* glsl */ `
      vec3 q = d * 1.5;
      float w = fbm(q + vec3(0.0, uTime * 0.012, 0.0));
      float m = fbm(q * 1.3 + w * 3.4 + vec3(uTime * 0.008));
      vec3 col = mix(${rgb(0x08242e)}, ${rgb(0x1f7f86)}, smoothstep(0.25, 0.65, m));
      col = mix(col, ${rgb(0xcfe3dc)}, smoothstep(0.6, 0.82, m) * 0.7);
      col = mix(col, ${rgb(0x3b1f4d)}, smoothstep(0.55, 0.3, w) * 0.6);
      float vein = 1.0 - smoothstep(0.0, 0.022, abs(m - 0.47));
      return mix(col, ${rgb(0xe0b04e)}, vein * (0.55 + 0.45 * noise(d * 14.0)));
    `,
  },
];

export function findBackdrop(id: string): BackdropDef | null {
  return BACKDROPS.find((b) => b.id === id) ?? null;
}

const VERTEX = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAGMENT_COMMON = /* glsl */ `
  precision highp float;
  uniform float uTime;
  varying vec3 vDir;

  float hash(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
  }
  float noise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = p - i;
    f = f * f * (3.0 - 2.0 * f);
    vec2 e = vec2(0.0, 1.0);
    return mix(
      mix(mix(hash(i), hash(i + e.yxx), f.x), mix(hash(i + e.xyx), hash(i + e.yyx), f.x), f.y),
      mix(mix(hash(i + e.xxy), hash(i + e.yxy), f.x), mix(hash(i + e.xyy), hash(i + e.yyy), f.x), f.y),
      f.z);
  }
  float fbm(vec3 p) {
    return noise(p) * 0.5 + noise(p * 2.03 + 11.0) * 0.27 + noise(p * 4.1 + 23.0) * 0.15 + noise(p * 8.3 + 5.0) * 0.08;
  }
  float stars(vec3 dir, float density, float rarity) {
    vec3 p = dir * density;
    vec3 i = floor(p);
    float h = hash(i + 100.0);
    float dist = distance(p, i + 0.5);
    return h > rarity ? smoothstep(0.32, 0.05, dist) * (0.35 + 0.65 * fract(h * 917.0)) : 0.0;
  }
`;

function skyMaterial(def: BackdropDef, time: { value: number }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: `backdrop-${def.id}`,
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: { uTime: time },
    vertexShader: VERTEX,
    fragmentShader: /* glsl */ `
      ${FRAGMENT_COMMON}
      vec3 sky(vec3 d) { ${def.sky} }
      void main() {
        // The dither hides banding in the dark gradients. Alpha stays 1 for the XR underlay.
        float dither = (hash(vec3(gl_FragCoord.xy, 1.0)) - 0.5) / 255.0;
        gl_FragColor = vec4(clamp(sky(normalize(vDir)) + dither, 0.0, 1.0), 1.0);
      }
    `,
  });
}

export const THUMB_W = 192;
export const THUMB_H = 112;

const GRID_EXTENT = 18;

const GRID_VERT = /* glsl */ `
  varying vec2 vGridXZ;
  void main() {
    vGridXZ = vec2(position.x, -position.y);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const GRID_FRAG = /* glsl */ `
  precision highp float;
  uniform vec3 uColor;
  uniform vec3 uCenterColor;
  uniform float uOpacity;
  uniform float uHalfExtent;
  uniform float uSmooth;
  varying vec2 vGridXZ;
  void main() {
    vec2 deriv = max(fwidth(vGridXZ), vec2(1e-4));
    vec2 grid = abs(fract(vGridXZ - 0.5) - 0.5) / deriv;
    float width = mix(0.75, 1.15, uSmooth);
    float line = 1.0 - min(min(grid.x, grid.y) / width, 1.0);
    vec2 axis = abs(vGridXZ) / deriv;
    float center = 1.0 - min(min(axis.x, axis.y) / width, 1.0);
    float edge = 1.0 - smoothstep(uHalfExtent - 1.5, uHalfExtent, max(abs(vGridXZ.x), abs(vGridXZ.y)));
    float grazing = 1.0 - smoothstep(0.18, 0.65, max(deriv.x, deriv.y));
    float alpha = max(line, center) * uOpacity * edge * mix(1.0, grazing, uSmooth);
    if (alpha < 0.003) discard;
    vec3 col = mix(uColor, uCenterColor, step(0.01, center));
    gl_FragColor = vec4(col, alpha);
    #include <colorspace_fragment>
  }
`;

/** The sky dome, floor and grid, and small pictures of every backdrop for the menus. */
export class Backdrop {
  readonly group = new THREE.Group();
  /** Pictures rendered so far, by backdrop id. */
  readonly thumbnails = new Map<string, HTMLCanvasElement>();

  private readonly time = { value: 0 };
  private readonly materials = new Map<string, THREE.ShaderMaterial>();
  private readonly dome: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  private readonly floor: THREE.Mesh<THREE.CircleGeometry, THREE.MeshStandardMaterial>;
  private readonly grid: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private baker: SkyBaker | null;
  private skyFacePx: number;
  private current: BackdropDef;

  constructor(
    profile: Pick<GraphicsProfile, 'bakeSkies'> & {
      readonly skyFacePx?: number;
      readonly antiAliasing?: 'high' | 'standard' | 'off';
    },
  ) {
    this.current = findBackdrop(DEFAULT_BACKDROP_ID)!;
    this.dome = new THREE.Mesh(new THREE.SphereGeometry(38, 48, 32), this.materialFor(this.current));
    // Drawn after the other solid objects, so its shader only runs where the sky really shows.
    this.dome.renderOrder = LAYERS.sky;
    this.floor = new THREE.Mesh(
      new THREE.CircleGeometry(14, 96),
      new THREE.MeshStandardMaterial({ roughness: 0.92, metalness: 0.08 }),
    );
    this.grid = new THREE.Mesh(
      new THREE.PlaneGeometry(GRID_EXTENT, GRID_EXTENT),
      new THREE.ShaderMaterial({
        name: 'backdrop-grid',
        transparent: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        side: THREE.FrontSide,
        uniforms: {
          uColor: { value: new THREE.Color(this.current.grid) },
          uCenterColor: { value: new THREE.Color(this.current.gridCenter) },
          uOpacity: { value: this.current.gridOpacity },
          uHalfExtent: { value: GRID_EXTENT * 0.5 },
          uSmooth: { value: profile.antiAliasing === 'off' ? 0 : 1 },
        },
        vertexShader: GRID_VERT,
        fragmentShader: GRID_FRAG,
      }),
    );
    this.grid.position.y = 0.004;
    this.grid.rotation.x = -Math.PI / 2;
    this.skyFacePx = profile.skyFacePx ?? SKY_FACE_PX;
    this.baker = profile.bakeSkies ? new SkyBaker(this.dome.geometry, this.skyFacePx) : null;
    this.floor.rotation.x = -Math.PI / 2;
    // Neither moves within the backdrop: only their materials change.
    for (const fixed of [this.dome, this.floor, this.grid]) {
      fixed.matrixAutoUpdate = false;
      fixed.updateMatrix();
    }
    this.group.add(this.dome, this.floor, this.grid);
    this.applyGround();
  }

  setQuality(opts: { bakeSkies: boolean; skyFacePx: number; smoothGrid: boolean }): void {
    this.grid.material.uniforms.uSmooth!.value = opts.smoothGrid ? 1 : 0;
    if (!opts.bakeSkies) {
      if (this.baker) {
        this.baker.dispose();
        this.baker = null;
      }
      this.dome.material = this.materialFor(this.current);
      return;
    }
    if (!this.baker || this.skyFacePx !== opts.skyFacePx) {
      this.baker?.dispose();
      this.skyFacePx = opts.skyFacePx;
      this.baker = new SkyBaker(this.dome.geometry, this.skyFacePx);
      if (!this.current.cheapSky) {
        this.baker.start(this.materialFor(this.current));
      }
    }
  }

  get id(): string {
    return this.current.id;
  }

  /** True when the current sky is rendered from the baked cubemap rather than the live shader. */
  get baked(): boolean {
    return this.baker !== null && this.dome.material === this.baker.material;
  }

  /** Shows a backdrop; false (and no change) when this build does not know it. */
  set(id: string): boolean {
    const def = findBackdrop(id);
    if (!def) return false;
    if (def === this.current) return true;
    this.current = def;
    this.showCurrent();
    return true;
  }

  /** Draws the current sky again after the GPU lost everything it held. */
  restore(): void {
    this.baker?.invalidate();
    this.dome.material = this.materialFor(this.current);
    this.applyGround();
    if (this.baker && !this.current.cheapSky) {
      this.baker.start(this.materialFor(this.current));
    }
  }

  private showCurrent(): void {
    if (this.baker && !this.current.cheapSky) {
      // The old surroundings stay up for the few frames this takes; `update` then switches over.
      this.baker.start(this.materialFor(this.current));
      return;
    }
    this.baker?.cancel();
    this.dome.material = this.materialFor(this.current);
    this.applyGround();
  }

  update(dtSec: number, renderer: THREE.WebGLRenderer, allowBake = true): void {
    this.time.value += dtSec;
    if (allowBake && this.baker?.step(renderer)) {
      this.dome.material = this.baker.material;
      this.applyGround();
    }
  }

  /**
   * Renders one missing thumbnail through the canvas, which the caller then draws over with the
   * real frame. Doing one per frame also compiles every sky shader up front, so changing the
   * backdrop in VR does not hitch. Must not be called while an XR session is presenting.
   */
  renderNextThumbnail(renderer: THREE.WebGLRenderer): boolean {
    if (renderer.getContext().isContextLost()) return false;
    const def = BACKDROPS.find((b) => !this.thumbnails.has(b.id));
    if (!def) return false;
    const thumb = document.createElement('canvas');
    thumb.width = THUMB_W;
    thumb.height = THUMB_H;
    this.thumbnails.set(def.id, thumb);

    const size = renderer.getSize(new THREE.Vector2());
    const ratio = renderer.getPixelRatio();
    const w = Math.min(THUMB_W, renderer.domElement.width);
    const h = Math.min(THUMB_H, renderer.domElement.height);
    if (w === 0 || h === 0) {
      this.thumbnails.delete(def.id);
      return false;
    }
    const scene = new THREE.Scene();
    scene.add(new THREE.Mesh(this.dome.geometry, this.materialFor(def)));
    const camera = new THREE.PerspectiveCamera(70, THUMB_W / THUMB_H, 0.1, 80);
    camera.rotation.x = 0.36;
    renderer.setViewport(0, 0, w / ratio, h / ratio);
    renderer.render(scene, camera);
    thumb
      .getContext('2d')
      ?.drawImage(renderer.domElement, 0, renderer.domElement.height - h, w, h, 0, 0, THUMB_W, THUMB_H);
    renderer.setViewport(0, 0, size.x, size.y);
    return true;
  }

  dispose(): void {
    this.baker?.dispose();
    this.dome.geometry.dispose();
    for (const m of this.materials.values()) m.dispose();
    this.floor.geometry.dispose();
    this.floor.material.dispose();
    this.grid.geometry.dispose();
    this.grid.material.dispose();
  }

  private materialFor(def: BackdropDef): THREE.ShaderMaterial {
    let m = this.materials.get(def.id);
    if (!m) {
      m = skyMaterial(def, this.time);
      this.materials.set(def.id, m);
    }
    return m;
  }

  private applyGround(): void {
    const def = this.current;
    this.floor.material.color.setHex(def.floor);
    const u = this.grid.material.uniforms;
    (u.uColor!.value as THREE.Color).setHex(def.grid);
    (u.uCenterColor!.value as THREE.Color).setHex(def.gridCenter);
    u.uOpacity!.value = def.gridOpacity;
  }
}
