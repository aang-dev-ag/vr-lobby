/**
 * What the comfort settings draw: the vignette and blink around the player's eyes, and the arc and ring
 * that show where a teleport goes.
 */
import * as THREE from 'three';
import { LAYERS } from '../ui/layers.ts';

type Point = [number, number, number];

const ARC_SPEED = 6;
const ARC_GRAVITY = 9.8;
const ARC_STEP_SEC = 0.04;
const ARC_MAX_STEPS = 40;

/**
 * The curve something thrown from `origin` along `direction` (unit length) follows down to the floor at
 * height 0, as points ending on it; null when it does not get there.
 */
export function teleportArc(origin: Readonly<Point>, direction: Readonly<Point>): Point[] | null {
  const points: Point[] = [[origin[0], origin[1], origin[2]]];
  if (origin[1] <= 0) return null;
  for (let i = 1; i <= ARC_MAX_STEPS; i++) {
    const t = i * ARC_STEP_SEC;
    const next: Point = [
      origin[0] + direction[0] * ARC_SPEED * t,
      origin[1] + direction[1] * ARC_SPEED * t - (ARC_GRAVITY / 2) * t * t,
      origin[2] + direction[2] * ARC_SPEED * t,
    ];
    if (next[1] > 0) {
      points.push(next);
      continue;
    }
    const last = points[points.length - 1];
    const f = last[1] / (last[1] - next[1]);
    points.push([last[0] + (next[0] - last[0]) * f, 0, last[2] + (next[2] - last[2]) * f]);
    return points;
  }
  return null;
}

/** How long a blink takes to clear. */
const BLINK_SEC = 0.18;
/** The vignette takes about this long to come and go. */
const VIGNETTE_FADE_SEC = 0.15;
const ARC_POINTS = 42;

export class ComfortFx {
  /** Goes where the head is, in the rig's frame. */
  readonly veil: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  /** In world space. */
  readonly aim = new THREE.Group();
  private readonly line: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  private readonly ring: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
  private vignette = 0;
  private blink = 0;

  constructor() {
    const material = new THREE.ShaderMaterial({
      uniforms: { vignette: { value: 0 }, blink: { value: 0 } },
      vertexShader: `
        varying vec3 dir;
        void main() {
          dir = position;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      // Clear around where the head points (-z), black from about 50 degrees out.
      fragmentShader: `
        uniform float vignette;
        uniform float blink;
        varying vec3 dir;
        void main() {
          float angle = acos(clamp(-normalize(dir).z, -1.0, 1.0));
          float edge = smoothstep(0.55, 0.95, angle) * vignette;
          gl_FragColor = vec4(0.0, 0.0, 0.0, max(edge, blink));
        }`,
      side: THREE.BackSide,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    this.veil = new THREE.Mesh(new THREE.SphereGeometry(0.3, 32, 24), material);
    this.veil.renderOrder = LAYERS.veil;
    this.veil.frustumCulled = false;
    this.veil.visible = false;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * ARC_POINTS), 3));
    this.line = new THREE.Line(geometry, new THREE.LineBasicMaterial({ color: 0x34d399 }));
    this.line.frustumCulled = false;
    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(0.17, 0.22, 40).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x34d399, transparent: true, depthWrite: false }),
    );
    this.aim.add(this.line, this.ring);
    this.aim.visible = false;
  }

  /** Shows the arc from a hand; where it lands on the floor, or null when it does not. */
  showAim(origin: THREE.Vector3, direction: THREE.Vector3): THREE.Vector3 | null {
    const points = teleportArc([origin.x, origin.y, origin.z], [direction.x, direction.y, direction.z]);
    this.aim.visible = points !== null;
    if (!points) return null;
    const attr = this.line.geometry.getAttribute('position') as THREE.BufferAttribute;
    points.forEach((p, i) => attr.setXYZ(i, p[0], p[1], p[2]));
    attr.needsUpdate = true;
    this.line.geometry.setDrawRange(0, points.length);
    const end = points[points.length - 1];
    this.ring.position.set(end[0], 0.01, end[2]);
    return this.ring.position;
  }

  hideAim(): void {
    this.aim.visible = false;
  }

  /** Goes black at once and clears again. */
  blinkNow(): void {
    this.blink = 1;
  }

  /** `strength` is how dark the edges are wanted now: 0 while the player is not being moved. */
  update(dtSec: number, strength: number): void {
    const step = dtSec / VIGNETTE_FADE_SEC;
    this.vignette += Math.max(-step, Math.min(step, strength - this.vignette));
    const { uniforms } = this.veil.material;
    uniforms.vignette.value = this.vignette;
    uniforms.blink.value = this.blink;
    this.veil.visible = this.vignette > 0 || this.blink > 0;
    // Lowered after it was drawn once at full.
    this.blink = Math.max(0, this.blink - dtSec / BLINK_SEC);
  }

  /** Nothing showing, at once. */
  clear(): void {
    this.vignette = 0;
    this.blink = 0;
    this.veil.visible = false;
    this.aim.visible = false;
  }

  dispose(): void {
    this.veil.geometry.dispose();
    this.veil.material.dispose();
    this.line.geometry.dispose();
    this.line.material.dispose();
    this.ring.geometry.dispose();
    this.ring.material.dispose();
  }
}
