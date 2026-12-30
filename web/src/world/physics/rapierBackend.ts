/**
 * Rapier 3D (Rust compiled to WebAssembly) behind the `PhysicsBackend` interface, for stacks and
 * anything that needs real rigid bodies. The engine is a few megabytes, so it is imported only when
 * a room first asks for `rapier` and lives in its own chunk.
 *
 * Shapes: box, sphere, cylinder, capsule and cone map one to one; a torus is a ring of
 * `TORUS_SEGMENTS` capsules, so things do pass through its hole. Bounce and friction combine as in
 * the simple solver (the bouncier and the more slippery body decide), so a swap keeps the feel.
 *
 * Steps are the frame's time divided evenly into parts of at most 1/90 s, usually one per frame.
 * There is no leftover time to smooth over, and a headset pays for one solve per frame.
 * While nothing was changed, no kinematic body is driven and every dynamic body sleeps, nothing is solved.
 *
 * `params`: `iterations` (1..32, default 4), the solver iterations per step.
 */
import type * as Rapier from '@dimforge/rapier3d-compat';
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { BodyPose, PhysicsBackend, PhysicsConfig, PhysicsContact, WorldBody, WorldShape } from '../types.ts';

type RapierModule = typeof Rapier;

const MAX_STEP_SEC = 1 / 90;
/** Shorter steps (deep slow motion) are saved up until they amount to this. */
const MIN_STEP_SEC = 1 / 2000;
/** A slow frame is not made slower still: more time than these steps cover is dropped. */
const MAX_STEPS = 4;
/** A kinematic body that jumps further than this in one call was teleported, not swung. */
const TELEPORT_M = 0.75;
const TORUS_SEGMENTS = 12;
const FLOOR_HALF_THICKNESS_M = 5;
const FLOOR_HALF_SIZE_M = 500;

let loading: Promise<RapierModule> | null = null;

function loadRapier(): Promise<RapierModule> {
  loading ??= import('@dimforge/rapier3d-compat')
    .then(async (module) => {
      await module.init();
      return module;
    })
    .catch((err: unknown) => {
      loading = null; // A failed download may work next time.
      throw err;
    });
  return loading;
}

interface RapierBody {
  id: string;
  type: WorldBody['type'];
  body: Rapier.RigidBody;
  collider: Rapier.Collider;
  /** What the collider was built from; a change needs a new one. */
  shapeKey: string;
  sensor: boolean;
  from: Vec3Tuple;
  fromRot: QuatTuple;
  target: Vec3Tuple;
  targetRot: QuatTuple;
}

const NO_CONTACTS: PhysicsContact[] = [];

function finite(v: Readonly<ArrayLike<number>>): boolean {
  for (let i = 0; i < v.length; i++) if (!Number.isFinite(v[i])) return false;
  return true;
}

class RapierBackend implements PhysicsBackend {
  readonly engine = 'rapier';

  private readonly rapier: RapierModule;
  private readonly world: Rapier.World;
  private readonly events: Rapier.EventQueue;
  private readonly byId = new Map<string, RapierBody>();
  private readonly byCollider = new Map<number, RapierBody>();
  private readonly dynamicBodies = new Set<RapierBody>();
  /** Kinematic bodies with somewhere to be driven to by the next step. */
  private readonly kinematicTargets = new Set<RapierBody>();
  /** Something changed since the last step, so sleeping bodies may not say all. */
  private dirty = true;
  private floorCollider: Rapier.Collider | null = null;
  private contacts: PhysicsContact[] = [];
  private timeScale = 1;
  private pendingSec = 0;
  private readonly vec: Rapier.Vector;
  private readonly quat: Rapier.Quaternion;

  constructor(rapier: RapierModule, config: PhysicsConfig) {
    this.rapier = rapier;
    this.vec = new rapier.Vector3(0, 0, 0);
    this.quat = new rapier.Quaternion(0, 0, 0, 1);
    this.world = new rapier.World(new rapier.Vector3(0, 0, 0));
    this.events = new rapier.EventQueue(false);
    this.configure(config);
  }

  configure(config: PhysicsConfig): void {
    const { rapier, world } = this;
    this.dirty = true;
    world.gravity = new rapier.Vector3(...config.gravity);
    this.timeScale = Math.max(0, config.time_scale ?? 1);
    const iterations = config.params?.iterations;
    world.numSolverIterations =
      typeof iterations === 'number' && Number.isFinite(iterations) ? Math.max(1, Math.min(32, Math.round(iterations))) : 4;
    if (config.floor ?? true) {
      this.floorCollider ??= world.createCollider(
        rapier.ColliderDesc.cuboid(FLOOR_HALF_SIZE_M, FLOOR_HALF_THICKNESS_M, FLOOR_HALF_SIZE_M)
          .setTranslation(0, -FLOOR_HALF_THICKNESS_M, 0)
          .setRestitution(0)
          .setFriction(2)
          .setFrictionCombineRule(rapier.CoefficientCombineRule.Min)
          .setRestitutionCombineRule(rapier.CoefficientCombineRule.Max),
      );
    } else if (this.floorCollider) {
      world.removeCollider(this.floorCollider, true);
      this.floorCollider = null;
    }
    for (const entry of this.byId.values()) if (entry.type === 'dynamic') entry.body.wakeUp();
  }

  addBody(id: string, spec: WorldBody, shape: WorldShape, scale: number, pose: BodyPose): void {
    const { rapier, world } = this;
    const sensor = spec.sensor ?? false;
    const shapeKey = `${shape.kind}:${shape.size.join(',')}:${scale}:${sensor}`;
    const type = this.bodyType(spec.type);
    let entry = this.byId.get(id);
    if (entry && entry.shapeKey !== shapeKey) {
      this.removeBody(id);
      entry = undefined;
    }
    if (entry) {
      // Changed in place, so what it is already touching is not reported again.
      if (entry.type !== spec.type) entry.body.setBodyType(type, true);
      entry.type = spec.type;
      this.kinematicTargets.delete(entry);
    } else {
      const body = world.createRigidBody(new rapier.RigidBodyDesc(type).setCcdEnabled(spec.type === 'dynamic'));
      const types = rapier.ActiveCollisionTypes;
      const desc = this.colliderFor(shape, scale)
        .setSensor(sensor)
        .setActiveEvents(rapier.ActiveEvents.COLLISION_EVENTS)
        .setActiveCollisionTypes(types.DEFAULT | types.KINEMATIC_KINEMATIC | types.KINEMATIC_FIXED)
        .setFrictionCombineRule(rapier.CoefficientCombineRule.Min)
        .setRestitutionCombineRule(rapier.CoefficientCombineRule.Max);
      const collider = world.createCollider(desc, body);
      entry = {
        id,
        type: spec.type,
        body,
        collider,
        shapeKey,
        sensor,
        from: [0, 0, 0],
        fromRot: [0, 0, 0, 1],
        target: [0, 0, 0],
        targetRot: [0, 0, 0, 1],
      };
      this.byId.set(id, entry);
      this.byCollider.set(collider.handle, entry);
    }
    this.dirty = true;
    if (spec.type === 'dynamic') this.dynamicBodies.add(entry);
    else this.dynamicBodies.delete(entry);
    const { body, collider } = entry;
    collider.setMass(Math.max(1e-6, spec.mass ?? 1));
    collider.setRestitution(spec.restitution ?? 0.3);
    collider.setFriction(spec.friction ?? 0.6);
    body.setLinearDamping(spec.linear_damping ?? 0.05);
    body.setAngularDamping(spec.angular_damping ?? 0.05);
    body.setGravityScale(spec.gravity_scale ?? 1, true);
    body.enableCcd(spec.type === 'dynamic');
    body.setTranslation(this.toVec(pose.pos), true);
    body.setRotation(this.toQuat(pose.rot), true);
    if (spec.type !== 'dynamic') return;
    body.setLinvel(this.toVec(pose.linvel), true);
    body.setAngvel(this.toVec(pose.angvel), true);
    if (pose.sleeping && !pose.linvel.some(Boolean) && !pose.angvel.some(Boolean)) body.sleep();
  }

  removeBody(id: string): void {
    const entry = this.byId.get(id);
    if (!entry) return;
    this.byId.delete(id);
    this.byCollider.delete(entry.collider.handle);
    this.dynamicBodies.delete(entry);
    this.kinematicTargets.delete(entry);
    this.dirty = true;
    this.world.removeRigidBody(entry.body);
  }

  setPose(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void {
    const entry = this.byId.get(id);
    if (!entry || !finite(pos) || !finite(rot)) return;
    const { body } = entry;
    if (entry.type === 'kinematic') {
      const at = body.translation(this.vec);
      const far = Math.max(Math.abs(pos[0] - at.x), Math.abs(pos[1] - at.y), Math.abs(pos[2] - at.z));
      if (far <= TELEPORT_M && this.timeScale > 0) {
        for (let i = 0; i < 3; i++) entry.target[i] = pos[i];
        for (let i = 0; i < 4; i++) entry.targetRot[i] = rot[i];
        this.kinematicTargets.add(entry);
        return;
      }
      this.kinematicTargets.delete(entry);
    }
    this.dirty = true;
    body.setTranslation(this.toVec(pos), true);
    body.setRotation(this.toQuat(rot), true);
  }

  /** Does nothing to a fixed or kinematic body. */
  setVelocity(id: string, linvel: Readonly<Vec3Tuple>, angvel: Readonly<Vec3Tuple>): void {
    const entry = this.byId.get(id);
    if (!entry || entry.type !== 'dynamic' || !finite(linvel) || !finite(angvel)) return;
    this.dirty = true;
    entry.body.setLinvel(this.toVec(linvel), true);
    entry.body.setAngvel(this.toVec(angvel), true);
  }

  applyImpulse(id: string, impulse: Readonly<Vec3Tuple>): void {
    const entry = this.byId.get(id);
    if (entry?.type !== 'dynamic' || !finite(impulse)) return;
    this.dirty = true;
    entry.body.applyImpulse(this.toVec(impulse), true);
  }

  step(dtSec: number): void {
    if (!(dtSec > 0)) return;
    if (this.atRest()) {
      this.pendingSec = 0;
      return;
    }
    this.pendingSec = Math.min(this.pendingSec + dtSec * this.timeScale, MAX_STEPS * MAX_STEP_SEC);
    if (this.pendingSec < MIN_STEP_SEC) return;
    const steps = Math.max(1, Math.ceil(this.pendingSec / MAX_STEP_SEC - 1e-6));
    this.world.timestep = this.pendingSec / steps;
    this.pendingSec = 0;
    const driving = this.kinematicTargets.size > 0;
    for (const entry of this.kinematicTargets) {
      const at = entry.body.translation(this.vec);
      entry.from[0] = at.x;
      entry.from[1] = at.y;
      entry.from[2] = at.z;
      const r = entry.body.rotation(this.quat);
      const same = r.x * entry.targetRot[0] + r.y * entry.targetRot[1] + r.z * entry.targetRot[2] + r.w * entry.targetRot[3];
      const sign = same < 0 ? -1 : 1;
      entry.fromRot[0] = r.x * sign;
      entry.fromRot[1] = r.y * sign;
      entry.fromRot[2] = r.z * sign;
      entry.fromRot[3] = r.w * sign;
    }
    for (let i = 1; i <= steps; i++) {
      this.driveKinematics(i / steps);
      this.world.step(this.events);
      this.events.drainCollisionEvents(this.onCollision);
    }
    this.kinematicTargets.clear();
    // A driven body keeps its velocity until one more step finds it standing.
    this.dirty = driving;
  }

  readBody(id: string, out: BodyPose): boolean {
    const entry = this.byId.get(id);
    if (!entry) return false;
    const { body } = entry;
    const driven = this.kinematicTargets.has(entry);
    if (driven) {
      for (let i = 0; i < 3; i++) out.pos[i] = entry.target[i];
      for (let i = 0; i < 4; i++) out.rot[i] = entry.targetRot[i];
    } else {
      const p = body.translation(this.vec);
      out.pos[0] = p.x;
      out.pos[1] = p.y;
      out.pos[2] = p.z;
      const r = body.rotation(this.quat);
      out.rot[0] = r.x;
      out.rot[1] = r.y;
      out.rot[2] = r.z;
      out.rot[3] = r.w;
    }
    const v = body.linvel(this.vec);
    out.linvel[0] = v.x;
    out.linvel[1] = v.y;
    out.linvel[2] = v.z;
    const w = body.angvel(this.vec);
    out.angvel[0] = w.x;
    out.angvel[1] = w.y;
    out.angvel[2] = w.z;
    out.sleeping = entry.type === 'dynamic' ? body.isSleeping() : !driven;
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
    this.byCollider.clear();
    this.dynamicBodies.clear();
    this.kinematicTargets.clear();
    this.contacts = [];
    this.events.free();
    this.world.free();
  }

  private readonly onCollision = (h1: number, h2: number, started: boolean): void => {
    const a = this.byCollider.get(h1);
    const b = this.byCollider.get(h2);
    if (!a || !b) return; // The floor, or a body removed since.
    if (a.sensor || b.sensor) this.contacts.push({ kind: started ? 'enter' : 'leave', a: a.id, b: b.id });
    else if (started) this.contacts.push({ kind: 'contact', a: a.id, b: b.id });
  };

  /** Whether a step would change nothing. */
  private atRest(): boolean {
    if (this.dirty || this.kinematicTargets.size > 0) return false;
    for (const { body } of this.dynamicBodies) if (!body.isSleeping()) return false;
    return true;
  }

  private driveKinematics(t: number): void {
    const s = 1 - t;
    for (const entry of this.kinematicTargets) {
      const { from, fromRot, target, targetRot, body } = entry;
      this.vec.x = from[0] * s + target[0] * t;
      this.vec.y = from[1] * s + target[1] * t;
      this.vec.z = from[2] * s + target[2] * t;
      body.setNextKinematicTranslation(this.vec);
      const x = fromRot[0] * s + targetRot[0] * t;
      const y = fromRot[1] * s + targetRot[1] * t;
      const z = fromRot[2] * s + targetRot[2] * t;
      const w = fromRot[3] * s + targetRot[3] * t;
      const len = Math.sqrt(x * x + y * y + z * z + w * w) || 1;
      this.quat.x = x / len;
      this.quat.y = y / len;
      this.quat.z = z / len;
      this.quat.w = w / len;
      body.setNextKinematicRotation(this.quat);
    }
  }

  private toVec(v: Readonly<Vec3Tuple>): Rapier.Vector {
    this.vec.x = v[0];
    this.vec.y = v[1];
    this.vec.z = v[2];
    return this.vec;
  }

  private toQuat(q: Readonly<QuatTuple>): Rapier.Quaternion {
    this.quat.x = q[0];
    this.quat.y = q[1];
    this.quat.z = q[2];
    this.quat.w = q[3];
    return this.quat;
  }

  private bodyType(type: WorldBody['type']): Rapier.RigidBodyType {
    const types = this.rapier.RigidBodyType;
    if (type === 'dynamic') return types.Dynamic;
    return type === 'fixed' ? types.Fixed : types.KinematicPositionBased;
  }

  private colliderFor(shape: WorldShape, scale: number): Rapier.ColliderDesc {
    const { ColliderDesc } = this.rapier;
    const [a = 0.1, b = a, c = a] = shape.size.map((v) => v * scale);
    switch (shape.kind) {
      case 'box':
        return ColliderDesc.cuboid(a / 2, b / 2, c / 2);
      case 'sphere':
        return ColliderDesc.ball(a);
      case 'cylinder':
        return ColliderDesc.cylinder(b / 2, a);
      case 'cone':
        return ColliderDesc.cone(b / 2, a);
      case 'capsule':
        // Rapier's half height leaves out the caps. Without a straight part it is a ball.
        return b / 2 > a ? ColliderDesc.capsule(b / 2 - a, a) : ColliderDesc.ball(a);
      case 'torus':
        return this.torus(a, b);
    }
  }

  private torus(radius: number, tube: number): Rapier.ColliderDesc {
    const { ColliderDesc, Capsule, Quaternion, Vector3 } = this.rapier;
    const half = Math.PI / TORUS_SEGMENTS;
    const shapes: Rapier.Shape[] = [];
    const positions: Rapier.Vector[] = [];
    const rotations: Rapier.Rotation[] = [];
    for (let i = 0; i < TORUS_SEGMENTS; i++) {
      const angle = 2 * half * i;
      shapes.push(new Capsule(radius * Math.sin(half), tube));
      const mid = radius * Math.cos(half);
      positions.push(new Vector3(mid * Math.cos(angle), 0, mid * Math.sin(angle)));
      // Turns the capsule's +Y axis onto the tangent (-sin, 0, cos).
      const s = Math.SQRT1_2;
      rotations.push(new Quaternion(Math.cos(angle) * s, 0, Math.sin(angle) * s, s));
    }
    return ColliderDesc.compound(shapes, positions, rotations);
  }
}

/** Loads the engine on first use. */
export async function createRapierBackend(config: PhysicsConfig): Promise<PhysicsBackend> {
  return new RapierBackend(await loadRapier(), config);
}
