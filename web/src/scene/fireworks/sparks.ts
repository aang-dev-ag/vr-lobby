import * as THREE from 'three';
import { LAYERS } from '../../ui/layers.ts';
import type { SparkSink } from './shells.ts';

/** Numbers per spark: where it starts (3), its first speed (3), birth, life, drag, gravity, first colour and size (4), last colour and twinkle (4). */
export const STRIDE = 18;

/**
 * How many sparks there can be at once. A spark is written once, when its shell is fired, and the GPU works out
 * where it is from then on, so the page does nothing per spark and frame. The oldest are written over; the show
 * (program.test.ts) never fires more than this within the time a spark can still be seen.
 */
export const POOL = 65536;

const VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uViewportPx;
  attribute vec3 aVel;
  attribute vec4 aLife;
  attribute vec4 aFirst;
  attribute vec4 aLast;
  varying vec3 vColor;
  // A spark's size is the width of its glow in metres; the part that reads as the spark is about a third of it.
  const float SIZE = 1.9;

  void main() {
    float age = uTime - aLife.x;
    float life = aLife.y;
    if (life <= 0.0 || age < 0.0 || age > life) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      gl_PointSize = 0.0;
      vColor = vec3(0.0);
      return;
    }
    // Drag slows it and gravity pulls it, solved for the age: nothing is stepped.
    float k = aLife.z;
    vec3 fall = vec3(0.0, -9.81 * aLife.w, 0.0) / k;
    vec3 p = position + fall * age + (aVel - fall) * (1.0 - exp(-k * age)) / k;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    // Farther than the camera sees: drawn at the far end, behind all of the room and over the sky.
    gl_Position.z = gl_Position.w * 0.9995;

    float f = age / life;
    float glow = 1.0 - f * f * f;
    if (aLast.w > 0.0) {
      float own = fract(sin(float(gl_VertexID) * 12.9898) * 43758.5453);
      glow *= step(0.55, fract(uTime * aLast.w + own));
    }
    float px = aFirst.w * SIZE * projectionMatrix[1][1] * uViewportPx * 0.5 / max(1.0, -mv.z);
    // Smaller than a pixel and a half it would flicker: it is dimmed instead.
    glow *= min(1.0, px / 1.5);
    gl_PointSize = clamp(px, 1.5, 96.0);
    vColor = mix(aFirst.rgb, aLast.rgb, smoothstep(0.2, 0.8, f)) * glow;
  }
`;

const FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = dot(c, c) * 4.0;
    if (d > 1.0) discard;
    // A wide soft glow in the spark's colour, and a small core that burns towards white.
    float halo = exp(-d * 5.0) - 0.0067;
    float core = exp(-d * 45.0);
    float light = max(vColor.r, max(vColor.g, vColor.b));
    gl_FragColor = vec4(vColor * halo * 1.15 + vec3(core * light * 0.55), 1.0);
  }
`;

/** Every spark of the show, as one set of points: one draw call, no texture. */
export class SparkPool implements SparkSink {
  readonly points: THREE.Points;
  private readonly data = new Float32Array(POOL * STRIDE);
  private readonly buffer: THREE.InterleavedBuffer;
  private readonly material: THREE.ShaderMaterial;
  private next = 0;
  private pending = 0;

  constructor() {
    this.buffer = new THREE.InterleavedBuffer(this.data, STRIDE);
    this.buffer.setUsage(THREE.DynamicDrawUsage);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.InterleavedBufferAttribute(this.buffer, 3, 0));
    geometry.setAttribute('aVel', new THREE.InterleavedBufferAttribute(this.buffer, 3, 3));
    geometry.setAttribute('aLife', new THREE.InterleavedBufferAttribute(this.buffer, 4, 6));
    geometry.setAttribute('aFirst', new THREE.InterleavedBufferAttribute(this.buffer, 4, 10));
    geometry.setAttribute('aLast', new THREE.InterleavedBufferAttribute(this.buffer, 4, 14));
    this.material = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uViewportPx: { value: 1080 } },
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      transparent: true,
      depthWrite: false,
      // Light adds up, and the picture's alpha stays as it was.
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
      toneMapped: false,
    });
    this.points = new THREE.Points(geometry, this.material);
    this.points.name = 'fireworks';
    this.points.frustumCulled = false;
    this.points.renderOrder = LAYERS.skyShow;
    const size = new THREE.Vector2();
    this.points.onBeforeRender = (renderer, _scene, camera) => {
      // Each eye of a headset has its own picture, and its height is what a spark's size is measured against.
      const eye = (camera as THREE.Camera & { viewport?: THREE.Vector4 }).viewport;
      const height = eye ? eye.w : renderer.getDrawingBufferSize(size).y;
      if (this.material.uniforms.uViewportPx!.value !== height) {
        this.material.uniforms.uViewportPx!.value = height;
        this.material.uniformsNeedUpdate = true;
      }
    };
  }

  put(
    x: number, y: number, z: number,
    vx: number, vy: number, vz: number,
    birth: number, life: number, drag: number, gravity: number,
    size: number, r: number, g: number, b: number,
    r2: number, g2: number, b2: number, twinkle: number,
  ): void {
    const d = this.data;
    let i = this.next * STRIDE;
    d[i++] = x; d[i++] = y; d[i++] = z;
    d[i++] = vx; d[i++] = vy; d[i++] = vz;
    d[i++] = birth; d[i++] = life; d[i++] = drag; d[i++] = gravity;
    d[i++] = r; d[i++] = g; d[i++] = b; d[i++] = size;
    d[i++] = r2; d[i++] = g2; d[i++] = b2; d[i] = twinkle;
    this.next = (this.next + 1) % POOL;
    this.pending += 1;
  }

  /** Sends what was written since the last time to the GPU, and only that. */
  flush(): void {
    if (this.pending === 0) return;
    if (this.pending >= POOL) {
      this.buffer.addUpdateRange(0, POOL * STRIDE);
    } else {
      const start = (this.next - this.pending + POOL) % POOL;
      const first = Math.min(this.pending, POOL - start);
      this.buffer.addUpdateRange(start * STRIDE, first * STRIDE);
      if (first < this.pending) this.buffer.addUpdateRange(0, (this.pending - first) * STRIDE);
    }
    this.buffer.needsUpdate = true;
    this.pending = 0;
  }

  /** The show's clock, in seconds from its start. */
  setTime(sec: number): void {
    this.material.uniforms.uTime!.value = sec;
  }

  /** Takes every spark away. */
  clear(): void {
    this.data.fill(0);
    this.next = 0;
    this.pending = POOL;
    this.flush();
  }

  dispose(): void {
    this.points.geometry.dispose();
    this.material.dispose();
  }
}
