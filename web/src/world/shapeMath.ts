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
