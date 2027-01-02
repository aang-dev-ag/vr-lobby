/**
 * Box3D (Erin Catto's 3D engine, C compiled to WebAssembly by `box3d.js`) behind the
 * `PhysicsBackend` interface. It is what a room has unless another engine is chosen. The engine is at
 * 0.1 and the binding is a community one. It is imported when a room asks for it and lives in its own chunk.
 *
 * Shapes: box, sphere and capsule map one to one; a cylinder and a cone are convex hulls with
 * `HULL_SIDES` sides, so they roll in small steps; a torus is a ring of `TORUS_SEGMENTS` capsules.
 * A body may so have several shapes, and touches are counted per pair of bodies, not of shapes.
 *
 * Bounce combines as in the other engines (the bouncier body decides). Friction does not: Box3D
 * takes the geometric mean of the two, and the binding has no way to change that. `FLOOR_FRICTION` is
 * chosen so that a body of the usual friction slides on the floor as in the other engines.
 *
 * Calls into WebAssembly are what a room full of things costs here, so a body that sleeps is not asked
 * again where it is until the engine says that it moved, and no loop of a step runs over every body.
 *
 * Where a body is comes with the engine's move events, which are read without a call each.
 *
 * Steps are the frame's time divided evenly into parts of at most 1/90 s, as with Rapier. While more
 * than `CROWD` bodies move, the parts may be longer, so that a headset's frame is one step and not
 * two: finding the contacts, which each step does once, is most of the work in a pile.
 *
 * `params`: `substeps` (1..16, default 4), the solver's sub-steps per step; `rolling_resistance`
 * (0..1, default 0.0015), which brings rolling things to rest.
 */
import type * as Box3D from 'box3d.js';
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { BodyPose, PhysicsBackend, PhysicsConfig, PhysicsContact, WorldBody, WorldShape } from '../types.ts';
import { finite, NO_CONTACTS, numberParam, TELEPORT_M } from './backendShared.ts';

type Module = Box3D.Box3DModule;

const MAX_STEP_SEC = 1 / 90;
/** So many bodies awake are a crowd. Fewer cost little, and keep the finer steps. */
const CROWD = 100;
/** A body sent off at least this fast is a bullet: the engine then also looks for moving things in its way. */
const BULLET_MPS = 4;
/** One step for a frame at 60 Hz or faster, also where a frame takes a little longer than it should. */
const CROWD_STEP_SEC = 1 / 50;
/** Shorter steps (deep slow motion) are saved up until they amount to this. */
const MIN_STEP_SEC = 1 / 2000;
const MAX_STEPS = 8;
const TORUS_SEGMENTS = 12;
const HULL_SIDES = 16;
const FLOOR_HALF_THICKNESS_M = 5;
const FLOOR_HALF_SIZE_M = 500;
/** Impacts slower than this do not bounce, as in the simple solver. */
const RESTITUTION_THRESHOLD = 0.2;
/** The usual friction of a body: the mean of the two is then that as well. */
const FLOOR_FRICTION = 0.6;
/** A rolling ball comes to rest about where the simple solver's usual 0.02 has it. */
const ROLLING_RESISTANCE = 0.0015;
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
  /** The bodies it touches now, each with how many pairs of their shapes do. */
  touches: Map<Entry, number>;
  /** Where it lies while it sleeps; null once it may have moved. */
  rest: BodyPose | null;
  /** Where the step `seenAt` left it. Anything that touches the body since sets `seenAt` to -1. */
  seen: Pick<BodyPose, 'pos' | 'rot' | 'sleeping'>;
  seenAt: number;
  bullet: boolean;
}

const ZERO: Vec3Tuple = [0, 0, 0];

const copyPose = (from: BodyPose): BodyPose => ({
  pos: [...from.pos],
  rot: [...from.rot],
  linvel: [...from.linvel],
  angvel: [...from.angvel],
  sleeping: from.sleeping,
});

const shapeKeyOf = (shape: Box3D.b3ShapeId): string => `${shape.index1}:${shape.generation}`;

class Box3dBackend implements PhysicsBackend {
  readonly engine = 'box3d';

  private readonly b3: Module;
  private readonly world: Box3D.b3WorldId;
  private readonly events: Box3D.EventsBuffer;
  private readonly touch: Box3D.ContactTouchEvent;
  private readonly sense: Box3D.SensorTouchEvent;
  private readonly move: Box3D.BodyMoveEvent;
  private readonly byId = new Map<string, Entry>();
  /** By the index of the body, which no two living bodies share. */
  private readonly byBody = new Map<number, Entry>();
  private readonly byShape = new Map<string, Entry>();
  /** The kinematic bodies that are on their way, or have to be stopped. */
  private readonly driven = new Set<Entry>();
  private readonly mutedOnes = new Set<Entry>();
  private floor: Box3D.b3BodyId | null = null;
  private contacts: PhysicsContact[] = [];
  private timeScale = 1;
  private substeps = 4;
  private rollingResistance = ROLLING_RESISTANCE;
  private pendingSec = 0;
  private stepCount = 0;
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
    this.move = b3.createBodyMoveEvent();
    this.configure(config);
  }

  configure(config: PhysicsConfig): void {
    const { b3 } = this;
    b3.b3World_SetGravity(this.world, [...config.gravity]);
    this.timeScale = Math.max(0, config.time_scale ?? 1);
    this.substeps = Math.round(numberParam(config, 'substeps', 4, 1, 16));
    const rolling = numberParam(config, 'rolling_resistance', ROLLING_RESISTANCE, 0, 1);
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
        shapeDef.baseMaterial.friction = FLOOR_FRICTION;
        shapeDef.baseMaterial.restitution = 0;
        b3.b3CreateBoxShape(this.floor, shapeDef, FLOOR_HALF_SIZE_M, FLOOR_HALF_THICKNESS_M, FLOOR_HALF_SIZE_M);
      }
    } else if (this.floor) {
      b3.b3DestroyBody(this.floor);
      this.floor = null;
    }
    for (const entry of this.byId.values()) if (entry.type === 'dynamic') this.wake(entry);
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
        entry.muted = new Set([...entry.touches.keys()].map((other) => other.id));
        entry.muteSteps = MUTE_STEPS;
        this.mutedOnes.add(entry);
        b3.b3Body_SetType(entry.body, this.bodyType(spec.type));
      }
      entry.type = spec.type;
      entry.hasTarget = false;
      entry.moving = false;
      entry.rest = null;
      entry.seenAt = -1;
      this.driven.delete(entry);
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
        touches: new Map(),
        rest: null,
        seen: { pos: [0, 0, 0], rot: [0, 0, 0, 1], sleeping: false },
        seenAt: -1,
        bullet: false,
      };
      this.createShapes(entry, shape, scale);
      this.byId.set(id, entry);
      this.byBody.set(body.index1, entry);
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
    this.noteSpeed(entry, pose.linvel);
    b3.b3Body_SetAngularVelocity(body, this.toVec(pose.angvel));
    const asleep = pose.sleeping && !pose.linvel.some(Boolean) && !pose.angvel.some(Boolean);
    b3.b3Body_SetAwake(body, !asleep);
  }

  removeBody(id: string): void {
    const entry = this.byId.get(id);
    if (!entry) return;
    this.byId.delete(id);
    this.byBody.delete(entry.body.index1);
    this.driven.delete(entry);
    this.mutedOnes.delete(entry);
    for (const shape of entry.shapes) this.byShape.delete(shapeKeyOf(shape));
    for (const other of entry.touches.keys()) other.touches.delete(entry);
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
        this.driven.add(entry);
        return;
      }
      entry.hasTarget = false;
    }
    b3.b3Body_SetTransform(body, this.toVec(pos), this.toQuat(rot));
    entry.seenAt = -1;
    if (entry.type === 'dynamic') this.wake(entry);
  }

  /** Does nothing to a fixed or kinematic body. */
  setVelocity(id: string, linvel: Readonly<Vec3Tuple>, angvel: Readonly<Vec3Tuple>): void {
    const entry = this.byId.get(id);
    if (!entry || entry.type !== 'dynamic' || !finite(linvel) || !finite(angvel)) return;
    this.b3.b3Body_SetLinearVelocity(entry.body, this.toVec(linvel));
    this.noteSpeed(entry, linvel);
    this.b3.b3Body_SetAngularVelocity(entry.body, this.toVec(angvel));
    this.wake(entry);
  }

  applyImpulse(id: string, impulse: Readonly<Vec3Tuple>): void {
    const entry = this.byId.get(id);
    if (entry?.type === 'dynamic' && finite(impulse)) {
      entry.rest = null;
      entry.seenAt = -1;
      this.b3.b3Body_ApplyLinearImpulseToCenter(entry.body, this.toVec(impulse), true);
    }
  }

  step(dtSec: number): void {
    if (!(dtSec > 0)) return;
    this.pendingSec = Math.min(this.pendingSec + dtSec * this.timeScale, MAX_STEPS * MAX_STEP_SEC);
    if (this.pendingSec < MIN_STEP_SEC) return;
    const { b3 } = this;
    const longest = b3.b3World_GetAwakeBodyCount(this.world) > CROWD ? CROWD_STEP_SEC : MAX_STEP_SEC;
    const steps = Math.max(1, Math.ceil(this.pendingSec / longest - 1e-6));
    const h = this.pendingSec / steps;
    this.pendingSec = 0;
    for (const entry of this.driven) {
      if (!entry.hasTarget) {
        // Nobody moved it this frame: it stays where the last target put it.
        b3.b3Body_SetLinearVelocity(entry.body, ZERO);
        b3.b3Body_SetAngularVelocity(entry.body, ZERO);
        entry.moving = false;
        this.driven.delete(entry);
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
    for (const entry of this.driven) entry.hasTarget = false;
  }

  readBody(id: string, out: BodyPose): boolean {
    const entry = this.byId.get(id);
    if (!entry) return false;
    const { b3 } = this;
    const { body, rest } = entry;
    const seen = entry.seenAt === this.stepCount ? entry.seen : null;
    if (rest) {
      for (let i = 0; i < 3; i++) {
        out.pos[i] = rest.pos[i];
        out.linvel[i] = rest.linvel[i];
        out.angvel[i] = rest.angvel[i];
      }
      for (let i = 0; i < 4; i++) out.rot[i] = rest.rot[i];
      out.sleeping = true;
      return true;
    }
    if (entry.hasTarget) {
      for (let i = 0; i < 3; i++) out.pos[i] = entry.target[i];
      for (let i = 0; i < 4; i++) out.rot[i] = entry.targetRot[i];
    } else if (seen) {
      for (let i = 0; i < 3; i++) out.pos[i] = seen.pos[i];
      for (let i = 0; i < 4; i++) out.rot[i] = seen.rot[i];
    } else {
      b3.b3Body_GetPosition(out.pos, body);
      b3.b3Body_GetRotation(out.rot, body);
    }
    b3.b3Body_GetLinearVelocity(out.linvel, body);
    b3.b3Body_GetAngularVelocity(out.angvel, body);
    if (entry.type === 'dynamic') out.sleeping = seen ? seen.sleeping : !b3.b3Body_IsAwake(body);
    else out.sleeping = !entry.hasTarget;
    if (out.sleeping && entry.type === 'dynamic') entry.rest = copyPose(out);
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
    this.byBody.clear();
    this.byShape.clear();
    this.driven.clear();
    this.mutedOnes.clear();
    this.contacts = [];
    this.floor = null;
  }

  private readEvents(): void {
    const { b3, events, touch, sense, move } = this;
    b3.getEvents(events, this.world);
    this.stepCount++;
    // Every body that was awake in this step is among these.
    for (let i = 0, n = b3.getNumBodyMoveEvents(events); i < n; i++) {
      const moved = this.byBody.get(b3.getBodyMoveEventAt(move, events, i).bodyId.index1);
      if (!moved) continue;
      moved.rest = null;
      moved.seenAt = this.stepCount;
      for (let k = 0; k < 3; k++) moved.seen.pos[k] = move.position[k];
      for (let k = 0; k < 4; k++) moved.seen.rot[k] = move.rotation[k];
      moved.seen.sleeping = move.fellAsleep;
    }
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
    for (const entry of this.mutedOnes) {
      if (--entry.muteSteps > 0) continue;
      entry.muted = null;
      this.mutedOnes.delete(entry);
    }
  }

  private onTouch(shapeA: Box3D.b3ShapeId, shapeB: Box3D.b3ShapeId, began: boolean, sensor: boolean): void {
    const a = this.byShape.get(shapeKeyOf(shapeA));
    const b = this.byShape.get(shapeKeyOf(shapeB));
    if (!a || !b || a === b) return; // The floor, or a body removed since.
    const count = a.touches.get(b) ?? 0;
    if (began) {
      a.touches.set(b, count + 1);
      b.touches.set(a, count + 1);
      if (count > 0) return;
      if (sensor) this.contacts.push({ kind: 'enter', a: a.id, b: b.id });
      else if (!a.muted?.has(b.id) && !b.muted?.has(a.id)) this.contacts.push({ kind: 'contact', a: a.id, b: b.id });
    } else if (count > 1) {
      a.touches.set(b, count - 1);
      b.touches.set(a, count - 1);
    } else if (count === 1) {
      a.touches.delete(b);
      b.touches.delete(a);
      if (sensor) this.contacts.push({ kind: 'leave', a: a.id, b: b.id });
    }
  }

  private noteSpeed(entry: Entry, linvel: Readonly<Vec3Tuple>): void {
    const bullet = Math.hypot(linvel[0], linvel[1], linvel[2]) >= BULLET_MPS;
    if (bullet === entry.bullet) return;
    entry.bullet = bullet;
    this.b3.b3Body_SetBullet(entry.body, bullet);
  }

  private wake(entry: Entry): void {
    entry.rest = null;
    entry.seenAt = -1;
    this.b3.b3Body_SetAwake(entry.body, true);
  }

  private driveKinematics(t: number, h: number): void {
    const s = 1 - t;
    const { transform } = this;
    for (const entry of this.driven) {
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
