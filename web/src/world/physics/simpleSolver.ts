/**
 * The impulses of the simple solver (simpleBackend.ts) at the contact points of one pair: what keeps the two apart,
 * their friction, their bounce, and what slows a rolling ball.
 */
import type { SimBody } from './simpleBody.ts';
import { hit, hitPoints } from './simpleCollision.ts';
import { SIMPLE_SUBSTEP_SEC } from './simpleMotion.ts';
import type { Pair, Point } from './simplePairs.ts';

const H = SIMPLE_SUBSTEP_SEC;
/** Overlap that is left alone, so resting bodies keep touching. */
const SLOP_M = 0.001;
/** Share of the remaining overlap removed per substep, and the fastest it is pushed out. */
const PUSH_FACTOR = 0.2;
const MAX_PUSH_MPS = 2;
/** Impacts slower than this do not bounce. */
const BOUNCE_MIN_MPS = 0.2;

/** Gives the pair the collision just found (`hit`), ready for the solver. */
export function takeHit(pair: Pair, tick: number): void {
  const { a, b } = pair;
  const { nx, ny, nz, count } = hit;
  const old = pair.oldPoints;
  pair.oldPoints = pair.points;
  pair.oldCount = pair.lastSolved === tick - 1 ? pair.count : 0;
  pair.lastSolved = tick;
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

  const smallest = a.isFloor ? b : b.radius < a.radius ? b : a;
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
    p.approach = speedAlong(pair, p, nx, ny, nz);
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
}

/** Speed of b relative to a at the point, along a direction. */
function speedAlong(pair: Pair, p: Point, x: number, y: number, z: number): number {
  const { a, b } = pair;
  const vx = b.vx + b.wy * p.rbz - b.wz * p.rby - a.vx - a.wy * p.raz + a.wz * p.ray;
  const vy = b.vy + b.wz * p.rbx - b.wx * p.rbz - a.vy - a.wz * p.rax + a.wx * p.raz;
  const vz = b.vz + b.wx * p.rby - b.wy * p.rbx - a.vz - a.wx * p.ray + a.wy * p.rax;
  return vx * x + vy * y + vz * z;
}

function pushPair(pair: Pair, p: Point, x: number, y: number, z: number): void {
  pair.b.push(x, y, z, p.rbx, p.rby, p.rbz);
  pair.a.push(-x, -y, -z, p.rax, p.ray, p.raz);
}

/** Works out what the solver needs at each point, and starts from the last substep's impulses. */
export function prepare(pair: Pair): void {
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
    pushPair(
      pair,
      p,
      nx * p.jn + t1x * p.j1 + t2x * p.j2,
      ny * p.jn + t1y * p.j1 + t2y * p.j2,
      nz * p.jn + t1z * p.j1 + t2z * p.j2,
    );
  }
}

/** One round over the pair's points. `separate` also pushes overlapping bodies apart. */
export function solve(pair: Pair, separate: boolean): void {
  const { nx, ny, nz, t1x, t1y, t1z, t2x, t2y, t2z, friction } = pair;
  for (let k = 0; k < pair.count; k++) {
    const p = pair.points[k];
    if (p.normalMass === 0) continue;
    let bias = 0;
    if (p.gap > 0) bias = p.gap / H;
    else if (separate) bias = Math.max(-MAX_PUSH_MPS, Math.min(0, ((p.gap + SLOP_M) * PUSH_FACTOR) / H));
    const jn = Math.max(0, p.jn - (speedAlong(pair, p, nx, ny, nz) + bias) * p.normalMass);
    const d = jn - p.jn;
    p.jn = jn;
    if (jn > p.peak) p.peak = jn;
    if (d !== 0) pushPair(pair, p, nx * d, ny * d, nz * d);

    let j1 = p.j1 - speedAlong(pair, p, t1x, t1y, t1z) * p.mass1;
    let j2 = p.j2 - speedAlong(pair, p, t2x, t2y, t2z) * p.mass2;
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
      pushPair(pair, p, t1x * d1 + t2x * d2, t1y * d1 + t2y * d2, t1z * d1 + t2z * d2);
    }
  }
}

/** Brings the gaps up to date after the bodies have moved. */
export function advanceGaps(pair: Pair): void {
  for (let k = 0; k < pair.count; k++) {
    const p = pair.points[k];
    p.gap += speedAlong(pair, p, pair.nx, pair.ny, pair.nz) * H;
    // Closed up to rounding: from here on it is in contact.
    if (p.gap > 0 && p.gap < 1e-9) p.gap = 0;
  }
}

/** Bounce and rolling resistance. Returns whether the pair is touching. */
export function finish(pair: Pair, rolling: number): boolean {
  const { a, b, nx, ny, nz } = pair;
  let touched = false;
  let load = 0;
  for (let k = 0; k < pair.count; k++) {
    const p = pair.points[k];
    if (p.peak > 0 || p.gap <= 0) touched = true;
    if (p.peak > 0 && p.normalMass > 0 && pair.restitution > 0 && p.approach < -BOUNCE_MIN_MPS) {
      const want = -pair.restitution * p.approach;
      const jn = Math.max(0, p.jn - (speedAlong(pair, p, nx, ny, nz) - want) * p.normalMass);
      const d = jn - p.jn;
      p.jn = jn;
      pushPair(pair, p, nx * d, ny * d, nz * d);
    }
    load += p.jn;
  }
  if (load > 0 && rolling > 0) {
    if (a.sphere && a.invMass > 0) resistRolling(a, load, rolling);
    if (b.sphere && b.invMass > 0) resistRolling(b, load, rolling);
  }
  return touched;
}

function resistRolling(ball: SimBody, load: number, rolling: number): void {
  const w = Math.sqrt(ball.wx * ball.wx + ball.wy * ball.wy + ball.wz * ball.wz);
  if (w === 0) return;
  const k = Math.max(0, 1 - (rolling * ball.radius * load * ball.baseInvIx) / w);
  ball.wx *= k;
  ball.wy *= k;
  ball.wz *= k;
}
