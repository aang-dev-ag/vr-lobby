/**
 * Plain-number geometry of the world's primitives, shared by the simple solver, the view's ray
 * picking and hand reach. No three.js. Spheres are exact; every other shape is treated as its
 * oriented bounding box, which is close enough to point at or to reach for.
 */
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import type { WorldShape } from './types.ts';

/** Half extents of the shape's bounding box in its own frame, scale applied. */
export function shapeHalfExtents(shape: WorldShape, scale: number, out: Vec3Tuple): Vec3Tuple {
  const [a = 0.1, b = a, c = a] = shape.size;
  switch (shape.kind) {
    case 'box':
      out[0] = (a / 2) * scale;
      out[1] = (b / 2) * scale;
      out[2] = (c / 2) * scale;
      break;
    case 'sphere':
      out[0] = out[1] = out[2] = a * scale;
      break;
    case 'cylinder':
    case 'cone':
      out[0] = out[2] = a * scale;
      out[1] = (b / 2) * scale;
      break;
    case 'capsule':
      out[0] = out[2] = a * scale;
      out[1] = Math.max(a, b / 2) * scale;
      break;
    case 'torus':
      out[0] = out[2] = (a + b) * scale;
      out[1] = b * scale;
      break;
  }
  return out;
}

/** Radius of a sphere around the origin that contains the shape. */
export function shapeBoundingRadius(shape: WorldShape, scale: number): number {
  const half = shapeHalfExtents(shape, scale, scratchHalf);
  return shape.kind === 'sphere' ? half[0] : Math.hypot(half[0], half[1], half[2]);
}

/** Rotates `v` by the inverse of unit quaternion `q`. `out` may be `v`. */
export function unrotate(q: Readonly<QuatTuple>, v: Readonly<Vec3Tuple>, out: Vec3Tuple): Vec3Tuple {
  return rotateBy(-q[0], -q[1], -q[2], q[3], v, out);
}

/** Rotates `v` by unit quaternion `q`. `out` may be `v`. */
export function rotate(q: Readonly<QuatTuple>, v: Readonly<Vec3Tuple>, out: Vec3Tuple): Vec3Tuple {
  return rotateBy(q[0], q[1], q[2], q[3], v, out);
}

function rotateBy(x: number, y: number, z: number, w: number, v: Readonly<Vec3Tuple>, out: Vec3Tuple): Vec3Tuple {
  const [vx, vy, vz] = v;
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  out[0] = vx + w * tx + (y * tz - z * ty);
  out[1] = vy + w * ty + (z * tx - x * tz);
  out[2] = vz + w * tz + (x * ty - y * tx);
  return out;
}

const scratchHalf: Vec3Tuple = [0, 0, 0];
const scratchA: Vec3Tuple = [0, 0, 0];
const scratchB: Vec3Tuple = [0, 0, 0];

/** Distance from a point to the shape's surface; 0 or less inside it. */
export function distanceToShape(
  point: Readonly<Vec3Tuple>,
  shape: WorldShape,
  scale: number,
  pos: Readonly<Vec3Tuple>,
  rot: Readonly<QuatTuple>,
): number {
  scratchA[0] = point[0] - pos[0];
  scratchA[1] = point[1] - pos[1];
  scratchA[2] = point[2] - pos[2];
  const half = shapeHalfExtents(shape, scale, scratchHalf);
  if (shape.kind === 'sphere') return Math.hypot(scratchA[0], scratchA[1], scratchA[2]) - half[0];
  const p = unrotate(rot, scratchA, scratchA);
  const dx = Math.abs(p[0]) - half[0];
  const dy = Math.abs(p[1]) - half[1];
  const dz = Math.abs(p[2]) - half[2];
  const inside = Math.max(dx, dy, dz);
  return inside <= 0 ? inside : Math.hypot(Math.max(dx, 0), Math.max(dy, 0), Math.max(dz, 0));
}

/**
 * Distance along the unit ray to the shape, or -1 when it misses. A ray that starts inside hits at
 * 0. `minHalf` fattens thin shapes to at least that half extent, so small things can be aimed at.
 */
export function rayToShape(
  origin: Readonly<Vec3Tuple>,
  direction: Readonly<Vec3Tuple>,
  shape: WorldShape,
  scale: number,
  pos: Readonly<Vec3Tuple>,
  rot: Readonly<QuatTuple>,
  minHalf = 0,
): number {
  const o = scratchA;
  o[0] = origin[0] - pos[0];
  o[1] = origin[1] - pos[1];
  o[2] = origin[2] - pos[2];
  const half = shapeHalfExtents(shape, scale, scratchHalf);
  if (shape.kind === 'sphere') {
    const r = Math.max(half[0], minHalf);
    const along = -(o[0] * direction[0] + o[1] * direction[1] + o[2] * direction[2]);
    const distSq = o[0] * o[0] + o[1] * o[1] + o[2] * o[2];
    if (distSq <= r * r) return 0;
    const missSq = distSq - along * along;
    if (along <= 0 || missSq > r * r) return -1;
    return along - Math.sqrt(r * r - missSq);
  }
  unrotate(rot, o, o);
  const d = unrotate(rot, direction, scratchB);
  let near = 0;
  let far = Infinity;
  for (let i = 0; i < 3; i++) {
    const h = Math.max(half[i], minHalf);
    if (Math.abs(d[i]) < 1e-9) {
      if (Math.abs(o[i]) > h) return -1;
      continue;
    }
    const t1 = (-h - o[i]) / d[i];
    const t2 = (h - o[i]) / d[i];
    near = Math.max(near, Math.min(t1, t2));
    far = Math.min(far, Math.max(t1, t2));
    if (near > far) return -1;
  }
  return near;
}

/**
 * True when `point` lies inside `shape` (with optional outward `margin` in metres for hysteresis).
 * Uses exact geometry for all six shape kinds and allocates nothing.
 */
export function pointInShape(
  point: Readonly<Vec3Tuple>,
  shape: WorldShape,
  scale: number,
  pos: Readonly<Vec3Tuple>,
  rot: Readonly<QuatTuple>,
  margin = 0,
): boolean {
  const [a = 0.1, b = a, c = a] = shape.size;
  scratchA[0] = point[0] - pos[0];
  scratchA[1] = point[1] - pos[1];
  scratchA[2] = point[2] - pos[2];
  if (shape.kind === 'sphere') {
    const r = a * scale + margin;
    return r >= 0 && scratchA[0] * scratchA[0] + scratchA[1] * scratchA[1] + scratchA[2] * scratchA[2] <= r * r;
  }
  const p = unrotate(rot, scratchA, scratchA);
  switch (shape.kind) {
    case 'box': {
      const hx = (a / 2) * scale + margin;
      const hy = (b / 2) * scale + margin;
      const hz = (c / 2) * scale + margin;
      return hx >= 0 && hy >= 0 && hz >= 0 && Math.abs(p[0]) <= hx && Math.abs(p[1]) <= hy && Math.abs(p[2]) <= hz;
    }
    case 'cylinder': {
      const r = a * scale + margin;
      const hy = (b / 2) * scale + margin;
      return r >= 0 && hy >= 0 && Math.abs(p[1]) <= hy && p[0] * p[0] + p[2] * p[2] <= r * r;
    }
    case 'capsule': {
      const r = a * scale + margin;
      if (r < 0) return false;
      const halfSeg = Math.max(0, b / 2 - a) * scale;
      const cy = Math.max(-halfSeg, Math.min(halfSeg, p[1]));
      const dy = p[1] - cy;
      return p[0] * p[0] + dy * dy + p[2] * p[2] <= r * r;
    }
    case 'cone': {
      const halfH = (b / 2) * scale;
      if (halfH <= 0 || Math.abs(p[1]) > halfH + margin) return false;
      const t = Math.max(0, Math.min(1, (halfH - p[1]) / (2 * halfH)));
      const r = a * scale * t + margin;
      return r >= 0 && p[0] * p[0] + p[2] * p[2] <= r * r;
    }
    case 'torus': {
      const maj = a * scale;
      const tube = b * scale + margin;
      if (tube < 0) return false;
      const radial = Math.hypot(p[0], p[2]) - maj;
      return radial * radial + p[1] * p[1] <= tube * tube;
    }
  }
}

/** Enclosed volume of `shape` in cubic metres, with `scale` applied. */
export function shapeVolume(shape: WorldShape, scale: number): number {
  const [a = 0.1, b = a, c = a] = shape.size;
  const s = Math.max(0, scale);
  switch (shape.kind) {
    case 'box':
      return a * b * c * s * s * s;
    case 'sphere': {
      const r = a * s;
      return (4 / 3) * Math.PI * r * r * r;
    }
    case 'cylinder': {
      const r = a * s;
      return Math.PI * r * r * (b * s);
    }
    case 'capsule': {
      const r = a * s;
      const seg = Math.max(0, b - 2 * a) * s;
      return Math.PI * r * r * seg + (4 / 3) * Math.PI * r * r * r;
    }
    case 'cone': {
      const r = a * s;
      return (1 / 3) * Math.PI * r * r * (b * s);
    }
    case 'torus': {
      const maj = a * s;
      const tube = b * s;
      return 2 * Math.PI * Math.PI * maj * tube * tube;
    }
  }
}
