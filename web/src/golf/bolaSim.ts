/**
 * Physics for Redneck Golf (ladder toss): a bola is two golf balls joined by a short rope, thrown
 * at a ladder with three rungs. Position-based dynamics on a chain of particles, with fixed time
 * steps and nothing but + - * / and sqrt, so two browsers that start from the same numbers end
 * with the same result. No Three.js here: this file is the part a native client would port.
 *
 * Course frame: +Y up, the ground at y = 0, the ladder's rungs along X at z = 0. Players throw
 * from negative z towards it.
 */

/** Particles in a bola: a ball at each end and rope nodes in between. */
export const BOLA_PARTICLES = 10;
export const BOLA_SEGMENTS = BOLA_PARTICLES - 1;
/** Floats in a bola's position or velocity array. */
export const BOLA_FLOATS = BOLA_PARTICLES * 3;

export const BALL_RADIUS = 0.0213;
export const ROPE_RADIUS = 0.005;
/** Ball centre to ball centre along the rope. */
export const ROPE_LENGTH = 0.36;
const SEGMENT_LENGTH = ROPE_LENGTH / BOLA_SEGMENTS;

export const RUNG_RADIUS = 0.02;
export const POST_RADIUS = 0.022;
export const RUNG_HALF_WIDTH = 0.38;
/** Heights of the rungs, bottom first. Index + 1 is the rung number used in results. */
export const RUNG_HEIGHTS: readonly [number, number, number] = [0.45, 0.8, 1.15];
export const LADDER_TOP = 1.27;

export const SIM_STEP_SEC = 1 / 600;
/** A throw is called after this long whatever it is still doing. */
export const MAX_FLIGHT_SEC = 6;
const MIN_FLIGHT_SEC = 0.6;
const REST_SPEED = 0.12;
const REST_HOLD_SEC = 0.35;

const GRAVITY = 9.81;
const AIR_DRAG_PER_SEC = 0.08;
const SOLVER_ITERATIONS = 10;
/** Rope nodes are this many times lighter than a ball. */
const ROPE_INV_MASS = 6;
const GROUND_BOUNCE = 0.35;
const RUNG_BOUNCE = 0.3;
/** Share of sliding speed kept per step on the ground. */
const GROUND_SLIDE = 0.97;
/** Share of a step's slide along a rung that the rope keeps: rope grips a rung. */
const RUNG_SLIDE = 0.4;
/** A bola with rope on a rung loses its swing at this rate (per second). */
const WRAP_DAMPING_PER_SEC = 2.5;

/** Wire units: positions in millimetres, velocities in millimetres per second. */
export const WIRE_POS_LIMIT = 32_000;
export const WIRE_VEL_LIMIT = 60_000;

export interface Bola {
  /** x, y, z per particle; particles 0 and 9 are the balls. */
  p: Float64Array;
  v: Float64Array;
  /** Seconds simulated since the throw. */
  t: number;
  /** Seconds it has been lying (or hanging) still. */
  still: number;
}

/** A capsule: the ladder's rungs and posts. */
interface Bar {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  radius: number;
  rung: boolean;
}

const BARS: readonly Bar[] = [
  ...RUNG_HEIGHTS.map(
    (y): Bar => ({ ax: -RUNG_HALF_WIDTH, ay: y, az: 0, bx: RUNG_HALF_WIDTH, by: y, bz: 0, radius: RUNG_RADIUS, rung: true }),
  ),
  ...[-1, 1].map(
    (s): Bar => ({
      ax: s * RUNG_HALF_WIDTH,
      ay: 0,
      az: 0,
      bx: s * RUNG_HALF_WIDTH,
      by: LADDER_TOP,
      bz: 0,
      radius: POST_RADIUS,
      rung: false,
    }),
  ),
];

function isBall(i: number): boolean {
  return i === 0 || i === BOLA_PARTICLES - 1;
}

function radiusOf(i: number): number {
  return isBall(i) ? BALL_RADIUS : ROPE_RADIUS;
}

function invMassOf(i: number): number {
  return isBall(i) ? 1 : ROPE_INV_MASS;
}

export function createBola(): Bola {
  return { p: new Float64Array(BOLA_FLOATS), v: new Float64Array(BOLA_FLOATS), t: 0, still: 0 };
}

/** Lays the bola out straight from `from` towards `to` (rope taut), at rest. */
export function layOutBola(bola: Bola, from: readonly number[], to: readonly number[]): void {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const dz = to[2] - from[2];
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
  for (let i = 0; i < BOLA_PARTICLES; i++) {
    const d = (i * SEGMENT_LENGTH) / len;
    bola.p[i * 3] = from[0] + dx * d;
    bola.p[i * 3 + 1] = from[1] + dy * d;
    bola.p[i * 3 + 2] = from[2] + dz * d;
  }
  bola.v.fill(0);
  bola.t = 0;
  bola.still = 0;
}

/** Hangs the bola over a horizontal bar along X at (`x`, `y`, `z`): a ball on each side. */
export function drapeBola(bola: Bola, x: number, y: number, z: number, barRadius: number): void {
  const mid = (BOLA_PARTICLES - 1) / 2;
  const top = y + barRadius + ROPE_RADIUS;
  for (let i = 0; i < BOLA_PARTICLES; i++) {
    const along = Math.abs(i - mid) * SEGMENT_LENGTH;
    bola.p[i * 3] = x;
    bola.p[i * 3 + 1] = top - Math.max(0, along - barRadius);
    bola.p[i * 3 + 2] = z + (i < mid ? -1 : 1) * (barRadius + ROPE_RADIUS + (along > barRadius ? 0 : along - barRadius));
  }
  bola.v.fill(0);
  bola.still = 0;
}

/** Lays the bola flat on the ground along X, centred on (`x`, `z`). */
export function layBolaOnGround(bola: Bola, x: number, z: number): void {
  layOutBola(bola, [x - ROPE_LENGTH / 2, BALL_RADIUS, z], [x + ROPE_LENGTH / 2, BALL_RADIUS, z]);
}

// Scratch for the solver: previous positions, and which particles touched what this step.
const prev = new Float64Array(BOLA_FLOATS);
const touching = new Uint8Array(BOLA_PARTICLES);
const TOUCH_GROUND = 1;
const TOUCH_RUNG = 2;
const TOUCH_POST = 4;
// Contact normal of the last rung or post touched, per particle.
const normals = new Float64Array(BOLA_FLOATS);

function touch(i: number, kind: number, nx: number, ny: number, nz: number): void {
  touching[i] |= kind;
  normals[i * 3] = nx;
  normals[i * 3 + 1] = ny;
  normals[i * 3 + 2] = nz;
}

function solveRope(p: Float64Array, pinned: boolean): void {
  for (let i = 0; i < BOLA_SEGMENTS; i++) {
    const a = i * 3;
    const b = a + 3;
    const dx = p[b] - p[a];
    const dy = p[b + 1] - p[a + 1];
    const dz = p[b + 2] - p[a + 2];
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 1e-9) continue;
    const wa = pinned && i === 0 ? 0 : invMassOf(i);
    const wb = invMassOf(i + 1);
    const k = (len - SEGMENT_LENGTH) / (len * (wa + wb));
    p[a] += dx * k * wa;
    p[a + 1] += dy * k * wa;
    p[a + 2] += dz * k * wa;
    p[b] -= dx * k * wb;
    p[b + 1] -= dy * k * wb;
    p[b + 2] -= dz * k * wb;
  }
}

/** Keeps each ball out of each bar. */
function solveBalls(p: Float64Array, pinned: boolean): void {
  for (let i = pinned ? BOLA_PARTICLES - 1 : 0; i < BOLA_PARTICLES; i += BOLA_PARTICLES - 1) {
    const o = i * 3;
    for (const bar of BARS) {
      const ex = bar.bx - bar.ax;
      const ey = bar.by - bar.ay;
      const ez = bar.bz - bar.az;
      let s = ((p[o] - bar.ax) * ex + (p[o + 1] - bar.ay) * ey + (p[o + 2] - bar.az) * ez) / (ex * ex + ey * ey + ez * ez);
      s = s < 0 ? 0 : s > 1 ? 1 : s;
      const dx = p[o] - (bar.ax + ex * s);
      const dy = p[o + 1] - (bar.ay + ey * s);
      const dz = p[o + 2] - (bar.az + ez * s);
      const reach = bar.radius + BALL_RADIUS;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq >= reach * reach || distSq < 1e-12) continue;
      const dist = Math.sqrt(distSq);
      const push = (reach - dist) / dist;
      p[o] += dx * push;
      p[o + 1] += dy * push;
      p[o + 2] += dz * push;
      touch(i, bar.rung ? TOUCH_RUNG : TOUCH_POST, dx / dist, dy / dist, dz / dist);
    }
  }
}

/** Keeps each rope segment out of each bar: closest points of two line segments, pushed apart. */
function solveSegments(p: Float64Array, pinned: boolean): void {
  for (let i = 0; i < BOLA_SEGMENTS; i++) {
    const a = i * 3;
    const b = a + 3;
    const d1x = p[b] - p[a];
    const d1y = p[b + 1] - p[a + 1];
    const d1z = p[b + 2] - p[a + 2];
    const aa = d1x * d1x + d1y * d1y + d1z * d1z;
    if (aa < 1e-12) continue;
    for (const bar of BARS) {
      const d2x = bar.bx - bar.ax;
      const d2y = bar.by - bar.ay;
      const d2z = bar.bz - bar.az;
      const rx = p[a] - bar.ax;
      const ry = p[a + 1] - bar.ay;
      const rz = p[a + 2] - bar.az;
      const ee = d2x * d2x + d2y * d2y + d2z * d2z;
      const f = d2x * rx + d2y * ry + d2z * rz;
      const c = d1x * rx + d1y * ry + d1z * rz;
      const bb = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = aa * ee - bb * bb;
      let s = denom > 1e-12 ? (bb * f - c * ee) / denom : 0;
      s = s < 0 ? 0 : s > 1 ? 1 : s;
      let t = (bb * s + f) / ee;
      if (t < 0) {
        t = 0;
        s = -c / aa;
      } else if (t > 1) {
        t = 1;
        s = (bb - c) / aa;
      }
      s = s < 0 ? 0 : s > 1 ? 1 : s;
      const dx = rx + d1x * s - d2x * t;
      const dy = ry + d1y * s - d2y * t;
      const dz = rz + d1z * s - d2z * t;
      const reach = bar.radius + ROPE_RADIUS;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq >= reach * reach || distSq < 1e-12) continue;
      const dist = Math.sqrt(distSq);
      const wa = (pinned && i === 0 ? 0 : invMassOf(i)) * (1 - s);
      const wb = invMassOf(i + 1) * s;
      const share = wa * (1 - s) + wb * s;
      if (share < 1e-9) continue;
      const push = (reach - dist) / (dist * share);
      p[a] += dx * push * wa;
      p[a + 1] += dy * push * wa;
      p[a + 2] += dz * push * wa;
      p[b] += dx * push * wb;
      p[b + 1] += dy * push * wb;
      p[b + 2] += dz * push * wb;
      const kind = bar.rung ? TOUCH_RUNG : TOUCH_POST;
      if (s < 0.999) touch(i, kind, dx / dist, dy / dist, dz / dist);
      if (s > 0.001) touch(i + 1, kind, dx / dist, dy / dist, dz / dist);
    }
  }
}

function solveGround(p: Float64Array, pinned: boolean): void {
  for (let i = pinned ? 1 : 0; i < BOLA_PARTICLES; i++) {
    const r = radiusOf(i);
    if (p[i * 3 + 1] < r) {
      p[i * 3 + 1] = r;
      touching[i] |= TOUCH_GROUND;
    }
  }
}

/**
 * Advances the bola by one fixed step. With `pin`, the first ball is held there (in a hand) and
 * the rest swings from it.
 */
export function stepBola(bola: Bola, pin?: readonly number[]): void {
  const { p, v } = bola;
  const dt = SIM_STEP_SEC;
  const pinned = pin !== undefined;
  const drag = 1 - AIR_DRAG_PER_SEC * dt;
  prev.set(p);
  touching.fill(0);

  for (let i = pinned ? 1 : 0; i < BOLA_PARTICLES; i++) {
    const o = i * 3;
    v[o] *= drag;
    v[o + 1] = (v[o + 1] - GRAVITY * dt) * drag;
    v[o + 2] *= drag;
    p[o] += v[o] * dt;
    p[o + 1] += v[o + 1] * dt;
    p[o + 2] += v[o + 2] * dt;
  }
  if (pin) {
    p[0] = pin[0];
    p[1] = pin[1];
    p[2] = pin[2];
  }

  for (let n = 0; n < SOLVER_ITERATIONS; n++) {
    solveRope(p, pinned);
    solveBalls(p, pinned);
    solveSegments(p, pinned);
    solveGround(p, pinned);
  }

  let onRung = false;
  for (let i = 1; i < BOLA_PARTICLES - 1; i++) if (touching[i] & TOUCH_RUNG) onRung = true;
  const keep = onRung ? 1 - WRAP_DAMPING_PER_SEC * dt : 1;

  let fastest = 0;
  for (let i = 0; i < BOLA_PARTICLES; i++) {
    const o = i * 3;
    const before = v[o + 1];
    let vx = (p[o] - prev[o]) / dt;
    let vy = (p[o + 1] - prev[o + 1]) / dt;
    let vz = (p[o + 2] - prev[o + 2]) / dt;
    if (touching[i] & TOUCH_GROUND) {
      // A ball that came down hard hops; everything on the ground drags.
      if (isBall(i) && before < -0.6) vy = -before * GROUND_BOUNCE;
      vx *= GROUND_SLIDE;
      vz *= GROUND_SLIDE;
    }
    if (touching[i] & (TOUCH_RUNG | TOUCH_POST)) {
      const nx = normals[o];
      const ny = normals[o + 1];
      const nz = normals[o + 2];
      const into = v[o] * nx + v[o + 1] * ny + v[o + 2] * nz;
      const out = vx * nx + vy * ny + vz * nz;
      // A ball knocks off a bar; rope grips a rung (and slides freely down a post).
      const bounce = isBall(i) && into < -0.5 ? -into * RUNG_BOUNCE : out;
      const grips = (touching[i] & TOUCH_RUNG) !== 0 && !isBall(i);
      const slide = grips ? RUNG_SLIDE : 1;
      vx = (vx - out * nx) * slide + bounce * nx;
      vy = (vy - out * ny) * slide + bounce * ny;
      vz = (vz - out * nz) * slide + bounce * nz;
      if (grips) {
        // Take the slide back out of the position too, or the balls just drag the rope through.
        p[o] = prev[o] + vx * dt;
        p[o + 1] = prev[o + 1] + vy * dt;
        p[o + 2] = prev[o + 2] + vz * dt;
      }
    }
    vx *= keep;
    vy *= keep;
    vz *= keep;
    v[o] = vx;
    v[o + 1] = vy;
    v[o + 2] = vz;
    const speedSq = vx * vx + vy * vy + vz * vz;
    if (speedSq > fastest) fastest = speedSq;
  }

  bola.t += dt;
  bola.still = fastest < REST_SPEED * REST_SPEED ? bola.still + dt : 0;
}

/** Whether a thrown bola has come to rest (or run out of time). */
export function bolaSettled(bola: Bola): boolean {
  if (bola.t >= MAX_FLIGHT_SEC) return true;
  if (bola.t < MIN_FLIGHT_SEC) return false;
  // Far off the course it will never matter where it stops.
  if (bola.p[1] < BALL_RADIUS * 2 && bola.p[BOLA_FLOATS - 2] < BALL_RADIUS * 2 && bola.still >= REST_HOLD_SEC / 2) return true;
  return bola.still >= REST_HOLD_SEC;
}

/**
 * Where a bola that has come to rest is: 1..3 = hanging from that rung (1 is the bottom one),
 * 0 = it missed. Hanging means neither ball is on the ground and the rope lies on a rung.
 */
export function hangingRung(bola: Bola): number {
  const { p } = bola;
  const clear = BALL_RADIUS + 0.03;
  if (p[1] < clear || p[BOLA_FLOATS - 2] < clear) return 0;
  let best = 0;
  let bestDist = RUNG_RADIUS + ROPE_RADIUS + 0.02;
  for (let r = 0; r < RUNG_HEIGHTS.length; r++) {
    for (let i = 0; i < BOLA_PARTICLES; i++) {
      const x = p[i * 3];
      if (x < -RUNG_HALF_WIDTH - 0.03 || x > RUNG_HALF_WIDTH + 0.03) continue;
      const dy = p[i * 3 + 1] - RUNG_HEIGHTS[r];
      const dz = p[i * 3 + 2];
      const dist = Math.sqrt(dy * dy + dz * dz);
      if (dist < bestDist) {
        bestDist = dist;
        best = r + 1;
      }
    }
  }
  return best;
}

/** Runs a thrown bola until it settles and says where it ended up (see `hangingRung`). */
export function runToRest(bola: Bola): number {
  while (!bolaSettled(bola)) stepBola(bola);
  return hangingRung(bola);
}

function toWire(values: Float64Array, limit: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < BOLA_FLOATS; i++) {
    const n = Math.round(values[i] * 1000);
    out.push(n < -limit ? -limit : n > limit ? limit : n || 0);
  }
  return out;
}

/** A throw as it goes on the wire: whole millimetres and millimetres per second. */
export function bolaToWire(bola: Bola): { p: number[]; v: number[] } {
  return { p: toWire(bola.p, WIRE_POS_LIMIT), v: toWire(bola.v, WIRE_VEL_LIMIT) };
}

/**
 * Starts a flight from wire numbers. The thrower does this too (with what it is about to send),
 * so both players simulate from exactly the same state.
 */
export function bolaFromWire(bola: Bola, p: readonly number[], v: readonly number[]): void {
  for (let i = 0; i < BOLA_FLOATS; i++) {
    bola.p[i] = p[i] / 1000;
    bola.v[i] = v[i] / 1000;
  }
  bola.t = 0;
  bola.still = 0;
}
