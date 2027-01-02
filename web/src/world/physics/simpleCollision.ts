/**
 * Where two bodies of the simple solver (simpleBackend.ts) touch: spheres exactly, everything else as its oriented
 * bounding box. `collide` and `collideFloor` write the normal (a to b) and the contact points into `hit` and
 * `hitPoints`, which the next call uses again.
 */
import type { SimBody } from './simpleBody.ts';

export const MAX_POINTS = 8;

export const hit = { nx: 0, ny: 0, nz: 0, count: 0 };
/** x, y, z, gap per point. */
export const hitPoints = new Float64Array(MAX_POINTS * 4);

function addHit(x: number, y: number, z: number, gap: number): void {
  if (hit.count >= MAX_POINTS) return;
  const o = hit.count++ * 4;
  hitPoints[o] = x;
  hitPoints[o + 1] = y;
  hitPoints[o + 2] = z;
  hitPoints[o + 3] = gap;
}

function setNormal(x: number, y: number, z: number): void {
  hit.nx = x;
  hit.ny = y;
  hit.nz = z;
}

function collideSpheres(a: SimBody, b: SimBody, margin: number): void {
  const dx = b.px - a.px;
  const dy = b.py - a.py;
  const dz = b.pz - a.pz;
  const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const gap = dist - a.radius - b.radius;
  if (gap > margin) return;
  if (dist > 1e-9) setNormal(dx / dist, dy / dist, dz / dist);
  else setNormal(0, 1, 0);
  const at = a.radius + gap / 2;
  addHit(a.px + hit.nx * at, a.py + hit.ny * at, a.pz + hit.nz * at, gap);
}

/** `box` is a, `ball` is b. */
function collideBoxSphere(box: SimBody, ball: SimBody, margin: number): void {
  const m = box.axes;
  const dx = ball.px - box.px;
  const dy = ball.py - box.py;
  const dz = ball.pz - box.pz;
  const lx = dx * m[0] + dy * m[1] + dz * m[2];
  const ly = dx * m[3] + dy * m[4] + dz * m[5];
  const lz = dx * m[6] + dy * m[7] + dz * m[8];
  const cx = Math.max(-box.hx, Math.min(box.hx, lx));
  const cy = Math.max(-box.hy, Math.min(box.hy, ly));
  const cz = Math.max(-box.hz, Math.min(box.hz, lz));
  let nx = lx - cx;
  let ny = ly - cy;
  let nz = lz - cz;
  let dist = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (dist > ball.radius + margin) return;
  if (dist > 1e-9) {
    nx /= dist;
    ny /= dist;
    nz /= dist;
  } else {
    // The centre is inside: out through the nearest face.
    const ex = box.hx - Math.abs(lx);
    const ey = box.hy - Math.abs(ly);
    const ez = box.hz - Math.abs(lz);
    nx = ny = nz = 0;
    if (ex <= ey && ex <= ez) nx = lx < 0 ? -1 : 1;
    else if (ey <= ez) ny = ly < 0 ? -1 : 1;
    else nz = lz < 0 ? -1 : 1;
    dist = -Math.min(ex, ey, ez);
  }
  const wx = nx * m[0] + ny * m[3] + nz * m[6];
  const wy = nx * m[1] + ny * m[4] + nz * m[7];
  const wz = nx * m[2] + ny * m[5] + nz * m[8];
  setNormal(wx, wy, wz);
  const gap = dist - ball.radius;
  const at = ball.radius + gap / 2;
  addHit(ball.px - wx * at, ball.py - wy * at, ball.pz - wz * at, gap);
}

const polyA = new Float64Array(16 * 3);
const polyB = new Float64Array(16 * 3);

/** Keeps the part of `src` where `p·n <= limit`. Returns the new vertex count. */
function clipPolygon(
  src: Float64Array,
  count: number,
  dst: Float64Array,
  nx: number,
  ny: number,
  nz: number,
  limit: number,
): number {
  let out = 0;
  for (let i = 0; i < count; i++) {
    const p = i * 3;
    const q = ((i + 1) % count) * 3;
    const dp = src[p] * nx + src[p + 1] * ny + src[p + 2] * nz - limit;
    const dq = src[q] * nx + src[q + 1] * ny + src[q + 2] * nz - limit;
    if (dp <= 0) {
      dst[out * 3] = src[p];
      dst[out * 3 + 1] = src[p + 1];
      dst[out * 3 + 2] = src[p + 2];
      out++;
    }
    if ((dp < 0 && dq > 0) || (dp > 0 && dq < 0)) {
      const t = dp / (dp - dq);
      dst[out * 3] = src[p] + t * (src[q] - src[p]);
      dst[out * 3 + 1] = src[p + 1] + t * (src[q + 1] - src[p + 1]);
      dst[out * 3 + 2] = src[p + 2] + t * (src[q + 2] - src[p + 2]);
      out++;
    }
  }
  return out;
}

function halfOf(body: SimBody, axis: number): number {
  return axis === 0 ? body.hx : axis === 1 ? body.hy : body.hz;
}

/** Separating-axis test over the 6 face normals and 9 edge pairs, then the touching area. */
function collideBoxes(a: SimBody, b: SimBody, margin: number): void {
  const ma = a.axes;
  const mb = b.axes;
  const dx = b.px - a.px;
  const dy = b.py - a.py;
  const dz = b.pz - a.pz;

  let faceGap = -Infinity;
  let faceAxis = 0;
  for (let k = 0; k < 6; k++) {
    const own = k < 3 ? ma : mb;
    const other = k < 3 ? b : a;
    const om = other.axes;
    const i = (k % 3) * 3;
    const nx = own[i];
    const ny = own[i + 1];
    const nz = own[i + 2];
    const reach =
      other.hx * Math.abs(nx * om[0] + ny * om[1] + nz * om[2]) +
      other.hy * Math.abs(nx * om[3] + ny * om[4] + nz * om[5]) +
      other.hz * Math.abs(nx * om[6] + ny * om[7] + nz * om[8]);
    const gap = Math.abs(dx * nx + dy * ny + dz * nz) - halfOf(k < 3 ? a : b, k % 3) - reach;
    if (gap > margin) return;
    // The small preference for earlier axes keeps the choice from flickering between equals.
    if (gap > faceGap + 0.0005) {
      faceGap = gap;
      faceAxis = k;
    }
  }

  let edgeGap = -Infinity;
  let edgeI = 0;
  let edgeJ = 0;
  let ex = 0;
  let ey = 0;
  let ez = 0;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const p = i * 3;
      const q = j * 3;
      let nx = ma[p + 1] * mb[q + 2] - ma[p + 2] * mb[q + 1];
      let ny = ma[p + 2] * mb[q] - ma[p] * mb[q + 2];
      let nz = ma[p] * mb[q + 1] - ma[p + 1] * mb[q];
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (len < 0.05) continue; // Nearly parallel edges: a face axis covers it.
      nx /= len;
      ny /= len;
      nz /= len;
      const along = dx * nx + dy * ny + dz * nz;
      const reach =
        a.hx * Math.abs(nx * ma[0] + ny * ma[1] + nz * ma[2]) +
        a.hy * Math.abs(nx * ma[3] + ny * ma[4] + nz * ma[5]) +
        a.hz * Math.abs(nx * ma[6] + ny * ma[7] + nz * ma[8]) +
        b.hx * Math.abs(nx * mb[0] + ny * mb[1] + nz * mb[2]) +
        b.hy * Math.abs(nx * mb[3] + ny * mb[4] + nz * mb[5]) +
        b.hz * Math.abs(nx * mb[6] + ny * mb[7] + nz * mb[8]);
      const gap = Math.abs(along) - reach;
      if (gap > margin) return;
      if (gap > edgeGap) {
        edgeGap = gap;
        edgeI = i;
        edgeJ = j;
        const s = along < 0 ? -1 : 1;
        ex = nx * s;
        ey = ny * s;
        ez = nz * s;
      }
    }
  }

  if (edgeGap > faceGap + 0.002) {
    collideEdges(a, b, edgeI, edgeJ, ex, ey, ez, edgeGap);
    return;
  }

  // Face contact: clip the other box's nearest face to the sides of this one.
  const refIsA = faceAxis < 3;
  const ref = refIsA ? a : b;
  const inc = refIsA ? b : a;
  const rm = ref.axes;
  const im = inc.axes;
  const axis = faceAxis % 3;
  let nx = rm[axis * 3];
  let ny = rm[axis * 3 + 1];
  let nz = rm[axis * 3 + 2];
  const towards = (refIsA ? 1 : -1) * (dx * nx + dy * ny + dz * nz);
  if (towards < 0) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
  }
  let incAxis = 0;
  let incDot = 0;
  for (let k = 0; k < 3; k++) {
    const d = nx * im[k * 3] + ny * im[k * 3 + 1] + nz * im[k * 3 + 2];
    if (Math.abs(d) > Math.abs(incDot)) {
      incDot = d;
      incAxis = k;
    }
  }
  const side = incDot > 0 ? -1 : 1;
  const u = (incAxis + 1) % 3;
  const v = (incAxis + 2) % 3;
  const hu = halfOf(inc, u);
  const hv = halfOf(inc, v);
  const hw = halfOf(inc, incAxis) * side;
  for (let k = 0; k < 4; k++) {
    const su = k === 0 || k === 3 ? hu : -hu;
    const sv = k < 2 ? hv : -hv;
    for (let c = 0; c < 3; c++) {
      const centre = c === 0 ? inc.px : c === 1 ? inc.py : inc.pz;
      polyA[k * 3 + c] = centre + hw * im[incAxis * 3 + c] + su * im[u * 3 + c] + sv * im[v * 3 + c];
    }
  }
  let count = 4;
  let src = polyA;
  let dst = polyB;
  for (let k = 1; k <= 2 && count > 0; k++) {
    const s = (axis + k) % 3;
    const h = halfOf(ref, s);
    const sx = rm[s * 3];
    const sy = rm[s * 3 + 1];
    const sz = rm[s * 3 + 2];
    const mid = ref.px * sx + ref.py * sy + ref.pz * sz;
    count = clipPolygon(src, count, dst, sx, sy, sz, mid + h);
    [src, dst] = src === polyA ? [polyB, polyA] : [polyA, polyB];
    count = clipPolygon(src, count, dst, -sx, -sy, -sz, h - mid);
    [src, dst] = src === polyA ? [polyB, polyA] : [polyA, polyB];
  }
  const face = ref.px * nx + ref.py * ny + ref.pz * nz + halfOf(ref, axis);
  const flip = refIsA ? 1 : -1;
  setNormal(nx * flip, ny * flip, nz * flip);
  for (let k = 0; k < count; k++) {
    const x = src[k * 3];
    const y = src[k * 3 + 1];
    const z = src[k * 3 + 2];
    const gap = x * nx + y * ny + z * nz - face;
    if (gap <= margin) addHit(x - (nx * gap) / 2, y - (ny * gap) / 2, z - (nz * gap) / 2, gap);
  }
}

/** The nearest points of the two crossing edges. (nx, ny, nz) points from a to b. */
function collideEdges(
  a: SimBody,
  b: SimBody,
  i: number,
  j: number,
  nx: number,
  ny: number,
  nz: number,
  gap: number,
): void {
  const ma = a.axes;
  const mb = b.axes;
  let ax = a.px;
  let ay = a.py;
  let az = a.pz;
  let bx = b.px;
  let by = b.py;
  let bz = b.pz;
  for (let k = 0; k < 3; k++) {
    const o = k * 3;
    if (k !== i) {
      const h = halfOf(a, k) * (nx * ma[o] + ny * ma[o + 1] + nz * ma[o + 2] >= 0 ? 1 : -1);
      ax += h * ma[o];
      ay += h * ma[o + 1];
      az += h * ma[o + 2];
    }
    if (k !== j) {
      const h = halfOf(b, k) * (nx * mb[o] + ny * mb[o + 1] + nz * mb[o + 2] >= 0 ? -1 : 1);
      bx += h * mb[o];
      by += h * mb[o + 1];
      bz += h * mb[o + 2];
    }
  }
  const ux = ma[i * 3];
  const uy = ma[i * 3 + 1];
  const uz = ma[i * 3 + 2];
  const vx = mb[j * 3];
  const vy = mb[j * 3 + 1];
  const vz = mb[j * 3 + 2];
  const wx = bx - ax;
  const wy = by - ay;
  const wz = bz - az;
  const uv = ux * vx + uy * vy + uz * vz;
  const wu = wx * ux + wy * uy + wz * uz;
  const wv = wx * vx + wy * vy + wz * vz;
  const denom = 1 - uv * uv;
  const s = denom > 1e-6 ? (wu - uv * wv) / denom : 0;
  const t = denom > 1e-6 ? (uv * wu - wv) / denom : 0;
  setNormal(nx, ny, nz);
  addHit(
    (ax + s * ux + bx + t * vx) / 2,
    (ay + s * uy + by + t * vy) / 2,
    (az + s * uz + bz + t * vz) / 2,
    gap,
  );
}

export function collide(a: SimBody, b: SimBody, margin: number): void {
  hit.count = 0;
  if (a.sphere) {
    if (b.sphere) {
      collideSpheres(a, b, margin);
    } else {
      collideBoxSphere(b, a, margin);
      setNormal(-hit.nx, -hit.ny, -hit.nz);
    }
  } else if (b.sphere) {
    collideBoxSphere(a, b, margin);
  } else {
    collideBoxes(a, b, margin);
  }
}

export function collideFloor(b: SimBody, margin: number): void {
  hit.count = 0;
  setNormal(0, 1, 0);
  if (b.sphere) {
    const gap = b.py - b.radius;
    if (gap <= margin) addHit(b.px, gap / 2, b.pz, gap);
    return;
  }
  const m = b.axes;
  for (let k = 0; k < 8; k++) {
    const x = k & 1 ? b.hx : -b.hx;
    const y = k & 2 ? b.hy : -b.hy;
    const z = k & 4 ? b.hz : -b.hz;
    const gap = b.py + x * m[1] + y * m[4] + z * m[7];
    if (gap > margin) continue;
    addHit(b.px + x * m[0] + y * m[3] + z * m[6], gap / 2, b.pz + x * m[2] + y * m[5] + z * m[8], gap);
  }
}
