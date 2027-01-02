/** How a body of the simple solver (simpleBackend.ts) moves in one substep, and when it comes to rest. */
import type { SimBody } from './simpleBody.ts';

export const SIMPLE_SUBSTEP_SEC = 1 / 120;
const H = SIMPLE_SUBSTEP_SEC;
const SLEEP_LINEAR_MPS = 0.03;
const SLEEP_ANGULAR_RPS = 0.15;
const SLEEP_AFTER_SEC = 0.5;
const MAX_LINEAR_MPS = 100;
const MAX_ANGULAR_BOX_RPS = 60;
const MAX_ANGULAR_SPHERE_RPS = 400;

export function limitSpeed(body: SimBody): void {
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

/** Velocity that takes a driven body to its target over the time the target covers. */
export function aimKinematic(body: SimBody): void {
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
  limitSpeed(body);
}

/** Moves it by one substep; a driven body goes its share of the way to its target, with `left` substeps to go. */
export function move(body: SimBody, left: number): void {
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

/** Puts a body to sleep that has been still for long enough. */
export function rest(body: SimBody): void {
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
