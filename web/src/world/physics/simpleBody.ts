/** A body of the simple solver (simpleBackend.ts): its pose, speed and mass, and what a push does to it. */
import type { WorldBody } from '../types.ts';

export class SimBody {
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
  /** Kept by the grid (bodyGrid.ts). */
  cell = -1;
  slot = 0;
  order = 0;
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

  get isFloor(): boolean {
    return this.index === 0;
  }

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
