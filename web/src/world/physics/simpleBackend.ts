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
 *
 * This file keeps the bodies and runs the substeps. A body is in simpleBody.ts and how it moves in simpleMotion.ts,
 * finding where two touch in simpleCollision.ts, the pairs that do in simplePairs.ts, and their impulses in
 * simpleSolver.ts.
 */
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import { shapeHalfExtents } from '../shapeMath.ts';
import type { BodyPose, PhysicsBackend, PhysicsConfig, PhysicsContact, WorldBody, WorldShape } from '../types.ts';
import { finite, NO_CONTACTS, numberParam, TELEPORT_M } from './backendShared.ts';
import { BodyGrid } from './bodyGrid.ts';
import { SimBody } from './simpleBody.ts';
import { collide, collideFloor, hit } from './simpleCollision.ts';
import { aimKinematic, limitSpeed, move, rest, SIMPLE_SUBSTEP_SEC } from './simpleMotion.ts';
import { type Pair, PairStore } from './simplePairs.ts';
import { advanceGaps, finish, prepare, solve, takeHit } from './simpleSolver.ts';

export { SIMPLE_SUBSTEP_SEC };
const H = SIMPLE_SUBSTEP_SEC;
/** Simulated time beyond this many substeps in one call is dropped, not caught up on. */
const MAX_SUBSTEPS = 16;
const RELAX_ITERATIONS = 2;
/** Contacts are looked for this much further than the bodies can move in a substep. */
const CONTACT_MARGIN_M = 0.004;
/** A sleeping body is woken by a neighbour moving faster than this. */
const WAKE_MPS = 0.1;

export class SimpleBackend implements PhysicsBackend {
  readonly engine = 'simple';

  private readonly byId = new Map<string, SimBody>();
  private readonly bodies: SimBody[] = [];
  private readonly grid = new BodyGrid<SimBody>();
  /** Those of the substep that are not fixed: of thousands of things in a room, most never move. */
  private readonly loose: SimBody[] = [];
  private readonly floorBody = new SimBody();
  private readonly pairs = new PairStore();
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
      this.pairs.wakeNeighbours(body);
    } else {
      body = new SimBody();
      body.id = id;
      body.index = this.nextIndex++;
      this.byId.set(id, body);
      body.order = this.bodies.length;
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
    // A fixed one is left out of the substeps, which do this for the others.
    body.updateMass();
  }

  removeBody(id: string): void {
    const body = this.byId.get(id);
    if (!body) return;
    this.pairs.wakeNeighbours(body);
    this.pairs.forget(body);
    this.byId.delete(id);
    this.grid.remove(body);
    this.bodies.splice(body.order, 1);
    for (let i = body.order; i < this.bodies.length; i++) this.bodies[i].order = i;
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
    this.pairs.wakeNeighbours(body);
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
      if (substeps > 0) aimKinematic(body);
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
    this.loose.length = 0;
    this.grid.clear();
    this.pairs.clear();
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
    limitSpeed(body);
    body.wake();
  }

  // --- One substep ---

  private substep(left: number): void {
    this.tick++;
    const { bodies, live, loose } = this;
    live.length = 0;
    loose.length = 0;
    /** The furthest an active body can get in this substep. */
    let furthest = 0;
    for (const body of bodies) {
      if (body.type !== 'fixed') loose.push(body);
      const before = body.active;
      body.active = body.fresh || (body.type === 'dynamic' ? !body.asleep : body.hasTarget);
      body.fresh = false;
      // One that was active until now may have moved before it came to rest.
      if (body.active || before) this.grid.place(body);
      if (body.active) furthest = Math.max(furthest, body.speedBound() * H);
    }
    this.findPairs(furthest);
    if (this.floor) {
      for (const body of loose) {
        if (!body.movable || body.sensor) continue;
        const margin = CONTACT_MARGIN_M + body.speedBound() * H;
        if (body.py - body.radius > margin) continue;
        collideFloor(body, margin);
        if (hit.count > 0) this.makeContact(this.floorBody, body);
      }
    }

    for (const body of loose) {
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
      limitSpeed(body);
    }

    for (const pair of live) prepare(pair);
    for (let i = 0; i < this.iterations; i++) {
      for (const pair of live) solve(pair, true);
    }
    for (const body of loose) move(body, left);
    for (const pair of live) advanceGaps(pair);
    for (let i = 0; i < RELAX_ITERATIONS; i++) {
      for (const pair of live) solve(pair, false);
    }
    for (const pair of live) if (finish(pair, this.rolling)) this.noteTouch(pair);
    for (const body of loose) if (body.type === 'dynamic') rest(body);
    this.pairs.expire(this.tick, this.contacts);
  }

  private findPairs(furthest: number): void {
    const { bodies } = this;
    for (const a of bodies) {
      if (!a.active) continue;
      const reachA = a.radius + a.speedBound() * H + CONTACT_MARGIN_M;
      for (const b of this.grid.near(bodies, a, reachA + furthest)) {
        if (b === a || (b.active && b.order < a.order)) continue; // Two active bodies meet once.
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
          const pair = this.pairs.of(first, second, this.tick);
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

  /** Turns the collision just found into a pair for the solver. */
  private makeContact(a: SimBody, b: SimBody): void {
    const pair = this.pairs.of(a, b, this.tick);
    takeHit(pair, this.tick);
    this.live.push(pair);
  }

  private noteTouch(pair: Pair): void {
    pair.lastTouch = this.tick;
    if (pair.touching) return;
    pair.touching = true;
    if (!pair.a.isFloor) this.contacts.push({ kind: 'contact', a: pair.a.id, b: pair.b.id });
  }
}

export function createSimpleBackend(config: PhysicsConfig): PhysicsBackend {
  return new SimpleBackend(config);
}
