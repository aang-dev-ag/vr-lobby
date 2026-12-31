/**
 * Box3D (Erin Catto's 3D engine, C compiled to WebAssembly by `box3d.js`) behind the
 * `PhysicsBackend` interface. A spike: the engine is at 0.1 and the binding is a community one.
 * It is imported only when a room first asks for `box3d` and lives in its own chunk.
 *
 * Shapes: box, sphere and capsule map one to one; a cylinder and a cone are convex hulls with
 * `HULL_SIDES` sides, so they roll in small steps; a torus is a ring of `TORUS_SEGMENTS` capsules.
 * A body may so have several shapes, and touches are counted per pair of bodies, not of shapes.
 *
 * Bounce combines as in the other engines (the bouncier body decides). Friction does not: Box3D
 * takes the geometric mean of the two, and the binding has no way to change that.
 *
 * Steps are the frame's time divided evenly into parts of at most 1/90 s, as with Rapier.
 *
 * `params`: `substeps` (1..16, default 4), the solver's sub-steps per step; `rolling_resistance`
 * (0..1, default 0), which brings rolling things to rest.
 */
import type * as Box3D from 'box3d.js';
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { BodyPose, PhysicsBackend, PhysicsConfig, PhysicsContact, WorldBody, WorldShape } from '../types.ts';

type Module = Box3D.Box3DModule;

const MAX_STEP_SEC = 1 / 90;
/** Shorter steps (deep slow motion) are saved up until they amount to this. */
const MIN_STEP_SEC = 1 / 2000;
const MAX_STEPS = 8;
/** A kinematic body that jumps further than this in one call was teleported, not swung. */
const TELEPORT_M = 0.75;
const TORUS_SEGMENTS = 12;
const HULL_SIDES = 16;
const FLOOR_HALF_THICKNESS_M = 5;
const FLOOR_HALF_SIZE_M = 500;
/** Impacts slower than this do not bounce, as in the simple solver. */
const RESTITUTION_THRESHOLD = 0.2;
/** World steps after a body changed type during which its old touches are not reported again. */
const MUTE_STEPS = 3;

let loading: Promise<Module> | null = null;

function loadBox3d(): Promise<Module> {
  loading ??= import('box3d.js')
    .then((module) => module.default())
    .catch((err: unknown) => {
      loading = null; // A failed download may work next time.
      throw err;
    });
  return loading;
}

interface Entry {
  id: string;
  type: WorldBody['type'];
  body: Box3D.b3BodyId;
  shapes: Box3D.b3ShapeId[];
  hull: Box3D.b3HullData | null;
  /** What the shapes were built from; a change needs new ones. */
  shapeKey: string;
  sensor: boolean;
  hasTarget: boolean;
  /** A kinematic body that was given a velocity to reach its target, and has to be stopped. */
  moving: boolean;
  from: Vec3Tuple;
  fromRot: QuatTuple;
  target: Vec3Tuple;
  targetRot: QuatTuple;
  /** Ids it touched when it changed type, and for how many more steps that counts. */
  muted: Set<string> | null;
  muteSteps: number;
}

const NO_CONTACTS: PhysicsContact[] = [];
const ZERO: Vec3Tuple = [0, 0, 0];

function finite(v: Readonly<ArrayLike<number>>): boolean {
  for (let i = 0; i < v.length; i++) if (!Number.isFinite(v[i])) return false;
  return true;
}

function clampParam(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

const shapeKeyOf = (shape: Box3D.b3ShapeId): string => `${shape.index1}:${shape.generation}`;

class Box3dBackend implements PhysicsBackend {
  readonly engine = 'box3d';

  private readonly b3: Module;
  private readonly world: Box3D.b3WorldId;
  private readonly events: Box3D.EventsBuffer;
  private readonly touch: Box3D.ContactTouchEvent;
  private readonly sense: Box3D.SensorTouchEvent;
  private readonly byId = new Map<string, Entry>();
  private readonly byShape = new Map<string, Entry>();
  /** Touching pairs of shapes per pair of bodies, under "a\nb" with a < b. */
  private readonly pairs = new Map<string, number>();
  private floor: Box3D.b3BodyId | null = null;
  private contacts: PhysicsContact[] = [];
  private timeScale = 1;
  private substeps = 4;
  private rollingResistance = 0;
  private pendingSec = 0;
  private readonly vec: Vec3Tuple = [0, 0, 0];
  private readonly quat: QuatTuple = [0, 0, 0, 1];
  private readonly transform: Box3D.b3Transform = { position: [0, 0, 0], quaternion: [0, 0, 0, 1] };

  constructor(b3: Module, config: PhysicsConfig) {
    this.b3 = b3;
    const def = b3.b3DefaultWorldDef();
    def.gravity = [0, 0, 0];
    def.restitutionThreshold = RESTITUTION_THRESHOLD;
    this.world = b3.b3CreateWorld(def);
    this.events = b3.createEventsBuffer();
    this.touch = b3.createContactTouchEvent();
    this.sense = b3.createSensorTouchEvent();
    this.configure(config);
  }

  configure(config: PhysicsConfig): void {
    const { b3 } = this;
    b3.b3World_SetGravity(this.world, [...config.gravity]);
    this.timeScale = Math.max(0, config.time_scale ?? 1);
    this.substeps = Math.round(clampParam(config.params?.substeps, 1, 16, 4));
    const rolling = clampParam(config.params?.rolling_resistance, 0, 1, 0);
    if (rolling !== this.rollingResistance) {
      this.rollingResistance = rolling;
      for (const entry of this.byId.values()) {
        for (const shape of entry.shapes) {
          const material = b3.b3Shape_GetSurfaceMaterial(shape);
          material.rollingResistance = rolling;
          b3.b3Shape_SetSurfaceMaterial(shape, material);
        }
      }
    }
    if (config.floor ?? true) {
      if (!this.floor) {
        const bodyDef = b3.b3DefaultBodyDef();
        bodyDef.position = [0, -FLOOR_HALF_THICKNESS_M, 0];
        this.floor = b3.b3CreateBody(this.world, bodyDef);
        const shapeDef = b3.b3DefaultShapeDef();
        // Friction is the geometric mean of the two, so 1 here leaves the root of the body's own.
        shapeDef.baseMaterial.friction = 1;
        shapeDef.baseMaterial.restitution = 0;
        b3.b3CreateBoxShape(this.floor, shapeDef, FLOOR_HALF_SIZE_M, FLOOR_HALF_THICKNESS_M, FLOOR_HALF_SIZE_M);
      }
    } else if (this.floor) {
      b3.b3DestroyBody(this.floor);
      this.floor = null;
    }
    for (const entry of this.byId.values()) if (entry.type === 'dynamic') b3.b3Body_SetAwake(entry.body, true);
  }

  addBody(id: string, spec: WorldBody, shape: WorldShape, scale: number, pose: BodyPose): void {
    const { b3 } = this;
    const sensor = spec.sensor ?? false;
    const shapeKey = `${shape.kind}:${shape.size.join(',')}:${scale}:${sensor}`;
    let entry = this.byId.get(id);
    if (entry && entry.shapeKey !== shapeKey) {
      this.removeBody(id);
      entry = undefined;
    }
    if (entry) {
      // Changed in place. Box3D makes the contacts of a body anew when its type changes, so what
      // it touches now is kept from being reported a second time.
      if (entry.type !== spec.type) {
        entry.muted = this.touching(id);
        entry.muteSteps = MUTE_STEPS;
        b3.b3Body_SetType(entry.body, this.bodyType(spec.type));
      }
      entry.type = spec.type;
      entry.hasTarget = false;
      entry.moving = false;
    } else {
      const bodyDef = b3.b3DefaultBodyDef();
      bodyDef.type = this.bodyType(spec.type);
      bodyDef.position = [...pose.pos];
      bodyDef.rotation = [...pose.rot];
      const body = b3.b3CreateBody(this.world, bodyDef);
      entry = {
        id,
        type: spec.type,
        body,
        shapes: [],
        hull: null,
        shapeKey,
        sensor,
        hasTarget: false,
        moving: false,
        from: [0, 0, 0],
        fromRot: [0, 0, 0, 1],
        target: [0, 0, 0],
        targetRot: [0, 0, 0, 1],
        muted: null,
        muteSteps: 0,
      };
      this.createShapes(entry, shape, scale);
      this.byId.set(id, entry);
      for (const made of entry.shapes) this.byShape.set(shapeKeyOf(made), entry);
    }
    const { body } = entry;
    for (const made of entry.shapes) {
      b3.b3Shape_SetRestitution(made, spec.restitution ?? 0.3);
      b3.b3Shape_SetFriction(made, spec.friction ?? 0.6);
    }
    this.setMass(entry, Math.max(1e-6, spec.mass ?? 1));
    b3.b3Body_SetLinearDamping(body, spec.linear_damping ?? 0.05);
    b3.b3Body_SetAngularDamping(body, spec.angular_damping ?? 0.05);
    b3.b3Body_SetGravityScale(body, spec.gravity_scale ?? 1);
    b3.b3Body_SetTransform(body, this.toVec(pose.pos), this.toQuat(pose.rot));
    if (spec.type !== 'dynamic') {
      b3.b3Body_SetLinearVelocity(body, ZERO);
      b3.b3Body_SetAngularVelocity(body, ZERO);
      return;
    }
    b3.b3Body_SetLinearVelocity(body, this.toVec(pose.linvel));
    b3.b3Body_SetAngularVelocity(body, this.toVec(pose.angvel));
    const asleep = pose.sleeping && !pose.linvel.some(Boolean) && !pose.angvel.some(Boolean);
    b3.b3Body_SetAwake(body, !asleep);
  }

  removeBody(id: string): void {
    const entry = this.byId.get(id);
    if (!entry) return;
    this.byId.delete(id);
    for (const shape of entry.shapes) this.byShape.delete(shapeKeyOf(shape));
    for (const key of [...this.pairs.keys()]) {
      const cut = key.indexOf('\n');
      if (key.slice(0, cut) === id || key.slice(cut + 1) === id) this.pairs.delete(key);
    }
    this.b3.b3DestroyBody(entry.body);
    if (entry.hull) this.b3.b3DestroyHull(entry.hull);
  }

  setPose(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void {
    const entry = this.byId.get(id);
    if (!entry || !finite(pos) || !finite(rot)) return;
    const { b3 } = this;
    const { body } = entry;
    if (entry.type === 'kinematic') {
      const at = b3.b3Body_GetPosition(this.vec, body);
      const far = Math.max(Math.abs(pos[0] - at[0]), Math.abs(pos[1] - at[1]), Math.abs(pos[2] - at[2]));
      if (far <= TELEPORT_M && this.timeScale > 0) {
        for (let i = 0; i < 3; i++) entry.target[i] = pos[i];
        for (let i = 0; i < 4; i++) entry.targetRot[i] = rot[i];
        entry.hasTarget = true;
        return;
      }
      entry.hasTarget = false;
    }
    b3.b3Body_SetTransform(body, this.toVec(pos), this.toQuat(rot));
    if (entry.type === 'dynamic') b3.b3Body_SetAwake(body, true);
  }

  /** Does nothing to a fixed or kinematic body. */
  setVelocity(id: string, linvel: Readonly<Vec3Tuple>, angvel: Readonly<Vec3Tuple>): void {
    const entry = this.byId.get(id);
    if (!entry || entry.type !== 'dynamic' || !finite(linvel) || !finite(angvel)) return;
    this.b3.b3Body_SetLinearVelocity(entry.body, this.toVec(linvel));
    this.b3.b3Body_SetAngularVelocity(entry.body, this.toVec(angvel));
    this.b3.b3Body_SetAwake(entry.body, true);
  }

  applyImpulse(id: string, impulse: Readonly<Vec3Tuple>): void {
    const entry = this.byId.get(id);
    if (entry?.type === 'dynamic' && finite(impulse)) {
      this.b3.b3Body_ApplyLinearImpulseToCenter(entry.body, this.toVec(impulse), true);
    }
  }

  step(dtSec: number): void {
    if (!(dtSec > 0)) return;
    this.pendingSec = Math.min(this.pendingSec + dtSec * this.timeScale, MAX_STEPS * MAX_STEP_SEC);
    if (this.pendingSec < MIN_STEP_SEC) return;
    const { b3 } = this;
    const steps = Math.max(1, Math.ceil(this.pendingSec / MAX_STEP_SEC - 1e-6));
    const h = this.pendingSec / steps;
    this.pendingSec = 0;
    for (const entry of this.byId.values()) {
      if (!entry.hasTarget) {
        if (entry.moving) {
          // Nobody moved it this frame: it stays where the last target put it.
          b3.b3Body_SetLinearVelocity(entry.body, ZERO);
          b3.b3Body_SetAngularVelocity(entry.body, ZERO);
          entry.moving = false;
        }
        continue;
      }
      const at = b3.b3Body_GetPosition(this.vec, entry.body);
      for (let i = 0; i < 3; i++) entry.from[i] = at[i];
      const r = b3.b3Body_GetRotation(this.quat, entry.body);
      const same = r[0] * entry.targetRot[0] + r[1] * entry.targetRot[1] + r[2] * entry.targetRot[2] + r[3] * entry.targetRot[3];
      const sign = same < 0 ? -1 : 1;
      for (let i = 0; i < 4; i++) entry.fromRot[i] = r[i] * sign;
    }
    for (let i = 1; i <= steps; i++) {
      this.driveKinematics(i / steps, h);
      b3.b3World_Step(this.world, h, this.substeps);
      this.readEvents();
    }
    for (const entry of this.byId.values()) entry.hasTarget = false;
  }

  readBody(id: string, out: BodyPose): boolean {
    const entry = this.byId.get(id);
    if (!entry) return false;
    const { b3 } = this;
    const { body } = entry;
    if (entry.hasTarget) {
      for (let i = 0; i < 3; i++) out.pos[i] = entry.target[i];
      for (let i = 0; i < 4; i++) out.rot[i] = entry.targetRot[i];
    } else {
      b3.b3Body_GetPosition(out.pos, body);
      b3.b3Body_GetRotation(out.rot, body);
    }
    b3.b3Body_GetLinearVelocity(out.linvel, body);
    b3.b3Body_GetAngularVelocity(out.angvel, body);
    out.sleeping = entry.type === 'dynamic' ? !b3.b3Body_IsAwake(body) : !entry.hasTarget;
    return true;
  }

  drainContacts(): PhysicsContact[] {
    if (this.contacts.length === 0) return NO_CONTACTS;
    const out = this.contacts;
    this.contacts = [];
    return out;
  }

  dispose(): void {
    const { b3 } = this;
    b3.destroyEventsBuffer(this.events);
    b3.b3DestroyWorld(this.world);
    for (const entry of this.byId.values()) if (entry.hull) b3.b3DestroyHull(entry.hull);
    this.byId.clear();
    this.byShape.clear();
    this.pairs.clear();
    this.contacts = [];
    this.floor = null;
  }

  private readEvents(): void {
    const { b3, events, touch, sense } = this;
    b3.getEvents(events, this.world);
    // Ends first: a pair that parts and meets again within one step stays one touch.
    for (let i = 0, n = b3.getNumContactEndEvents(events); i < n; i++) {
      b3.getContactEndEventAt(touch, events, i);
      this.onTouch(touch.shapeIdA, touch.shapeIdB, false, false);
    }
    for (let i = 0, n = b3.getNumSensorEndEvents(events); i < n; i++) {
      b3.getSensorEndEventAt(sense, events, i);
      this.onTouch(sense.sensorShapeId, sense.visitorShapeId, false, true);
    }
    for (let i = 0, n = b3.getNumContactBeginEvents(events); i < n; i++) {
      b3.getContactBeginEventAt(touch, events, i);
      this.onTouch(touch.shapeIdA, touch.shapeIdB, true, false);
    }
    for (let i = 0, n = b3.getNumSensorBeginEvents(events); i < n; i++) {
      b3.getSensorBeginEventAt(sense, events, i);
      this.onTouch(sense.sensorShapeId, sense.visitorShapeId, true, true);
    }
    for (const entry of this.byId.values()) {
      if (entry.muted && --entry.muteSteps <= 0) entry.muted = null;
    }
  }

  private onTouch(shapeA: Box3D.b3ShapeId, shapeB: Box3D.b3ShapeId, began: boolean, sensor: boolean): void {
    const a = this.byShape.get(shapeKeyOf(shapeA));
    const b = this.byShape.get(shapeKeyOf(shapeB));
    if (!a || !b || a === b) return; // The floor, or a body removed since.
    const key = a.id < b.id ? `${a.id}\n${b.id}` : `${b.id}\n${a.id}`;
    const count = this.pairs.get(key) ?? 0;
    if (began) {
      this.pairs.set(key, count + 1);
      if (count > 0) return;
      if (sensor) this.contacts.push({ kind: 'enter', a: a.id, b: b.id });
      else if (!a.muted?.has(b.id) && !b.muted?.has(a.id)) this.contacts.push({ kind: 'contact', a: a.id, b: b.id });
    } else if (count > 1) {
      this.pairs.set(key, count - 1);
    } else if (count === 1) {
      this.pairs.delete(key);
      if (sensor) this.contacts.push({ kind: 'leave', a: a.id, b: b.id });
    }
  }

  /** The ids of the bodies that `id` touches now. */
  private touching(id: string): Set<string> {
    const out = new Set<string>();
    for (const key of this.pairs.keys()) {
      const cut = key.indexOf('\n');
      const first = key.slice(0, cut);
      const second = key.slice(cut + 1);
      if (first === id) out.add(second);
      else if (second === id) out.add(first);
    }
    return out;
  }

  private driveKinematics(t: number, h: number): void {
    const s = 1 - t;
    const { transform } = this;
    for (const entry of this.byId.values()) {
      if (!entry.hasTarget) continue;
      const { from, fromRot, target, targetRot } = entry;
      for (let i = 0; i < 3; i++) transform.position[i] = from[i] * s + target[i] * t;
      const q = transform.quaternion;
      for (let i = 0; i < 4; i++) q[i] = fromRot[i] * s + targetRot[i] * t;
      const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
      for (let i = 0; i < 4; i++) q[i] /= len;
      this.b3.b3Body_SetTargetTransform(entry.body, transform, h, true);
      entry.moving = true;
    }
  }

  /** Gives the body the mass asked for, whatever its shapes weigh, by way of their density. */
  private setMass(entry: Entry, mass: number): void {
    const { b3 } = this;
    let now = 0;
    for (const shape of entry.shapes) now += b3.b3Shape_ComputeMassData(shape).mass;
    if (!(now > 0)) return;
    const last = entry.shapes.length - 1;
    entry.shapes.forEach((shape, i) => {
      b3.b3Shape_SetDensity(shape, (b3.b3Shape_GetDensity(shape) * mass) / now, i === last);
    });
  }

  private toVec(v: Readonly<Vec3Tuple>): Vec3Tuple {
    this.vec[0] = v[0];
    this.vec[1] = v[1];
    this.vec[2] = v[2];
    return this.vec;
  }

  private toQuat(q: Readonly<QuatTuple>): QuatTuple {
    this.quat[0] = q[0];
    this.quat[1] = q[1];
    this.quat[2] = q[2];
    this.quat[3] = q[3];
    return this.quat;
  }

  private bodyType(type: WorldBody['type']): Box3D.b3BodyType {
    const types = this.b3.b3BodyType;
    if (type === 'dynamic') return types.b3_dynamicBody;
    return type === 'fixed' ? types.b3_staticBody : types.b3_kinematicBody;
  }

  private createShapes(entry: Entry, shape: WorldShape, scale: number): void {
    const { b3 } = this;
    const { body, shapes } = entry;
    const def = b3.b3DefaultShapeDef();
    def.isSensor = entry.sensor;
    def.enableSensorEvents = true;
    def.enableContactEvents = true;
    def.baseMaterial.rollingResistance = this.rollingResistance;
    const [a = 0.1, b = a, c = a] = shape.size.map((v) => v * scale);
    const sphere = (): void => void shapes.push(b3.b3CreateSphereShape(body, def, { center: [0, 0, 0], radius: a }));
    const hull = (points: number[]): void => {
      entry.hull = b3.b3CreateHull(new Float32Array(points));
      if (entry.hull) shapes.push(b3.b3CreateHullShape(body, def, entry.hull));
      else shapes.push(b3.b3CreateBoxShape(body, def, a, b / 2, a)); // Too thin for a hull.
    };
    const ring = (y: number, points: number[] = []): number[] => {
      for (let i = 0; i < HULL_SIDES; i++) {
        const angle = (2 * Math.PI * i) / HULL_SIDES;
        points.push(a * Math.cos(angle), y, a * Math.sin(angle));
      }
      return points;
    };
    switch (shape.kind) {
      case 'box':
        shapes.push(b3.b3CreateBoxShape(body, def, a / 2, b / 2, c / 2));
        break;
      case 'sphere':
        sphere();
        break;
      case 'cylinder':
        hull(ring(b / 2, ring(-b / 2)));
        break;
      case 'cone':
        hull([...ring(-b / 2), 0, b / 2, 0]);
        break;
      case 'capsule': {
        // Without a straight part it is a ball.
        const half = b / 2 - a;
        if (half > 0) shapes.push(b3.b3CreateCapsuleShape(body, def, { center1: [0, -half, 0], center2: [0, half, 0], radius: a }));
        else sphere();
        break;
      }
      case 'torus': {
        const step = (2 * Math.PI) / TORUS_SEGMENTS;
        for (let i = 0; i < TORUS_SEGMENTS; i++) {
          const from = step * i;
          const to = from + step;
          shapes.push(
            b3.b3CreateCapsuleShape(body, def, {
              center1: [a * Math.cos(from), 0, a * Math.sin(from)],
              center2: [a * Math.cos(to), 0, a * Math.sin(to)],
              radius: b,
            }),
          );
        }
        break;
      }
    }
  }
}

/** Loads the engine on first use. */
export async function createBox3dBackend(config: PhysicsConfig): Promise<PhysicsBackend> {
  return new Box3dBackend(await loadBox3d(), config);
}
