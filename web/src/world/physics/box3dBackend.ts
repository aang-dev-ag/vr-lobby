/**
 * Box3D (Erin Catto's 3D engine, C compiled to WebAssembly) behind the `PhysicsBackend` interface. It is
 * what a room has unless another engine is chosen. The page builds it itself, newer than its latest
 * release and with only what is used here (`box3d/README.md`). It is loaded when a room asks for it.
 *
 * Shapes: box, sphere and capsule map one to one; a cylinder and a cone are convex hulls with
 * `HULL_SIDES` sides, so they roll in small steps; a torus is a ring of `TORUS_SEGMENTS` capsules.
 * A body may so have several shapes, and touches are counted per pair of bodies, not of shapes.
 *
 * Bounce combines as in the other engines (the bouncier body decides). Friction does not: Box3D
 * takes the geometric mean of the two. `FLOOR_FRICTION` is chosen so that a body of the usual friction
 * slides on the floor as in the other engines.
 *
 * Where bodies are is read from the engine's memory: each step writes there what every awake body does,
 * so neither reading a moving body nor a sleeping one is a call, and no loop of a step runs over every body.
 *
 * Steps are the frame's time divided evenly into parts of at most 1/90 s, as with Rapier. While more
 * than `CROWD` bodies move, the parts may be longer, so that a headset's frame is one step and not
 * two: finding the contacts, which each step does once, is most of the work in a pile.
 *
 * `params`: `substeps` (1..16, default 4), the solver's sub-steps per step; `rolling_resistance`
 * (0..1, default 0.0015), which brings rolling things to rest; `settle` (0 or 1, by itself from `SETTLE_FROM`
 * bodies on), whether what lies still is fixed until something fast comes near or its support goes, so that a
 * hit on a huge pile does not wake all of it.
 */
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { BodyPose, PhysicsBackend, PhysicsConfig, PhysicsContact, WorldBody, WorldShape } from '../types.ts';
import { finite, NO_CONTACTS, numberParam, TELEPORT_M } from './backendShared.ts';
import { BODY_TYPE, EVENT, EVENT_INTS, FELL_ASLEEP, loadNative, MOVED, STATE_FLOATS, type Native, type Room } from './box3d/native.ts';

const MAX_STEP_SEC = 1 / 90;
/** So many bodies awake are a crowd. Fewer cost little, and keep the finer steps. */
const CROWD = 100;
/** A body sent off at least this fast is a bullet: the engine then also looks for moving things in its way. */
const BULLET_MPS = 4;
/** With so many dynamic bodies, what lies still is fixed until something comes near (`settling` in `shim.c`). */
const SETTLE_FROM = 1000;
/** Below this many no longer. */
const SETTLE_UNTIL = 700;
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

/** Loaded on first use. */
let loading: Promise<Native> | null = null;

export function loadBox3d(): Promise<Native> {
  loading ??= loadNative().catch((err: unknown) => {
    loading = null; // A failed download may work next time.
    throw err;
  });
  return loading;
}

interface Entry {
  id: string;
  /** Its number in the engine, which no two living bodies share. */
  slot: number;
  type: WorldBody['type'];
  /** What the shapes were built from; a change needs new ones. */
  shapeKey: string;
  hasTarget: boolean;
  from: Vec3Tuple;
  fromRot: QuatTuple;
  target: Vec3Tuple;
  targetRot: QuatTuple;
  /** Ids it touched when it changed type, and for how many more steps that counts. */
  muted: Set<string> | null;
  muteSteps: number;
  /** The bodies it touches now, each with how many pairs of their shapes do. */
  touches: Map<Entry, number>;
  /** The step after which the page last changed it: until the next one, the step's flags say nothing about it. */
  changedAt: number;
  bullet: boolean;
}

const ZERO: Vec3Tuple = [0, 0, 0];

export class Box3dBackend implements PhysicsBackend {
  readonly engine = 'box3d';

  protected readonly native: Native;
  private readonly room: Room;
  private readonly byId = new Map<string, Entry>();
  private readonly bySlot: (Entry | undefined)[] = [];
  private readonly freeSlots: number[] = [];
  /** The kinematic bodies that are on their way, or have to be stopped. */
  private readonly driven = new Set<Entry>();
  private readonly mutedOnes = new Set<Entry>();
  private contacts: PhysicsContact[] = [];
  private timeScale = 1;
  private substeps = 4;
  private rollingResistance = ROLLING_RESISTANCE;
  /** How many dynamic bodies there are, and whether what lies still is made fixed. */
  private dynamics = 0;
  private settling = false;
  private settleAsked: boolean | null = null;
  private pendingSec = 0;
  private stepCount = 0;
  /** The engine's memory. Views on it die when it grows, which any call that adds something can make it do. */
  private floats = new Float32Array(0);
  private flags = new Uint8Array(0);
  private stateAt = 0;
  private flagsAt = 0;
  private readonly quat: QuatTuple = [0, 0, 0, 1];

  constructor(native: Native, config: PhysicsConfig) {
    this.native = native;
    this.room = native.room_create(RESTITUTION_THRESHOLD);
    this.configure(config);
  }

  configure(config: PhysicsConfig): void {
    const { native, room } = this;
    native.room_gravity(room, ...config.gravity);
    this.timeScale = Math.max(0, config.time_scale ?? 1);
    this.substeps = Math.round(numberParam(config, 'substeps', 4, 1, 16));
    const rolling = numberParam(config, 'rolling_resistance', ROLLING_RESISTANCE, 0, 1);
    if (rolling !== this.rollingResistance) {
      this.rollingResistance = rolling;
      for (const { slot } of this.byId.values()) native.body_rolling(room, slot, rolling);
    }
    this.settleAsked = typeof config.params?.settle === 'number' ? config.params.settle >= 0.5 : null;
    this.settleOrNot();
    native.room_floor(room, Number(config.floor ?? true), FLOOR_HALF_SIZE_M, FLOOR_HALF_THICKNESS_M, FLOOR_FRICTION);
    for (const entry of this.byId.values()) if (entry.type === 'dynamic') this.wake(entry);
  }

  addBody(id: string, spec: WorldBody, shape: WorldShape, scale: number, pose: BodyPose): void {
    const { native, room } = this;
    const sensor = spec.sensor ?? false;
    const shapeKey = `${shape.kind}:${shape.size.join(',')}:${scale}:${sensor}`;
    let entry = this.byId.get(id);
    if (entry && entry.shapeKey !== shapeKey) {
      this.removeBody(id);
      entry = undefined;
    }
    if (spec.type === 'dynamic') this.dynamics++;
    if (entry) {
      if (entry.type === 'dynamic') this.dynamics--;
      // Changed in place. Box3D makes the contacts of a body anew when its type changes, so what
      // it touches now is kept from being reported a second time.
      if (entry.type !== spec.type) {
        entry.muted = new Set([...entry.touches.keys()].map((other) => other.id));
        entry.muteSteps = MUTE_STEPS;
        this.mutedOnes.add(entry);
        native.body_type(room, entry.slot, BODY_TYPE[spec.type]);
      }
      entry.type = spec.type;
      entry.hasTarget = false;
      this.driven.delete(entry);
    } else {
      entry = {
        id,
        slot: this.freeSlots.pop() ?? this.bySlot.length,
        type: spec.type,
        shapeKey,
        hasTarget: false,
        from: [0, 0, 0],
        fromRot: [0, 0, 0, 1],
        target: [0, 0, 0],
        targetRot: [0, 0, 0, 1],
        muted: null,
        muteSteps: 0,
        touches: new Map(),
        changedAt: -1,
        bullet: false,
      };
      native.body_create(room, entry.slot, BODY_TYPE[spec.type], ...pose.pos, ...pose.rot);
      this.createShapes(entry.slot, shape, scale, Number(sensor));
      native.body_rolling(room, entry.slot, this.rollingResistance);
      this.byId.set(id, entry);
      this.bySlot[entry.slot] = entry;
    }
    this.settleOrNot();
    const { slot } = entry;
    native.body_matter(
      room, slot, Math.max(1e-6, spec.mass ?? 1), spec.friction ?? 0.6, spec.restitution ?? 0.3,
      spec.linear_damping ?? 0.05, spec.angular_damping ?? 0.05, spec.gravity_scale ?? 1,
    );
    native.body_place(room, slot, ...pose.pos, ...pose.rot);
    if (spec.type === 'dynamic') {
      native.body_velocity(room, slot, ...pose.linvel, ...pose.angvel);
      this.noteSpeed(entry, pose.linvel);
      const asleep = pose.sleeping && !pose.linvel.some(Boolean) && !pose.angvel.some(Boolean);
      native.body_wake(room, slot, Number(!asleep));
    } else {
      native.body_velocity(room, slot, ...ZERO, ...ZERO);
    }
    this.changed(entry);
  }

  removeBody(id: string): void {
    const entry = this.byId.get(id);
    if (!entry) return;
    this.byId.delete(id);
    this.bySlot[entry.slot] = undefined;
    this.freeSlots.push(entry.slot);
    this.driven.delete(entry);
    this.mutedOnes.delete(entry);
    for (const other of entry.touches.keys()) other.touches.delete(entry);
    if (entry.type === 'dynamic') this.dynamics--;
    this.native.body_destroy(this.room, entry.slot);
    this.settleOrNot();
  }

  setPose(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void {
    const entry = this.byId.get(id);
    if (!entry || !finite(pos) || !finite(rot)) return;
    if (entry.type === 'kinematic') {
      const at = this.readNow(entry);
      const { floats } = this;
      const far = Math.max(Math.abs(pos[0] - floats[at]!), Math.abs(pos[1] - floats[at + 1]!), Math.abs(pos[2] - floats[at + 2]!));
      if (far <= TELEPORT_M && this.timeScale > 0) {
        for (let i = 0; i < 3; i++) entry.target[i] = pos[i]!;
        for (let i = 0; i < 4; i++) entry.targetRot[i] = rot[i]!;
        entry.hasTarget = true;
        this.driven.add(entry);
        return;
      }
      entry.hasTarget = false;
    }
    this.native.body_place(this.room, entry.slot, ...pos, ...rot);
    if (entry.type === 'dynamic') this.wake(entry);
  }

  /** Does nothing to a fixed or kinematic body. */
  setVelocity(id: string, linvel: Readonly<Vec3Tuple>, angvel: Readonly<Vec3Tuple>): void {
    const entry = this.byId.get(id);
    if (!entry || entry.type !== 'dynamic' || !finite(linvel) || !finite(angvel)) return;
    this.native.body_velocity(this.room, entry.slot, ...linvel, ...angvel);
    this.noteSpeed(entry, linvel);
    this.wake(entry);
  }

  applyImpulse(id: string, impulse: Readonly<Vec3Tuple>): void {
    const entry = this.byId.get(id);
    if (entry?.type !== 'dynamic' || !finite(impulse)) return;
    this.native.body_impulse(this.room, entry.slot, ...impulse);
    this.changed(entry);
  }

  step(dtSec: number): void {
    if (!(dtSec > 0)) return;
    this.pendingSec = Math.min(this.pendingSec + dtSec * this.timeScale, MAX_STEPS * MAX_STEP_SEC);
    if (this.pendingSec < MIN_STEP_SEC) return;
    const { native, room } = this;
    const longest = native.room_awake(room) > CROWD ? CROWD_STEP_SEC : MAX_STEP_SEC;
    const steps = Math.max(1, Math.ceil(this.pendingSec / longest - 1e-6));
    const h = this.pendingSec / steps;
    this.pendingSec = 0;
    for (const entry of this.driven) {
      if (!entry.hasTarget) {
        // Nobody moved it this frame: it stays where the last target put it.
        native.body_velocity(room, entry.slot, ...ZERO, ...ZERO);
        this.driven.delete(entry);
        continue;
      }
      const at = this.readNow(entry);
      const { floats } = this;
      const { from, fromRot, targetRot } = entry;
      for (let i = 0; i < 3; i++) from[i] = floats[at + i]!;
      let same = 0;
      for (let i = 0; i < 4; i++) same += floats[at + 3 + i]! * targetRot[i]!;
      const sign = same < 0 ? -1 : 1;
      for (let i = 0; i < 4; i++) fromRot[i] = floats[at + 3 + i]! * sign;
    }
    for (let i = 1; i <= steps; i++) {
      this.driveKinematics(i / steps, h);
      native.room_step(room, h, this.substeps);
      this.stepCount++;
      this.readEvents();
    }
    for (const entry of this.driven) entry.hasTarget = false;
  }

  readBody(id: string, out: BodyPose): boolean {
    const entry = this.byId.get(id);
    if (!entry) return false;
    const { slot } = entry;
    const dynamic = entry.type === 'dynamic';
    // A step writes down every body that was awake in it, so what it left out sleeps where it was.
    const known = dynamic && entry.changedAt !== this.stepCount;
    if (!known) this.readNow(entry);
    else if (this.floats.buffer !== this.native.memory.buffer) this.look();
    const { floats } = this;
    let at = (this.stateAt >> 2) + slot * STATE_FLOATS;
    for (let i = 0; i < 3; i++) out.pos[i] = entry.hasTarget ? entry.target[i]! : floats[at + i]!;
    at += 3;
    for (let i = 0; i < 4; i++) out.rot[i] = entry.hasTarget ? entry.targetRot[i]! : floats[at + i]!;
    at += 4;
    for (let i = 0; i < 3; i++) out.linvel[i] = floats[at + i]!;
    at += 3;
    for (let i = 0; i < 3; i++) out.angvel[i] = floats[at + i]!;
    if (known) out.sleeping = (this.flags[this.flagsAt + slot]! & (MOVED | FELL_ASLEEP)) !== MOVED;
    else out.sleeping = dynamic ? this.native.body_is_awake(this.room, slot) === 0 : !entry.hasTarget;
    return true;
  }

  drainContacts(): PhysicsContact[] {
    if (this.contacts.length === 0) return NO_CONTACTS;
    const out = this.contacts;
    this.contacts = [];
    return out;
  }

  dispose(): void {
    this.native.room_destroy(this.room);
    this.byId.clear();
    this.bySlot.length = 0;
    this.freeSlots.length = 0;
    this.driven.clear();
    this.mutedOnes.clear();
    this.contacts = [];
  }

  /** Finds the room's arrays again: they move when there are more bodies, and with the memory when that grows. */
  private look(): void {
    const { native, room } = this;
    this.stateAt = native.room_state(room);
    this.flagsAt = native.room_flags(room);
    const { buffer } = native.memory;
    if (this.floats.buffer === buffer) return;
    this.floats = new Float32Array(buffer);
    this.flags = new Uint8Array(buffer);
  }

  /** Has the engine write down what the body does now. Returns where in `floats`. */
  private readNow(entry: Entry): number {
    this.native.body_read(this.room, entry.slot);
    this.look();
    return (this.stateAt >> 2) + entry.slot * STATE_FLOATS;
  }

  /** The page changed the body. What it does now is written down, as a body that sleeps is in no step. */
  private changed(entry: Entry): void {
    entry.changedAt = this.stepCount;
    this.readNow(entry);
  }

  private readEvents(): void {
    const { native, room } = this;
    this.look();
    const count = native.room_event_count(room);
    if (count > 0) {
      const events = new Int32Array(native.memory.buffer, native.room_events(room), count * EVENT_INTS);
      for (let i = 0; i < events.length; i += EVENT_INTS) {
        const a = this.bySlot[events[i + 1]!];
        const b = this.bySlot[events[i + 2]!];
        if (a && b) this.onTouch(a, b, events[i]!);
      }
    }
    for (const entry of this.mutedOnes) {
      if (--entry.muteSteps > 0) continue;
      entry.muted = null;
      this.mutedOnes.delete(entry);
    }
  }

  private onTouch(a: Entry, b: Entry, kind: number): void {
    const sensor = kind === EVENT.sensorBegin || kind === EVENT.sensorEnd;
    const count = a.touches.get(b) ?? 0;
    if (kind === EVENT.contactBegin || kind === EVENT.sensorBegin) {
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

  private settleOrNot(): void {
    const on = this.settleAsked ?? this.dynamics >= (this.settling ? SETTLE_UNTIL : SETTLE_FROM);
    if (on === this.settling) return;
    this.settling = on;
    this.native.room_settle(this.room, Number(on));
  }

  private noteSpeed(entry: Entry, linvel: Readonly<Vec3Tuple>): void {
    const bullet = Math.hypot(linvel[0], linvel[1], linvel[2]) >= BULLET_MPS;
    if (bullet === entry.bullet) return;
    entry.bullet = bullet;
    this.native.body_bullet(this.room, entry.slot, Number(bullet));
  }

  private wake(entry: Entry): void {
    this.native.body_wake(this.room, entry.slot, 1);
    this.changed(entry);
  }

  private driveKinematics(t: number, h: number): void {
    const s = 1 - t;
    const q = this.quat;
    for (const { slot, hasTarget, from, fromRot, target, targetRot } of this.driven) {
      if (!hasTarget) continue;
      for (let i = 0; i < 4; i++) q[i] = fromRot[i]! * s + targetRot[i]! * t;
      const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
      this.native.body_target(
        this.room, slot,
        from[0] * s + target[0] * t, from[1] * s + target[1] * t, from[2] * s + target[2] * t,
        q[0] / len, q[1] / len, q[2] / len, q[3] / len, h,
      );
    }
  }

  private createShapes(slot: number, shape: WorldShape, scale: number, sensor: number): void {
    const { native, room } = this;
    const [a = 0.1, b = a, c = a] = shape.size.map((v) => v * scale);
    const hull = (points: number[]): void => {
      const at = native.malloc(points.length * 4);
      new Float32Array(native.memory.buffer, at, points.length).set(points);
      const made = native.shape_hull(room, slot, sensor, at, points.length / 3);
      native.free(at);
      if (!made) native.shape_box(room, slot, sensor, a, b / 2, a); // Too thin for a hull.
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
        native.shape_box(room, slot, sensor, a / 2, b / 2, c / 2);
        break;
      case 'sphere':
        native.shape_sphere(room, slot, sensor, a);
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
        if (half > 0) native.shape_capsule(room, slot, sensor, 0, -half, 0, 0, half, 0, a);
        else native.shape_sphere(room, slot, sensor, a);
        break;
      }
      case 'torus': {
        const step = (2 * Math.PI) / TORUS_SEGMENTS;
        for (let i = 0; i < TORUS_SEGMENTS; i++) {
          const from = step * i;
          const to = from + step;
          native.shape_capsule(room, slot, sensor, a * Math.cos(from), 0, a * Math.sin(from), a * Math.cos(to), 0, a * Math.sin(to), b);
        }
        break;
      }
    }
  }
}
