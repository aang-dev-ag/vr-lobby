/**
 * The default physics: a small rigid-body solver with no dependencies, for a ball, some blocks and
 * a floor. It costs next to nothing to load and is cheap enough for a headset; a room that needs
 * joints or tall stacks asks for `rapier` instead.
 *
 * What it does: spheres (exact) and oriented boxes, gravity, damping, bounce, friction that makes
 * balls roll, sleeping, sensors, and an optional floor that is solid all the way down. Every
 * shape that is not a sphere collides as its oriented bounding box: cylinders, capsules and cones
 * therefore stand and tumble but do not roll, a cone's tip is as wide as its base, and a torus has
 * no hole.
 *
 * How: fixed 1/120 s substeps. Each one finds contacts, including those a body would only reach
 * within the substep (so fast bodies stop at a thin wall instead of passing through), solves
 * impulses iteratively starting from the last substep's answer, moves the bodies, then solves
 * once more without the push that separates overlaps, so that push never turns into speed.
 * Restitution uses the speed from before the substep's gravity, which can lose a little energy
 * but never adds any. When two bodies touch, the bouncier one decides the bounce and the more
 * slippery one the friction; the floor leaves both to the body.
 *
 * `params`: `iterations` (1..32, default 8) and `rolling_resistance` (0..1, default 0.02; it is what
 * brings a rolling ball to rest).
 */
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import { shapeHalfExtents } from '../shapeMath.ts';
import type { BodyPose, PhysicsBackend, PhysicsConfig, PhysicsContact, WorldBody, WorldShape } from '../types.ts';

export const SIMPLE_SUBSTEP_SEC = 1 / 120;
const H = SIMPLE_SUBSTEP_SEC;
/** Simulated time beyond this many substeps in one call is dropped, not caught up on. */
const MAX_SUBSTEPS = 16;
const RELAX_ITERATIONS = 2;
/** Overlap that is left alone, so resting bodies keep touching. */
const SLOP_M = 0.001;
/** Share of the remaining overlap removed per substep, and the fastest it is pushed out. */
const PUSH_FACTOR = 0.2;
const MAX_PUSH_MPS = 2;
/** Contacts are looked for this much further than the bodies can move in a substep. */
const CONTACT_MARGIN_M = 0.004;
/** Impacts slower than this do not bounce. */
const BOUNCE_MIN_MPS = 0.2;
const SLEEP_LINEAR_MPS = 0.03;
const SLEEP_ANGULAR_RPS = 0.15;
const SLEEP_AFTER_SEC = 0.5;
/** A sleeping body is woken by a neighbour moving faster than this. */
const WAKE_MPS = 0.1;
const MAX_LINEAR_MPS = 100;
const MAX_ANGULAR_BOX_RPS = 60;
const MAX_ANGULAR_SPHERE_RPS = 400;
/** A kinematic body that jumps further than this in one call was teleported, not swung. */
const TELEPORT_M = 0.75;
/** A pair must be apart this long before touching again counts as a new contact. */
const CONTACT_GRACE_TICKS = 12;
const MAX_POINTS = 8;
const PAIR_KEY_STRIDE = 2 ** 26;

class SimBody {
  id = '';
  /** Unique per added body; the floor is 0. */
  index = 0;
  type: WorldBody['type'] = 'fixed';
  sensor = false;
  sphere = false;
  /** Radius of a sphere, bounding radius of a box. */
  radius = 0;
  hx = 0;
  hy = 0;
  hz = 0;
  px = 0;
  py = 0;
  pz = 0;
  qx = 0;
  qy = 0;
  qz = 0;
  qw = 1;
  /** Pose one substep earlier; what is read out lies between the two. */
  ox = 0;
  oy = 0;
  oz = 0;
  oqx = 0;
  oqy = 0;
  oqz = 0;
  oqw = 1;
  vx = 0;
  vy = 0;
  vz = 0;
  wx = 0;
  wy = 0;
  wz = 0;
  /** The body's axes in the room frame, one after the other. */
  readonly axes = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  baseInvMass = 0;
  baseInvIx = 0;
  baseInvIy = 0;
  baseInvIz = 0;
  /** In force this substep: 0 for anything that cannot be pushed, sleeping bodies included. */
  invMass = 0;
  ixx = 0;
  iyy = 0;
  izz = 0;
  ixy = 0;
  ixz = 0;
  iyz = 0;
  restitution = 0;
  friction = 0;
  linearDamping = 0;
  angularDamping = 0;
  gravityScale = 1;
  asleep = false;
  stillSec = 0;
  /** Takes part in this substep's collision search. */
  active = false;
  /** Just added or teleported: look for contacts once even if it does not move. */
  fresh = true;
  hasTarget = false;
  /** Simulated time the pending target covers. */
  targetSec = 0;
  tx = 0;
  ty = 0;
  tz = 0;
  tqx = 0;
  tqy = 0;
  tqz = 0;
  tqw = 1;

  get movable(): boolean {
    return this.type === 'dynamic' && !this.asleep;
  }

  wake(): void {
    this.asleep = false;
    this.stillSec = 0;
  }

  /** Fastest any point of it moves, roughly. */
  speedBound(): number {
    const v = Math.sqrt(this.vx * this.vx + this.vy * this.vy + this.vz * this.vz);
    if (this.sphere) return v;
    return v + this.radius * Math.sqrt(this.wx * this.wx + this.wy * this.wy + this.wz * this.wz);
  }

  updateAxes(): void {
    const { qx: x, qy: y, qz: z, qw: w, axes: m } = this;
    m[0] = 1 - 2 * (y * y + z * z);
    m[1] = 2 * (x * y + w * z);
    m[2] = 2 * (x * z - w * y);
    m[3] = 2 * (x * y - w * z);
    m[4] = 1 - 2 * (x * x + z * z);
    m[5] = 2 * (y * z + w * x);
    m[6] = 2 * (x * z + w * y);
    m[7] = 2 * (y * z - w * x);
    m[8] = 1 - 2 * (x * x + y * y);
  }

  updateMass(): void {
    if (!this.movable) {
      this.invMass = this.ixx = this.iyy = this.izz = this.ixy = this.ixz = this.iyz = 0;
      return;
    }
    this.invMass = this.baseInvMass;
    const m = this.axes;
    const a = this.baseInvIx;
    const b = this.baseInvIy;
    const c = this.baseInvIz;
    this.ixx = a * m[0] * m[0] + b * m[3] * m[3] + c * m[6] * m[6];
    this.iyy = a * m[1] * m[1] + b * m[4] * m[4] + c * m[7] * m[7];
    this.izz = a * m[2] * m[2] + b * m[5] * m[5] + c * m[8] * m[8];
    this.ixy = a * m[0] * m[1] + b * m[3] * m[4] + c * m[6] * m[7];
    this.ixz = a * m[0] * m[2] + b * m[3] * m[5] + c * m[6] * m[8];
    this.iyz = a * m[1] * m[2] + b * m[4] * m[5] + c * m[7] * m[8];
  }

  /** Adds the impulse (x, y, z) at the offset (rx, ry, rz) from the centre. */
  push(x: number, y: number, z: number, rx: number, ry: number, rz: number): void {
    if (this.invMass === 0) return;
    this.vx += x * this.invMass;
    this.vy += y * this.invMass;
    this.vz += z * this.invMass;
    const tx = ry * z - rz * y;
    const ty = rz * x - rx * z;
    const tz = rx * y - ry * x;
    this.wx += this.ixx * tx + this.ixy * ty + this.ixz * tz;
    this.wy += this.ixy * tx + this.iyy * ty + this.iyz * tz;
    this.wz += this.ixz * tx + this.iyz * ty + this.izz * tz;
  }

  /** How easily an impulse along the unit vector n at offset r changes the speed there. */
  mobility(nx: number, ny: number, nz: number, rx: number, ry: number, rz: number): number {
    if (this.invMass === 0) return 0;
    const x = ry * nz - rz * ny;
    const y = rz * nx - rx * nz;
    const z = rx * ny - ry * nx;
    return (
      this.invMass +
      x * (this.ixx * x + this.ixy * y + this.ixz * z) +
      y * (this.ixy * x + this.iyy * y + this.iyz * z) +
      z * (this.ixz * x + this.iyz * y + this.izz * z)
    );
  }

  savePrevious(): void {
    this.ox = this.px;
    this.oy = this.py;
    this.oz = this.pz;
    this.oqx = this.qx;
    this.oqy = this.qy;
    this.oqz = this.qz;
    this.oqw = this.qw;
  }

  setRotation(x: number, y: number, z: number, w: number): void {
    const len = Math.sqrt(x * x + y * y + z * z + w * w);
    if (!(len > 1e-9) || !Number.isFinite(len)) return;
    this.qx = x / len;
    this.qy = y / len;
    this.qz = z / len;
    this.qw = w / len;
    this.updateAxes();
  }

  /** Moves it as far as it gets in `sec` (back, if that is negative) at the speed it has. */
  advance(sec: number): void {
    this.px += this.vx * sec;
    this.py += this.vy * sec;
    this.pz += this.vz * sec;
    const { qx, qy, qz, qw } = this;
    const hx = (this.wx * sec) / 2;
    const hy = (this.wy * sec) / 2;
    const hz = (this.wz * sec) / 2;
    this.setRotation(
      qx + hx * qw + hy * qz - hz * qy,
      qy + hy * qw + hz * qx - hx * qz,
      qz + hz * qw + hx * qy - hy * qx,
      qw - hx * qx - hy * qy - hz * qz,
    );
  }
}

/** One contact point, with everything the solver needs about it. */
class Point {
  rax = 0;
  ray = 0;
  raz = 0;
  rbx = 0;
  rby = 0;
  rbz = 0;
  gap = 0;
  /** Approach speed before the substep; negative is approaching. */
  approach = 0;
  normalMass = 0;
  mass1 = 0;
  mass2 = 0;
  jn = 0;
  j1 = 0;
  j2 = 0;
  peak = 0;
}

class Pair {
  a!: SimBody;
  b!: SimBody;
  key = 0;
  sensor = false;
  /** From a to b. */
  nx = 0;
  ny = 1;
  nz = 0;
  t1x = 1;
  t1y = 0;
  t1z = 0;
  t2x = 0;
  t2y = 0;
  t2z = 1;
  points: Point[] = Array.from({ length: MAX_POINTS }, () => new Point());
  count = 0;
  /** Last substep's points, to start this one's solve from. */
  oldPoints: Point[] = Array.from({ length: MAX_POINTS }, () => new Point());
  oldCount = 0;
  restitution = 0;
  friction = 0;
  touching = false;
  lastTouch = 0;
  /** Substep it was last solved in; older impulses say nothing about the next one. */
  lastSolved = 0;
}

// --- Collision: writes the normal (a to b) and the contact points here ---

const hit = { nx: 0, ny: 0, nz: 0, count: 0 };
/** x, y, z, gap per point. */
const hitPoints = new Float64Array(MAX_POINTS * 4);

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

function collide(a: SimBody, b: SimBody, margin: number): void {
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

function collideFloor(b: SimBody, margin: number): void {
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

const NO_CONTACTS: PhysicsContact[] = [];

function numberParam(config: PhysicsConfig, name: string, fallback: number, min: number, max: number): number {
  const value = config.params?.[name];
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function finite(v: Readonly<ArrayLike<number>>): boolean {
  for (let i = 0; i < v.length; i++) if (!Number.isFinite(v[i])) return false;
  return true;
}

export class SimpleBackend implements PhysicsBackend {
  readonly engine = 'simple';

  private readonly byId = new Map<string, SimBody>();
  private readonly bodies: SimBody[] = [];
  private readonly floorBody = new SimBody();
  private readonly pairs = new Map<number, Pair>();
  private readonly pairList: Pair[] = [];
  private readonly pairPool: Pair[] = [];
  /** Solid pairs with contact points in the current substep. */
  private readonly live: Pair[] = [];
  private contacts: PhysicsContact[] = [];
  private readonly half: Vec3Tuple = [0, 0, 0];
  private nextIndex = 1;
  private tick = 0;
  private accumulator = 0;
  private gx = 0;
  private gy = -9.81;
  private gz = 0;
  private timeScale = 1;
  private floor = true;
  private iterations = 8;
  private rolling = 0.02;

  constructor(config: PhysicsConfig) {
    this.floorBody.friction = Infinity;
    this.configure(config);
  }

  configure(config: PhysicsConfig): void {
    [this.gx, this.gy, this.gz] = config.gravity;
    this.timeScale = Math.max(0, config.time_scale ?? 1);
    this.floor = config.floor ?? true;
    this.iterations = Math.round(numberParam(config, 'iterations', 8, 1, 32));
    this.rolling = numberParam(config, 'rolling_resistance', 0.02, 0, 1);
    for (const body of this.bodies) body.wake();
  }

  addBody(id: string, spec: WorldBody, shape: WorldShape, scale: number, pose: BodyPose): void {
    let body = this.byId.get(id);
    if (body) {
      // Changed in place, so what it is already touching is not reported again.
      this.wakeNeighbours(body);
    } else {
      body = new SimBody();
      body.id = id;
      body.index = this.nextIndex++;
      this.byId.set(id, body);
      this.bodies.push(body);
    }
    shapeHalfExtents(shape, scale, this.half);
    const [hx, hy, hz] = this.half;
    body.type = spec.type;
    body.sensor = spec.sensor ?? false;
    body.sphere = shape.kind === 'sphere';
    body.hx = hx;
    body.hy = hy;
    body.hz = hz;
    body.radius = body.sphere ? hx : Math.sqrt(hx * hx + hy * hy + hz * hz);
    body.restitution = spec.restitution ?? 0.3;
    body.friction = spec.friction ?? 0.6;
    body.linearDamping = spec.linear_damping ?? 0.05;
    body.angularDamping = spec.angular_damping ?? 0.05;
    body.gravityScale = spec.gravity_scale ?? 1;
    const mass = Math.max(1e-6, spec.mass ?? 1);
    body.baseInvMass = 1 / mass;
    if (body.sphere) {
      body.baseInvIx = body.baseInvIy = body.baseInvIz = 1 / (0.4 * mass * hx * hx);
    } else {
      body.baseInvIx = 3 / (mass * (hy * hy + hz * hz));
      body.baseInvIy = 3 / (mass * (hx * hx + hz * hz));
      body.baseInvIz = 3 / (mass * (hx * hx + hy * hy));
    }
    body.hasTarget = false;
    // The speed first: a moving body is placed by it.
    this.launch(body, pose.linvel, pose.angvel);
    this.place(body, pose.pos, pose.rot);
    const moving = body.vx || body.vy || body.vz || body.wx || body.wy || body.wz;
    if (pose.sleeping && !moving) body.asleep = body.type === 'dynamic';
  }

  removeBody(id: string): void {
    const body = this.byId.get(id);
    if (!body) return;
    this.wakeNeighbours(body);
    for (let i = this.pairList.length - 1; i >= 0; i--) {
      if (this.pairList[i].a === body || this.pairList[i].b === body) this.dropPair(i);
    }
    this.byId.delete(id);
    this.bodies.splice(this.bodies.indexOf(body), 1);
  }

  setPose(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void {
    const body = this.byId.get(id);
    if (!body || !finite(pos) || !finite(rot)) return;
    if (body.type === 'kinematic') {
      const far = Math.max(Math.abs(pos[0] - body.px), Math.abs(pos[1] - body.py), Math.abs(pos[2] - body.pz));
      if (far <= TELEPORT_M && this.timeScale > 0) {
        [body.tx, body.ty, body.tz] = pos;
        [body.tqx, body.tqy, body.tqz, body.tqw] = rot;
        if (!body.hasTarget) body.targetSec = 0;
        body.hasTarget = true;
        return;
      }
      body.hasTarget = false;
    }
    this.wakeNeighbours(body);
    this.place(body, pos, rot);
  }

  /** Does nothing to a fixed or kinematic body. */
  setVelocity(id: string, linvel: Readonly<Vec3Tuple>, angvel: Readonly<Vec3Tuple>): void {
    const body = this.byId.get(id);
    if (body) this.launch(body, linvel, angvel);
  }

  applyImpulse(id: string, impulse: Readonly<Vec3Tuple>): void {
    const body = this.byId.get(id);
    if (!body || body.type !== 'dynamic' || !finite(impulse)) return;
    body.wake();
    body.vx += impulse[0] * body.baseInvMass;
    body.vy += impulse[1] * body.baseInvMass;
    body.vz += impulse[2] * body.baseInvMass;
  }

  step(dtSec: number): void {
    if (!(dtSec > 0)) return;
    const simSec = dtSec * this.timeScale;
    this.accumulator = Math.min(this.accumulator + simSec, MAX_SUBSTEPS * H);
    // The small allowance keeps rounding from putting off a substep that is due.
    const substeps = Math.floor(this.accumulator / H + 1e-6);
    for (const body of this.bodies) {
      if (body.type !== 'kinematic') continue;
      if (!body.hasTarget) {
        body.vx = body.vy = body.vz = body.wx = body.wy = body.wz = 0;
        continue;
      }
      body.targetSec += simSec;
      if (substeps > 0) this.aimKinematic(body);
    }
    for (let left = substeps; left > 0; left--) this.substep(left);
    this.accumulator = Math.max(0, this.accumulator - substeps * H);
  }

  readBody(id: string, out: BodyPose): boolean {
    const body = this.byId.get(id);
    if (!body) return false;
    if (body.hasTarget) {
      out.pos[0] = body.tx;
      out.pos[1] = body.ty;
      out.pos[2] = body.tz;
      out.rot[0] = body.tqx;
      out.rot[1] = body.tqy;
      out.rot[2] = body.tqz;
      out.rot[3] = body.tqw;
    } else {
      // Between the last two substeps by the time left over, so motion is even at any frame rate.
      const t = Math.min(1, this.accumulator / H);
      const s = 1 - t;
      out.pos[0] = body.ox * s + body.px * t;
      out.pos[1] = body.oy * s + body.py * t;
      out.pos[2] = body.oz * s + body.pz * t;
      const same = body.oqx * body.qx + body.oqy * body.qy + body.oqz * body.qz + body.oqw * body.qw;
      const u = same < 0 ? -t : t;
      const x = body.oqx * s + body.qx * u;
      const y = body.oqy * s + body.qy * u;
      const z = body.oqz * s + body.qz * u;
      const w = body.oqw * s + body.qw * u;
      const len = Math.sqrt(x * x + y * y + z * z + w * w) || 1;
      out.rot[0] = x / len;
      out.rot[1] = y / len;
      out.rot[2] = z / len;
      out.rot[3] = w / len;
    }
    out.linvel[0] = body.vx;
    out.linvel[1] = body.vy;
    out.linvel[2] = body.vz;
    out.angvel[0] = body.wx;
    out.angvel[1] = body.wy;
    out.angvel[2] = body.wz;
    out.sleeping = body.type === 'dynamic' ? body.asleep : !body.hasTarget;
    return true;
  }

  drainContacts(): PhysicsContact[] {
    if (this.contacts.length === 0) return NO_CONTACTS;
    const out = this.contacts;
    this.contacts = [];
    return out;
  }

  dispose(): void {
    this.byId.clear();
    this.bodies.length = 0;
    this.pairs.clear();
    this.pairList.length = 0;
    this.pairPool.length = 0;
    this.live.length = 0;
    this.contacts = [];
  }

  // --- Bodies ---

  private place(body: SimBody, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void {
    if (finite(pos)) [body.px, body.py, body.pz] = pos;
    body.setRotation(rot[0], rot[1], rot[2], rot[3]);
    body.savePrevious();
    body.fresh = true;
    body.wake();
    if (body.type !== 'dynamic') return;
    // `readBody` shows a point between the last two substeps, and `pos` is to be that point. A moving
    // body is put the rest of the substep ahead of it, by the speed it has now, or each correction of
    // a body that the friend's side owns, and each throw, would cost it up to one substep.
    body.advance(-Math.min(H, this.accumulator));
    body.savePrevious();
    body.advance(H);
  }

  private launch(body: SimBody, linvel: Readonly<Vec3Tuple>, angvel: Readonly<Vec3Tuple>): void {
    if (body.type !== 'dynamic') {
      body.vx = body.vy = body.vz = body.wx = body.wy = body.wz = 0;
      return;
    }
    if (finite(linvel)) [body.vx, body.vy, body.vz] = linvel;
    if (finite(angvel)) [body.wx, body.wy, body.wz] = angvel;
    this.limitSpeed(body);
    body.wake();
  }

  private limitSpeed(body: SimBody): void {
    const v = Math.sqrt(body.vx * body.vx + body.vy * body.vy + body.vz * body.vz);
    if (v > MAX_LINEAR_MPS) {
      const k = MAX_LINEAR_MPS / v;
      body.vx *= k;
      body.vy *= k;
      body.vz *= k;
    }
    const w = Math.sqrt(body.wx * body.wx + body.wy * body.wy + body.wz * body.wz);
    const most = body.sphere ? MAX_ANGULAR_SPHERE_RPS : MAX_ANGULAR_BOX_RPS;
    if (w > most) {
      const k = most / w;
      body.wx *= k;
      body.wy *= k;
      body.wz *= k;
    }
  }

  private wakeNeighbours(body: SimBody): void {
    for (const pair of this.pairList) {
      if (pair.a === body) pair.b.wake();
      else if (pair.b === body) pair.a.wake();
    }
  }

  /** Velocity that takes a driven body to its target over the time the target covers. */
  private aimKinematic(body: SimBody): void {
    const inv = 1 / Math.max(body.targetSec, 1e-4);
    body.vx = (body.tx - body.px) * inv;
    body.vy = (body.ty - body.py) * inv;
    body.vz = (body.tz - body.pz) * inv;
    // Rotation from the current to the target orientation, as an axis times an angle.
    let x = body.tqw * -body.qx + body.tqx * body.qw + body.tqy * -body.qz - body.tqz * -body.qy;
    let y = body.tqw * -body.qy - body.tqx * -body.qz + body.tqy * body.qw + body.tqz * -body.qx;
    let z = body.tqw * -body.qz + body.tqx * -body.qy - body.tqy * -body.qx + body.tqz * body.qw;
    const w = body.tqw * body.qw + body.tqx * body.qx + body.tqy * body.qy + body.tqz * body.qz;
    if (w < 0) {
      x = -x;
      y = -y;
      z = -z;
    }
    const s = Math.sqrt(x * x + y * y + z * z);
    const k = s > 1e-9 ? (2 * Math.atan2(s, Math.abs(w)) * inv) / s : 0;
    body.wx = x * k;
    body.wy = y * k;
    body.wz = z * k;
    this.limitSpeed(body);
  }

  // --- One substep ---

  private substep(left: number): void {
    this.tick++;
    const { bodies, live } = this;
    live.length = 0;
    for (const body of bodies) {
      body.active = body.fresh || (body.type === 'dynamic' ? !body.asleep : body.hasTarget);
      body.fresh = false;
    }
    this.findPairs();
    if (this.floor) {
      for (const body of bodies) {
        if (!body.movable || body.sensor) continue;
        const margin = CONTACT_MARGIN_M + body.speedBound() * H;
        if (body.py - body.radius > margin) continue;
        collideFloor(body, margin);
        if (hit.count > 0) this.makeContact(this.floorBody, body);
      }
    }

    for (const body of bodies) {
      body.updateMass();
      if (!body.movable) continue;
      const g = body.gravityScale * H;
      const linear = 1 / (1 + H * body.linearDamping);
      const angular = 1 / (1 + H * body.angularDamping);
      body.vx = (body.vx + this.gx * g) * linear;
      body.vy = (body.vy + this.gy * g) * linear;
      body.vz = (body.vz + this.gz * g) * linear;
      body.wx *= angular;
      body.wy *= angular;
      body.wz *= angular;
      this.limitSpeed(body);
    }

    for (const pair of live) this.prepare(pair);
    for (let i = 0; i < this.iterations; i++) {
      for (const pair of live) this.solve(pair, true);
    }
    for (const body of bodies) this.move(body, left);
    for (const pair of live) this.advanceGaps(pair);
    for (let i = 0; i < RELAX_ITERATIONS; i++) {
      for (const pair of live) this.solve(pair, false);
    }
    for (const pair of live) this.finish(pair);
    for (const body of bodies) if (body.type === 'dynamic') this.rest(body);
    this.expirePairs();
  }

  private findPairs(): void {
    const { bodies } = this;
    for (let i = 0; i < bodies.length; i++) {
      const a = bodies[i];
      if (!a.active) continue;
      const reachA = a.radius + a.speedBound() * H + CONTACT_MARGIN_M;
      for (let j = 0; j < bodies.length; j++) {
        const b = bodies[j];
        if (b.active && j <= i) continue; // Two active bodies meet once.
        const sensor = a.sensor || b.sensor;
        if (a.type === 'fixed' && b.type === 'fixed') continue;
        const reach = reachA + b.radius + (b.active ? b.speedBound() * H : 0);
        const dx = b.px - a.px;
        const dy = b.py - a.py;
        const dz = b.pz - a.pz;
        if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
        // In a fixed order, so the pair's points keep their meaning from substep to substep.
        const first = a.index < b.index ? a : b;
        const second = first === a ? b : a;
        const rx = b.vx - a.vx;
        const ry = b.vy - a.vy;
        const rz = b.vz - a.vz;
        let closing = Math.sqrt(rx * rx + ry * ry + rz * rz);
        if (!a.sphere) closing += a.radius * Math.sqrt(a.wx * a.wx + a.wy * a.wy + a.wz * a.wz);
        if (!b.sphere) closing += b.radius * Math.sqrt(b.wx * b.wx + b.wy * b.wy + b.wz * b.wz);
        collide(first, second, sensor ? 0 : closing * H + CONTACT_MARGIN_M);
        if (hit.count === 0) continue;
        if (sensor) {
          const pair = this.pairOf(first, second);
          pair.lastTouch = this.tick;
          if (!pair.touching) {
            pair.touching = true;
            this.contacts.push({ kind: 'enter', a: first.id, b: second.id });
          }
          continue;
        }
        if (a.asleep) this.wakeBy(a, b);
        if (b.asleep) this.wakeBy(b, a);
        this.makeContact(first, second);
      }
    }
  }

  private wakeBy(sleeper: SimBody, other: SimBody): void {
    // A driven platform takes along what rests on it, however slowly it moves.
    if (other.speedBound() > (other.type === 'kinematic' ? 0.001 : WAKE_MPS)) sleeper.wake();
  }

  private pairOf(a: SimBody, b: SimBody): Pair {
    const key = a.index * PAIR_KEY_STRIDE + b.index;
    let pair = this.pairs.get(key);
    if (!pair) {
      pair = this.pairPool.pop() ?? new Pair();
      pair.a = a;
      pair.b = b;
      pair.key = key;
      pair.count = pair.oldCount = 0;
      pair.touching = false;
      pair.lastTouch = this.tick;
      this.pairs.set(key, pair);
      this.pairList.push(pair);
    }
    pair.sensor = a.sensor || b.sensor;
    return pair;
  }

  private dropPair(i: number): void {
    const { pairList } = this;
    const pair = pairList[i];
    this.pairs.delete(pair.key);
    pairList[i] = pairList[pairList.length - 1];
    pairList.length--;
    this.pairPool.push(pair);
  }

  /** Turns the collision just found into a pair for the solver. */
  private makeContact(a: SimBody, b: SimBody): void {
    const pair = this.pairOf(a, b);
    const { nx, ny, nz, count } = hit;
    const old = pair.oldPoints;
    pair.oldPoints = pair.points;
    pair.oldCount = pair.lastSolved === this.tick - 1 ? pair.count : 0;
    pair.lastSolved = this.tick;
    pair.points = old;
    pair.count = count;
    pair.nx = nx;
    pair.ny = ny;
    pair.nz = nz;
    // Two directions across the normal.
    if (Math.abs(nx) < 0.6) {
      const len = Math.sqrt(ny * ny + nz * nz);
      pair.t1x = 0;
      pair.t1y = nz / len;
      pair.t1z = -ny / len;
    } else {
      const len = Math.sqrt(nx * nx + nz * nz);
      pair.t1x = -nz / len;
      pair.t1y = 0;
      pair.t1z = nx / len;
    }
    pair.t2x = ny * pair.t1z - nz * pair.t1y;
    pair.t2y = nz * pair.t1x - nx * pair.t1z;
    pair.t2z = nx * pair.t1y - ny * pair.t1x;
    pair.restitution = Math.max(a.restitution, b.restitution);
    pair.friction = Math.min(a.friction, b.friction);

    const smallest = a === this.floorBody ? b : b.radius < a.radius ? b : a;
    const near = 0.3 * Math.min(smallest.hx, smallest.hy, smallest.hz);
    for (let k = 0; k < count; k++) {
      const p = pair.points[k];
      const o = k * 4;
      p.rax = hitPoints[o] - a.px;
      p.ray = hitPoints[o + 1] - a.py;
      p.raz = hitPoints[o + 2] - a.pz;
      p.rbx = hitPoints[o] - b.px;
      p.rby = hitPoints[o + 1] - b.py;
      p.rbz = hitPoints[o + 2] - b.pz;
      p.gap = hitPoints[o + 3];
      p.approach = this.speedAlong(pair, p, nx, ny, nz);
      p.jn = p.j1 = p.j2 = p.peak = 0;
      let best = near * near;
      for (let m = 0; m < pair.oldCount; m++) {
        const q = pair.oldPoints[m];
        const x = q.rbx - p.rbx;
        const y = q.rby - p.rby;
        const z = q.rbz - p.rbz;
        const d = x * x + y * y + z * z;
        if (d >= best) continue;
        best = d;
        p.jn = q.jn;
        p.j1 = q.j1;
        p.j2 = q.j2;
      }
    }
    this.live.push(pair);
  }

  /** Speed of b relative to a at the point, along a direction. */
  private speedAlong(pair: Pair, p: Point, x: number, y: number, z: number): number {
    const { a, b } = pair;
    const vx = b.vx + b.wy * p.rbz - b.wz * p.rby - a.vx - a.wy * p.raz + a.wz * p.ray;
    const vy = b.vy + b.wz * p.rbx - b.wx * p.rbz - a.vy - a.wz * p.rax + a.wx * p.raz;
    const vz = b.vz + b.wx * p.rby - b.wy * p.rbx - a.vz - a.wx * p.ray + a.wy * p.rax;
    return vx * x + vy * y + vz * z;
  }

  private pushPair(pair: Pair, p: Point, x: number, y: number, z: number): void {
    pair.b.push(x, y, z, p.rbx, p.rby, p.rbz);
    pair.a.push(-x, -y, -z, p.rax, p.ray, p.raz);
  }

  private prepare(pair: Pair): void {
    const { a, b, nx, ny, nz, t1x, t1y, t1z, t2x, t2y, t2z } = pair;
    for (let k = 0; k < pair.count; k++) {
      const p = pair.points[k];
      const { rax, ray, raz, rbx, rby, rbz } = p;
      const n = a.mobility(nx, ny, nz, rax, ray, raz) + b.mobility(nx, ny, nz, rbx, rby, rbz);
      const m1 = a.mobility(t1x, t1y, t1z, rax, ray, raz) + b.mobility(t1x, t1y, t1z, rbx, rby, rbz);
      const m2 = a.mobility(t2x, t2y, t2z, rax, ray, raz) + b.mobility(t2x, t2y, t2z, rbx, rby, rbz);
      p.normalMass = n > 0 ? 1 / n : 0;
      p.mass1 = m1 > 0 ? 1 / m1 : 0;
      p.mass2 = m2 > 0 ? 1 / m2 : 0;
      this.pushPair(
        pair,
        p,
        nx * p.jn + t1x * p.j1 + t2x * p.j2,
        ny * p.jn + t1y * p.j1 + t2y * p.j2,
        nz * p.jn + t1z * p.j1 + t2z * p.j2,
      );
    }
  }

  private solve(pair: Pair, separate: boolean): void {
    const { nx, ny, nz, t1x, t1y, t1z, t2x, t2y, t2z, friction } = pair;
    for (let k = 0; k < pair.count; k++) {
      const p = pair.points[k];
      if (p.normalMass === 0) continue;
      let bias = 0;
      if (p.gap > 0) bias = p.gap / H;
      else if (separate) bias = Math.max(-MAX_PUSH_MPS, Math.min(0, ((p.gap + SLOP_M) * PUSH_FACTOR) / H));
      const jn = Math.max(0, p.jn - (this.speedAlong(pair, p, nx, ny, nz) + bias) * p.normalMass);
      const d = jn - p.jn;
      p.jn = jn;
      if (jn > p.peak) p.peak = jn;
      if (d !== 0) this.pushPair(pair, p, nx * d, ny * d, nz * d);

      let j1 = p.j1 - this.speedAlong(pair, p, t1x, t1y, t1z) * p.mass1;
      let j2 = p.j2 - this.speedAlong(pair, p, t2x, t2y, t2z) * p.mass2;
      const most = friction * jn;
      const size = Math.sqrt(j1 * j1 + j2 * j2);
      if (size > most) {
        const s = most / size;
        j1 *= s;
        j2 *= s;
      }
      const d1 = j1 - p.j1;
      const d2 = j2 - p.j2;
      p.j1 = j1;
      p.j2 = j2;
      if (d1 !== 0 || d2 !== 0) {
        this.pushPair(pair, p, t1x * d1 + t2x * d2, t1y * d1 + t2y * d2, t1z * d1 + t2z * d2);
      }
    }
  }

  private move(body: SimBody, left: number): void {
    if (body.type === 'fixed') return;
    if (body.type === 'kinematic') {
      if (!body.hasTarget) return;
      const t = 1 / left;
      body.savePrevious();
      body.px += (body.tx - body.px) * t;
      body.py += (body.ty - body.py) * t;
      body.pz += (body.tz - body.pz) * t;
      const same = body.qx * body.tqx + body.qy * body.tqy + body.qz * body.tqz + body.qw * body.tqw;
      const u = same < 0 ? -t : t;
      const s = 1 - t;
      body.setRotation(
        body.qx * s + body.tqx * u,
        body.qy * s + body.tqy * u,
        body.qz * s + body.tqz * u,
        body.qw * s + body.tqw * u,
      );
      if (left === 1) {
        body.savePrevious();
        body.hasTarget = false;
      }
      return;
    }
    body.savePrevious();
    if (body.asleep) return;
    if (!Number.isFinite(body.px + body.py + body.pz + body.vx + body.vy + body.vz + body.wx + body.wy + body.wz)) {
      body.vx = body.vy = body.vz = body.wx = body.wy = body.wz = 0;
      return;
    }
    body.advance(H);
  }

  private advanceGaps(pair: Pair): void {
    for (let k = 0; k < pair.count; k++) {
      const p = pair.points[k];
      p.gap += this.speedAlong(pair, p, pair.nx, pair.ny, pair.nz) * H;
      // Closed up to rounding: from here on it is in contact.
      if (p.gap > 0 && p.gap < 1e-9) p.gap = 0;
    }
  }

  /** Bounce, rolling resistance, and whether the pair is touching. */
  private finish(pair: Pair): void {
    const { a, b, nx, ny, nz } = pair;
    let touched = false;
    let load = 0;
    for (let k = 0; k < pair.count; k++) {
      const p = pair.points[k];
      if (p.peak > 0 || p.gap <= 0) touched = true;
      if (p.peak > 0 && p.normalMass > 0 && pair.restitution > 0 && p.approach < -BOUNCE_MIN_MPS) {
        const want = -pair.restitution * p.approach;
        const jn = Math.max(0, p.jn - (this.speedAlong(pair, p, nx, ny, nz) - want) * p.normalMass);
        const d = jn - p.jn;
        p.jn = jn;
        this.pushPair(pair, p, nx * d, ny * d, nz * d);
      }
      load += p.jn;
    }
    if (load > 0 && this.rolling > 0) {
      if (a.sphere && a.invMass > 0) this.resistRolling(a, load);
      if (b.sphere && b.invMass > 0) this.resistRolling(b, load);
    }
    if (!touched) return;
    pair.lastTouch = this.tick;
    if (pair.touching) return;
    pair.touching = true;
    if (a !== this.floorBody) this.contacts.push({ kind: 'contact', a: a.id, b: b.id });
  }

  private resistRolling(ball: SimBody, load: number): void {
    const w = Math.sqrt(ball.wx * ball.wx + ball.wy * ball.wy + ball.wz * ball.wz);
    if (w === 0) return;
    const k = Math.max(0, 1 - (this.rolling * ball.radius * load * ball.baseInvIx) / w);
    ball.wx *= k;
    ball.wy *= k;
    ball.wz *= k;
  }

  private rest(body: SimBody): void {
    if (body.asleep) return;
    const v = body.vx * body.vx + body.vy * body.vy + body.vz * body.vz;
    const w = body.wx * body.wx + body.wy * body.wy + body.wz * body.wz;
    if (v > SLEEP_LINEAR_MPS * SLEEP_LINEAR_MPS || w > SLEEP_ANGULAR_RPS * SLEEP_ANGULAR_RPS) {
      body.stillSec = 0;
      return;
    }
    body.stillSec += H;
    if (body.stillSec < SLEEP_AFTER_SEC) return;
    body.asleep = true;
    body.vx = body.vy = body.vz = body.wx = body.wy = body.wz = 0;
    body.savePrevious();
  }

  private expirePairs(): void {
    for (let i = this.pairList.length - 1; i >= 0; i--) {
      const pair = this.pairList[i];
      if (!pair.a.active && !pair.b.active) continue;
      if (pair.sensor) {
        if (pair.lastTouch === this.tick) continue;
        this.contacts.push({ kind: 'leave', a: pair.a.id, b: pair.b.id });
        this.dropPair(i);
      } else if (this.tick - pair.lastTouch > CONTACT_GRACE_TICKS) {
        this.dropPair(i);
      }
    }
  }
}

export function createSimpleBackend(config: PhysicsConfig): PhysicsBackend {
  return new SimpleBackend(config);
}
