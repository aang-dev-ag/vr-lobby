/**
 * Keeps the store, the physics engine, the view and the network in step: who simulates which body,
 * what is sent about it, how the other side's bodies are predicted or played back, and swapping the
 * engine while the world is live. Free of three.js and the DOM, like the store.
 *
 * A `dynamic` body of the other side is simulated here too ("predicted") when both sides run the
 * room's engine, and its owner's packets correct it. Everything else of theirs is played back late.
 *
 * Per frame, in this order: move the hands' objects (`moveHeld`), then `step`.
 */
import { isNewerSeq, type QuatTuple, type Vec3Tuple } from '../protocol/packets.ts';
import { DRIVE_DELAY_SEC, DrivePath } from './drivePath.ts';
import { Easing } from './easing.ts';
import { FrameClock } from './frameClock.ts';
import { createNoneBackend, makeBodyPose } from './physics/noneBackend.ts';
import { createPhysicsBackend } from './physics/registry.ts';
import { PLAYBACK_DELAY_MS, PacketTimeline, PoseBuffer, SNAP_M, STATE_INTERVAL_MS } from './playback.ts';
import { shapeBoundingRadius } from './shapeMath.ts';
import { WORLD_STATE_MAX_BODIES } from './stateCodec.ts';
import {
  WORLD_BOUNDS_M,
  type BodyState,
  type BodyStatePacket,
  type PhysicsBackend,
  type PhysicsBackendFactory,
  type PhysicsConfig,
  type PhysicsContact,
  type WorldBody,
  type WorldChange,
  type WorldEntity,
  type WorldEvent,
  type WorldStore,
} from './types.ts';

/** The packet that says a body came to rest may get lost, so it is repeated. */
const FINAL_SENDS = 3;
/** Without packets for this long, a body of the other side counts as resting. */
const RESTING_AFTER_MS = 500;
/** After this silence any sequence number is accepted: the other side may have reloaded. */
const SEQ_RESET_MS = 1000;
/** After an engine swap, touching pairs are found again for this long and not reported anew. */
const SETTLE_SEC = 0.25;
const MAX_STEP_SEC = 0.1;
/** A body at rest that moved no further than this in a frame may have been pushed; more is a teleport. */
const BACKDATE_SLACK_M = 0.02;
const LOWEST_Y = -5;
/** Contact events sent to the friend per second at most; a collapsing pile makes hundreds. */
const MAX_FORWARDED_CONTACTS = 60;
/** Of `contact` events here, in one frame. A pile of thousands that falls makes more than anything could listen to. */
const MAX_CONTACTS_A_FRAME = 50;
const HIT_MIN_MPS = 0.05;
/** A driven body that waits this long past its last pose for the next one has stopped. */
const DRIVE_STOP_SEC = DRIVE_DELAY_SEC + 1 / 30;
/**
 * What the friend's side claimed or moved this recently is not taken over by `drive`: they may be
 * picking it up, and the `grab` event that says so comes just after the claim.
 */
const DRIVE_YIELD_MS = 250;
/** Not driven for this long: the body has come to rest. Longer than a script's late tick. */
const DRIVE_REST_SEC = 0.15;
/** A predicted body further than this from its owner's pose is put there at once. */
const PREDICT_SNAP_M = 0.75;
/** Otherwise it moves this part of the way with each packet. What is shown hides the steps (`Easing`). */
const PREDICT_BLEND = 0.25;
/** Two rotations of its owner's this close in time tell how fast it turns, which is not on the wire. */
const SPIN_WITHIN_MS = 150;
/** Faster than this, two rotations no longer say which way it turned. */
const SPIN_MAX_RPS = 60;
/**
 * The most moving bodies sent at once, about 4.5 Mbit/s. Beyond that they take turns, so that none is left
 * out for good when the connection is full. What a player holds or a script moves goes every time.
 */
const MAX_SENT_BODIES = 1000;
/** A predicted body that rests for its owner is put back when it has moved this far here. */
const PIN_M = 0.01;
/** The same for turning: the dot product of the two rotations, about 5 degrees. */
const PIN_ROT_DOT = 0.999;
/** What the other side took from this side is not taken back by a touch for this long. */
const CLAIM_BACK_MS = 300;

/** The part of the view the runtime drives. */
export interface RuntimeView {
  setPose(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void;
}

export interface WorldRuntimeStatus {
  /** `unavailable`: this side cannot run the room's engine and only shows what the friend's side simulates. */
  state: 'loading' | 'ready' | 'unavailable';
  /** The engine the room asks for. */
  engine: string;
  message?: string;
}

export interface WorldRuntimeOptions {
  store: WorldStore;
  localPeerId: number;
  /** Sends one packet on the `world-state` channel. */
  sendState: (bytes: Uint8Array) => void;
  /** May split the bodies over several packets, numbered from `packet.seq` on. */
  encodeStates: (packet: BodyStatePacket) => Uint8Array[];
  /** False while the channel is closed, to skip the encoding. Default: always send. */
  canSend?: () => boolean;
  /**
   * Engines from the friend's `world_hello`, or null when there is no friend; asked every step.
   * When theirs lacks the room's engine, this side takes over simulating everything.
   */
  peerEngines?: () => readonly string[] | null;
  view?: RuntimeView;
  status?: (status: WorldRuntimeStatus) => void;
  /** Default: the registry. */
  createBackend?: PhysicsBackendFactory;
}

/** Velocities of the bodies this side simulates; poses are in the store. Plain data. */
export interface WorldRuntimeSnapshot {
  velocities: Array<{ id: string; linvel: Vec3Tuple; angvel: Vec3Tuple }>;
}

export interface WorldRuntime {
  /** The time of the last frame stepped, in the page's clock without its jitter: what moves per frame goes by this. */
  readonly timeMs: number;
  /** Engine running right now (`none` while the first one loads or when the room's is unavailable). */
  readonly engine: string;
  step(dtSec: number, nowMs: number): void;
  applyRemoteStates(packet: BodyStatePacket, nowMs: number): void;

  /** Takes `id` into a hand: claims it and stops simulating it until `release`. */
  grab(id: string): boolean;
  /** Where the hand wants it; applied in the next `step`. */
  moveHeld(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void;
  release(id: string, linvel: Readonly<Vec3Tuple>, angvel: Readonly<Vec3Tuple>): void;
  /** False once the friend has taken it out of the hand, or it was removed. */
  isHeld(id: string): boolean;
  /** The friend's side has it in a hand: their `grab` came, their `release` has not. */
  isPeerHeld(id: string): boolean;

  /**
   * Moves something that physics does not: a `kinematic` body, or an entity without a body. For
   * motion that a rule set makes, at up to the rate of body states, in which the friend sees it.
   * The body glides to the pose, pushes what it meets, and rests when no further call comes. Takes
   * it over from the friend's side if need be. False, and nothing happens, for an unknown id, a
   * `dynamic` or `fixed` body, while either player holds it, and just after the friend's side moved it.
   * `agoMs`: for how long the pose has been due, if what made it took its time.
   */
  drive(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>, agoMs?: number): boolean;

  /** For a live update: hand the result to `restore` on the next build's runtime. */
  snapshot(): WorldRuntimeSnapshot;
  restore(snapshot: WorldRuntimeSnapshot): void;
  dispose(): void;
}

class Tracked {
  owner: number;
  /** The last pose shown, or read from the engine. */
  readonly pose = makeBodyPose();
  readonly buffer = new PoseBuffer();
  /** What is shown of it is this far from `pose`, after a correction. */
  readonly easing = new Easing();
  /** `pose` one frame earlier, for this side's packets. */
  readonly before: { pos: Vec3Tuple; rot: QuatTuple } = { pos: [0, 0, 0], rot: [0, 0, 0, 1] };
  /** The last rotation its owner sent, and when, to tell its spin. */
  readonly turned: { rot: QuatTuple; atMs: number } = { rot: [0, 0, 0, 1], atMs: -Infinity };
  inBackend = false;
  held = false;
  /** Has poses from the other side left to play. */
  playing = false;
  /** The other side owns it, and this side's engine simulates it as well; its packets correct it. */
  predicted = false;
  /** Predicted, and its owner said it rests at `rest`: kept there until it is claimed or moves there. */
  remoteAsleep = false;
  readonly rest: { pos: Vec3Tuple; rot: QuatTuple } = { pos: [0, 0, 0], rot: [0, 0, 0, 1] };
  /** When the other side last took it from this side. */
  lostMs = -Infinity;
  /** The friend's `grab` event came, their `release` has not. */
  peerHeld = false;
  asleep = false;
  finalSends = 0;
  /** -1 until the first packet from the current owner. */
  lastSeq = -1;
  lastHeardMs = -Infinity;
  readonly heldFrom: Vec3Tuple = [0, 0, 0];
  /** Moved by `drive`, until it has come to rest. */
  driven = false;
  /** Where `drive` wants it; made on the first call, as few bodies are ever driven. */
  goal: { pos: Vec3Tuple; rot: QuatTuple; path: DrivePath; idleSec: number } | null = null;

  constructor(public entity: WorldEntity) {
    this.owner = entity.owner;
    this.readPose();
    this.notePose();
  }

  get dynamic(): boolean {
    return this.entity.body?.type === 'dynamic' && this.entity.shape !== undefined;
  }

  get sensor(): boolean {
    return this.entity.body?.sensor === true;
  }

  readPose(): void {
    for (let i = 0; i < 3; i++) this.pose.pos[i] = this.entity.pos[i];
    for (let i = 0; i < 4; i++) this.pose.rot[i] = this.entity.rot[i];
  }

  notePose(): void {
    for (let i = 0; i < 3; i++) this.before.pos[i] = this.pose.pos[i];
    for (let i = 0; i < 4; i++) this.before.rot[i] = this.pose.rot[i];
  }

  /** Look at it again: it may have started moving. */
  stir(): void {
    this.asleep = false;
    this.finalSends = FINAL_SENDS;
  }
}

function setVec(out: Vec3Tuple, x: number, y: number, z: number): void {
  out[0] = x;
  out[1] = y;
  out[2] = z;
}

function copyInto(from: Readonly<ArrayLike<number>>, to: number[]): void {
  for (let i = 0; i < to.length; i++) to[i] = from[i];
}

/** From one rotation to another `sec` later, as an angular velocity. */
function spinBetween(a: Readonly<QuatTuple>, b: Readonly<QuatTuple>, sec: number, out: Vec3Tuple): void {
  const w = b[3] * a[3] + b[0] * a[0] + b[1] * a[1] + b[2] * a[2];
  const x = b[0] * a[3] - b[3] * a[0] - b[1] * a[2] + b[2] * a[1];
  const y = b[1] * a[3] - b[3] * a[1] - b[2] * a[0] + b[0] * a[2];
  const z = b[2] * a[3] - b[3] * a[2] - b[0] * a[1] + b[1] * a[0];
  const s = Math.hypot(x, y, z);
  const k = s > 1e-9 ? ((w < 0 ? -2 : 2) * Math.atan2(s, Math.abs(w))) / (s * sec) : 0;
  setVec(out, x * k, y * k, z * k);
}

/**
 * Packets go out with a frame, up to one frame after they are due, and two and three frames apart
 * in turn. This takes a moving body back to where it was when the packet was due, `part` of a frame
 * ago, so that the other side can play them back at an even rate.
 */
function backdate(t: Tracked, part: number, state: BodyState): void {
  const { before, pose } = t;
  const way = Math.hypot(pose.pos[0] - before.pos[0], pose.pos[1] - before.pos[1], pose.pos[2] - before.pos[2]);
  const speed = Math.hypot(pose.linvel[0], pose.linvel[1], pose.linvel[2]);
  // It was put elsewhere, not moved there: there is nothing in between.
  if (part <= 0 || way > BACKDATE_SLACK_M + speed * 2 * MAX_STEP_SEC) return;
  const { rot } = before;
  const same = rot[0] * pose.rot[0] + rot[1] * pose.rot[1] + rot[2] * pose.rot[2] + rot[3] * pose.rot[3];
  const u = same < 0 ? -part : part;
  for (let i = 0; i < 3; i++) state.pos[i] += (before.pos[i] - pose.pos[i]) * part;
  let len = 0;
  for (let i = 0; i < 4; i++) {
    state.rot[i] = pose.rot[i] * (1 - part) + rot[i] * u;
    len += state.rot[i] * state.rot[i];
  }
  len = Math.sqrt(len) || 1;
  for (let i = 0; i < 4; i++) state.rot[i] /= len;
}

export function createWorldRuntime(options: WorldRuntimeOptions): WorldRuntime {
  const { store, localPeerId, view } = options;
  const createBackend = options.createBackend ?? createPhysicsBackend;

  const byId = new Map<string, Tracked>();
  /** The same bodies as `byId`, for loops that must not allocate. */
  const list: Tracked[] = [];

  let backend: PhysicsBackend = createNoneBackend();
  /** Finished loading, put to use at the start of the next step. */
  let pending: { backend: PhysicsBackend; failed: string | null } | null = null;
  let requested = '';
  let swapToken = 0;
  /** This side lacks the room's engine: it simulates nothing and plays back what it receives. */
  let passive = false;
  let peerEngines: readonly string[] | null = null;

  /** Sensor pairs currently overlapping, as `a|b` in id order. */
  let overlaps = new Set<string>();
  /** Overlaps from before a swap that the new engine has not found yet. */
  let unconfirmed = new Set<string>();
  let settleSec = 0;

  const frameClock = new FrameClock();
  const timeline = new PacketTimeline();
  let clockMs = 0;
  let nextSendMs = 0;
  let seq = 0;
  /** Where in `list` the next packets begin, when not all fit in one round. */
  let sendFrom = 0;
  let contactBudget = MAX_FORWARDED_CONTACTS;
  let contactsNow = 0;
  let rescues = 0;
  let disposed = false;

  const packet: BodyStatePacket = { peer_id: localPeerId, seq: 0, bodies: [] };
  const statePool: BodyState[] = [];
  const scratch = makeBodyPose();
  const corrected = makeBodyPose();
  const shown = makeBodyPose();
  const velocity: Vec3Tuple = [0, 0, 0];

  /** This side decides where the body is. */
  function simulates(t: Tracked): boolean {
    return t.owner === localPeerId && (!passive || t.held || t.driven);
  }

  /** The other side owns it, and this side's engine should simulate it too. */
  function predictable(t: Tracked): boolean {
    return (
      !passive &&
      backend.engine !== 'none' &&
      (!peerEngines || peerEngines.includes(store.physics.engine)) &&
      t.dynamic &&
      t.owner !== localPeerId &&
      !t.held &&
      !t.peerHeld
    );
  }

  /** (Re)adds a body in the role it now has, or takes it out of the engine. */
  function sync(t: Tracked, asleep = false): void {
    const { body, shape, scale } = t.entity;
    const predicted = body !== undefined && shape !== undefined && predictable(t);
    if (predicted !== t.predicted) {
      t.predicted = predicted;
      t.remoteAsleep = false;
      t.playing = false;
      t.buffer.clear();
      // What its owner said of its spin before is not to be compared with what comes next.
      t.turned.atMs = -Infinity;
      if (!predicted) t.easing.settle(t.pose);
      // Played back from now on: go on from where it is when the first packet comes.
      if (!predicted && t.owner !== localPeerId) t.buffer.push(clockMs, t.pose);
    }
    if (!body || !shape) {
      if (t.inBackend) backend.removeBody(t.entity.id);
      t.inBackend = false;
      return;
    }
    // A fixed body of the other side stays fixed: it does not move there either.
    const type: WorldBody['type'] =
      !t.held && (simulates(t) || predicted || body.type === 'fixed') ? body.type : 'kinematic';
    const pinned = predicted && t.remoteAsleep;
    if (pinned) {
      copyInto(t.rest.pos, t.pose.pos);
      copyInto(t.rest.rot, t.pose.rot);
      setVec(t.pose.linvel, 0, 0, 0);
      setVec(t.pose.angvel, 0, 0, 0);
    }
    t.pose.sleeping = pinned || asleep;
    backend.addBody(t.entity.id, type === body.type ? body : { ...body, type }, shape, scale ?? 1, t.pose);
    t.inBackend = true;
    if (t.dynamic) t.stir();
    if (pinned || asleep) t.asleep = true;
  }

  /** Puts each body of the other side into the mode it should have now. */
  function remode(): void {
    for (const t of list) if (t.owner !== localPeerId && predictable(t) !== t.predicted) sync(t);
  }

  function track(entity: WorldEntity): void {
    untrack(entity.id);
    const t = new Tracked(entity);
    byId.set(entity.id, t);
    list.push(t);
    sync(t);
  }

  function untrack(id: string): void {
    const t = byId.get(id);
    if (!t) return;
    for (const key of [...overlaps, ...unconfirmed]) {
      const [a, b] = key.split('|');
      if (a !== id && b !== id) continue;
      const other = byId.get(a === id ? b : a);
      overlaps.delete(key);
      unconfirmed.delete(key);
      if (other && reporter(t, other) === localPeerId) report('leave', t, other);
    }
    if (t.inBackend) backend.removeBody(id);
    byId.delete(id);
    list.splice(list.indexOf(t), 1);
  }

  // --- Ownership ---

  /** Claims a body and starts simulating it right away; the store may report the change later. */
  function take(t: Tracked): boolean {
    if (!store.claim(t.entity.id)) return false;
    if (t.owner !== t.entity.owner) onOwner(t);
    return t.owner === localPeerId;
  }

  function notePeerEngines(): void {
    const engines = options.peerEngines?.() ?? null;
    if (engines === peerEngines) return;
    // Another friend, or the same one after a reload, holds nothing yet.
    peerEngines = engines;
    for (const t of list) t.peerHeld = false;
    coverForPeer();
    remode();
  }

  /** The friend's side cannot run this engine, so this side has to simulate their bodies too. */
  function coverForPeer(): void {
    if (passive || !peerEngines || peerEngines.includes(store.physics.engine)) return;
    for (const t of [...list]) {
      // What the friend holds in a hand stays theirs until they let go.
      if (t.dynamic && t.owner !== localPeerId && !t.peerHeld) take(t);
    }
  }

  function resting(t: Tracked): boolean {
    if (t.peerHeld) return false;
    return clockMs - t.lastHeardMs > RESTING_AFTER_MS || (!t.playing && t.pose.sleeping);
  }

  function onOwner(t: Tracked): void {
    const had = t.owner === localPeerId;
    t.owner = t.entity.owner;
    const has = t.owner === localPeerId;
    if (had === has) return;
    t.playing = false;
    t.peerHeld = false;
    t.turned.atMs = -Infinity;
    t.buffer.clear();
    t.lastSeq = -1;
    t.lastHeardMs = -Infinity;
    t.remoteAsleep = false;
    if (has) {
      if (t.predicted && t.inBackend) {
        // The engine has simulated it all along: it goes on from there, spin included.
        t.predicted = false;
        backend.readBody(t.entity.id, t.pose);
        // It may sleep where the other side had it rest, with nothing under it here.
        if (t.pose.sleeping) backend.setVelocity(t.entity.id, t.pose.linvel, t.pose.angvel);
        t.stir();
        return;
      }
      setVec(t.pose.angvel, 0, 0, 0);
    } else {
      const simulated = t.inBackend && t.dynamic && !t.held && !passive;
      t.held = false;
      t.driven = false;
      t.lostMs = clockMs;
      t.lastHeardMs = clockMs;
      if (simulated && predictable(t)) {
        // It stays in the engine as it is, and the new owner's packets correct it.
        t.predicted = true;
        return;
      }
      t.easing.settle(t.pose);
      // Play on from where it is when the first packet comes.
      t.buffer.push(clockMs, t.pose);
    }
    sync(t);
  }

  // --- Changes to the world ---

  function onChange(change: WorldChange): void {
    switch (change.kind) {
      case 'spawn':
        track(change.entity);
        if (change.remote) coverForPeer();
        return;
      case 'remove':
        untrack(change.entity.id);
        return;
      case 'reset':
        for (const t of list) if (t.inBackend) backend.removeBody(t.entity.id);
        byId.clear();
        list.length = 0;
        overlaps.clear();
        unconfirmed.clear();
        return;
      case 'physics':
        applyPhysics(change.physics);
        return;
      case 'owner': {
        const t = byId.get(change.entity.id);
        if (!t) return;
        t.entity = change.entity;
        onOwner(t);
        return;
      }
      case 'update': {
        const t = byId.get(change.entity.id);
        if (!t) return;
        t.entity = change.entity;
        onUpdate(t, change);
        return;
      }
      case 'event':
        if (change.remote) onRemoteEvent(change.event);
    }
  }

  function onUpdate(t: Tracked, { patch, remote }: Extract<WorldChange, { kind: 'update' }>): void {
    const { id } = t.entity;
    if (patch.body !== undefined || patch.shape !== undefined || patch.scale !== undefined) sync(t);
    const moved = patch.pos !== undefined || patch.rot !== undefined;
    if ((!moved && !patch.linvel && !patch.angvel) || t.held) return;
    // Moving the friend's body from here: take it over, or its next packets would put it back.
    if (!remote && t.dynamic && t.owner !== localPeerId && !passive) take(t);
    if (moved) {
      if (patch.pos) copyInto(t.entity.pos, t.pose.pos);
      if (patch.rot) copyInto(t.entity.rot, t.pose.rot);
      t.easing.clear();
      t.buffer.clear();
      t.playing = false;
      t.driven = false;
    }
    // Its owner moved or launched it: it rests no longer where it did.
    t.remoteAsleep = false;
    if (patch.linvel) copyInto(patch.linvel, t.pose.linvel);
    if (patch.angvel) copyInto(patch.angvel, t.pose.angvel);
    const live = (simulates(t) || t.predicted) && t.dynamic;
    // The velocity first: an engine may place a moving body by the speed it has.
    if (live && t.inBackend && (patch.linvel || patch.angvel)) backend.setVelocity(id, t.pose.linvel, t.pose.angvel);
    if (moved && t.inBackend) backend.setPose(id, t.pose.pos, t.pose.rot);
    if (live) t.stir();
  }

  function onRemoteEvent(event: WorldEvent): void {
    if (event.name !== 'grab' && event.name !== 'release') return;
    const t = event.id ? byId.get(event.id) : undefined;
    if (!t || t.owner === localPeerId) return;
    t.peerHeld = event.name === 'grab';
    if (!t.dynamic) return;
    if (t.peerHeld) {
      // In their hand it is no longer physics that moves it: play their poses back.
      if (t.predicted) sync(t);
      return;
    }
    if (passive) return;
    if (!t.predicted && predictable(t)) catchUp(t);
    const { vx, vy, vz } = event.data ?? {};
    if (typeof vx === 'number' && typeof vy === 'number' && typeof vz === 'number') {
      setVec(t.pose.linvel, vx, vy, vz);
    }
    if (peerEngines && !peerEngines.includes(store.physics.engine)) {
      // They let go of something their side cannot simulate: carry the throw on here.
      take(t);
    } else if (!t.predicted && predictable(t)) {
      // Thrown: simulate it here, until their packets say otherwise.
      setVec(t.pose.angvel, 0, 0, 0);
      sync(t);
    }
  }

  /**
   * The friend let go of what was played back here, which is some way behind: it goes on from where
   * their last packet has it, and what is shown catches up in flight instead of at the next packet.
   */
  function catchUp(t: Tracked): void {
    copyInto(t.pose.pos, scratch.pos);
    copyInto(t.pose.rot, scratch.rot);
    copyInto(t.pose.linvel, scratch.linvel);
    if (t.buffer.latest(clockMs, t.pose)) t.easing.shift(scratch, t.pose);
  }

  // --- Swapping the engine ---

  /**
   * The old engine keeps running (with the new gravity) until the new one has loaded, so the first
   * switch to a large engine shows no pause; the swap itself happens between two frames.
   */
  function applyPhysics(config: PhysicsConfig): void {
    backend.configure(config);
    if (config.engine === requested && !passive) return; // Also covers one still loading.
    requested = config.engine;
    const token = ++swapToken;
    pending?.backend.dispose();
    pending = null;
    options.status?.({ state: 'loading', engine: config.engine });
    createBackend(config).then(
      (next) => {
        if (disposed || token !== swapToken) next.dispose();
        else pending = { backend: next, failed: null };
      },
      (err: unknown) => {
        if (disposed || token !== swapToken) return;
        pending = { backend: createNoneBackend(), failed: err instanceof Error ? err.message : String(err) };
      },
    );
  }

  function finishSwap(): void {
    // The same engine in another place: nothing about the room changes, and what sleeps goes on sleeping.
    const moved = pending ? null : backend.moveOn?.();
    if (moved) pending = { backend: moved, failed: null };
    if (!pending) return;
    const { backend: next, failed } = pending;
    pending = null;
    for (const t of list) {
      if (!t.inBackend || !t.dynamic || !(simulates(t) || t.predicted) || t.held) continue;
      backend.readBody(t.entity.id, t.pose);
    }
    backend.dispose();
    backend = next;
    backend.configure(store.physics);
    passive = failed !== null;
    for (const key of overlaps) unconfirmed.add(key);
    overlaps = new Set();
    settleSec = SETTLE_SEC;
    for (const t of list) sync(t, !!moved && t.dynamic && t.pose.sleeping);
    if (moved) return;
    options.status?.(
      failed === null
        ? { state: 'ready', engine: store.physics.engine }
        : { state: 'unavailable', engine: store.physics.engine, message: failed },
    );
    coverForPeer();
  }

  // --- Contacts ---

  /** Both sides may notice the same touch; exactly one of them reports it. */
  function reporter(a: Tracked, b: Tracked): number {
    if (a.owner === b.owner) return a.owner;
    if (a.dynamic !== b.dynamic) return a.dynamic ? a.owner : b.owner;
    return Math.min(a.owner, b.owner);
  }

  /** `id` is the sensor, or else the moving body; `other` is what it met. */
  function report(name: PhysicsContact['kind'], a: Tracked, b: Tracked): void {
    if (name === 'contact' && ++contactsNow > MAX_CONTACTS_A_FRAME) return;
    const swap = a.sensor !== b.sensor ? b.sensor : !a.dynamic && b.dynamic;
    const [first, second] = swap ? [b, a] : [a, b];
    // `leave` always goes out: a rule set counting what is inside must not drift.
    const forward = name !== 'contact' || contactBudget >= 1;
    if (forward && name === 'contact') contactBudget--;
    store.emit({ name, id: first.entity.id, other: second.entity.id }, forward);
  }

  function onContact(contact: PhysicsContact): void {
    const a = byId.get(contact.a);
    const b = byId.get(contact.b);
    if (!a || !b) return;
    if (contact.kind === 'contact') {
      if (settleSec > 0) return;
      const claimed = claimTouch(a, b) || claimTouch(b, a) || claimHit(a, b) || claimHit(b, a);
      // The side that takes a body over reports the touch, so the side that loses it must not.
      if (claimed || (reporter(a, b) === localPeerId && !yields(a, b) && !yields(b, a))) report('contact', a, b);
      return;
    }
    const key = contact.a < contact.b ? `${contact.a}|${contact.b}` : `${contact.b}|${contact.a}`;
    if (contact.kind === 'enter') {
      if (overlaps.has(key)) return;
      overlaps.add(key);
      if (unconfirmed.delete(key)) return;
    } else if (!overlaps.delete(key)) {
      return;
    }
    if (reporter(a, b) === localPeerId) report(contact.kind, a, b);
  }

  function endSettling(): void {
    const gone = unconfirmed;
    unconfirmed = new Set();
    for (const key of gone) {
      const [a, b] = key.split('|').map((id) => byId.get(id));
      if (a && b && reporter(a, b) === localPeerId) report('leave', a, b);
    }
  }

  const speed = (t: Tracked): number => Math.hypot(t.pose.linvel[0], t.pose.linvel[1], t.pose.linvel[2]);

  /** `mine` is a body whose touch can take another over: one this side moves. */
  function hits(mine: Tracked, other: Tracked): boolean {
    if (passive || !simulates(mine) || !other.predicted || mine.sensor || other.sensor) return false;
    return mine.dynamic || mine.held || mine.driven;
  }

  /**
   * `mine` touched a body of the friend's that this side predicts: take it over if `mine` is the
   * one that hit. Both are dynamic in the engine, which has resolved the collision already, so the
   * other simply goes on from its state there.
   */
  function claimTouch(mine: Tracked, other: Tracked): boolean {
    if (!hits(mine, other)) return false;
    const fast = speed(mine); // Both from before this step.
    if (fast < HIT_MIN_MPS) return false;
    // They have just taken it from this side: taking it back would go on for ever.
    if (clockMs - other.lostMs < CLAIM_BACK_MS && !mine.held) return false;
    const resting = other.remoteAsleep || clockMs - other.lastHeardMs > RESTING_AFTER_MS;
    if (!resting && !mine.held && !mine.driven && fast <= speed(other)) return false;
    return take(other);
  }

  /** `other`, the friend's, hit `mine` harder than `mine` hit it: their side takes `mine` over and reports the touch. */
  function yields(mine: Tracked, other: Tracked): boolean {
    if (!hits(mine, other) || mine.held || mine.driven) return false;
    const fast = speed(other);
    return fast >= HIT_MIN_MPS && fast > speed(mine);
  }

  /**
   * `mine` ran into a resting body of the friend's that is played back here: take it over, so it
   * reacts at once. The engine has just bounced `mine` off it as off a wall, so the momentum is
   * shared out here instead.
   */
  function claimHit(mine: Tracked, other: Tracked): boolean {
    if (!simulates(mine) || other.owner === localPeerId || passive || other.predicted) return false;
    if (!other.dynamic || other.sensor || mine.sensor || !(mine.dynamic || mine.held || mine.driven) || !resting(other)) return false;
    const [vx, vy, vz] = mine.pose.linvel; // From before this step.
    if (Math.hypot(vx, vy, vz) < HIT_MIN_MPS) return false;
    if (mine.held || mine.driven) {
      const dx = other.pose.pos[0] - mine.pose.pos[0];
      const dy = other.pose.pos[1] - mine.pose.pos[1];
      const dz = other.pose.pos[2] - mine.pose.pos[2];
      const len = Math.hypot(dx, dy, dz) || 1;
      const bounce = Math.max(mine.entity.body?.restitution ?? 0.3, other.entity.body?.restitution ?? 0.3);
      const k = (Math.max(0, (vx * dx + vy * dy + vz * dz) / len) * (1 + bounce)) / len;
      setVec(velocity, dx * k, dy * k, dz * k);
    } else {
      backend.readBody(mine.entity.id, scratch);
      const ma = mine.entity.body?.mass ?? 1;
      const mb = other.entity.body?.mass ?? 1;
      const share = ma / (ma + mb);
      setVec(
        velocity,
        (vx - scratch.linvel[0]) * share,
        (vy - scratch.linvel[1]) * share,
        (vz - scratch.linvel[2]) * share,
      );
      const back = mb / ma;
      setVec(scratch.linvel, vx - velocity[0] * back, vy - velocity[1] * back, vz - velocity[2] * back);
      backend.setVelocity(mine.entity.id, scratch.linvel, scratch.angvel);
    }
    setVec(other.pose.linvel, velocity[0], velocity[1], velocity[2]);
    return take(other);
  }

  // --- Per frame ---

  function show(t: Tracked): void {
    let { pos, rot } = t.pose;
    if (t.easing.active) {
      t.easing.apply(t.pose, shown.pos, shown.rot);
      ({ pos, rot } = shown);
    }
    store.setPose(t.entity.id, pos, rot);
    view?.setPose(t.entity.id, pos, rot);
  }

  function playBack(t: Tracked, nowMs: number): void {
    const done = t.buffer.sample(nowMs - PLAYBACK_DELAY_MS, t.pose);
    if (t.inBackend) backend.setPose(t.entity.id, t.pose.pos, t.pose.rot);
    show(t);
    if (done) t.playing = false;
  }

  function outOfBounds(pos: Readonly<Vec3Tuple>): boolean {
    return !(
      Math.abs(pos[0]) <= WORLD_BOUNDS_M &&
      Math.abs(pos[2]) <= WORLD_BOUNDS_M &&
      pos[1] <= WORLD_BOUNDS_M &&
      pos[1] >= LOWEST_Y
    );
  }

  /** Brings a lost body back near the middle of the room, each one to a slightly different spot. */
  function rescue(t: Tracked): void {
    const angle = rescues++ * 2.4;
    const { shape, scale } = t.entity;
    const radius = shape ? shapeBoundingRadius(shape, scale ?? 1) : 0;
    setVec(t.pose.pos, 0.5 * Math.cos(angle), Math.min(radius + 0.3, WORLD_BOUNDS_M), 0.5 * Math.sin(angle));
    setVec(t.pose.linvel, 0, 0, 0);
    setVec(t.pose.angvel, 0, 0, 0);
    backend.setVelocity(t.entity.id, t.pose.linvel, t.pose.angvel);
    backend.setPose(t.entity.id, t.pose.pos, t.pose.rot);
  }

  /** One frame of the way through the poses `drive` gave it (see `DrivePath`). */
  function glide(t: Tracked, dt: number): void {
    const { goal, pose } = t;
    if (!goal || dt <= 0) return;
    goal.idleSec += dt;
    const { pos, rot } = pose;
    const x = pos[0];
    const y = pos[1];
    const z = pos[2];
    goal.path.step(dt, pos, rot);
    // Waiting for the next pose, it keeps its speed for the friend's side to carry on with.
    if (pos[0] !== x || pos[1] !== y || pos[2] !== z) {
      setVec(pose.linvel, (pos[0] - x) / dt, (pos[1] - y) / dt, (pos[2] - z) / dt);
    } else if (goal.idleSec > DRIVE_STOP_SEC) {
      setVec(pose.linvel, 0, 0, 0);
    }
    if (t.inBackend) backend.setPose(t.entity.id, pose.pos, rot);
    if (goal.idleSec <= DRIVE_REST_SEC) return;
    t.driven = false;
    copyInto(goal.pos, pos);
    copyInto(goal.rot, rot);
    setVec(pose.linvel, 0, 0, 0);
    // The last poses go out marked as resting.
    t.asleep = true;
    t.finalSends = FINAL_SENDS;
    show(t);
  }

  function readBack(t: Tracked): void {
    if (t.held || t.driven) {
      show(t);
      return;
    }
    if (!t.inBackend || !t.dynamic) {
      t.asleep = true;
      return;
    }
    backend.readBody(t.entity.id, t.pose);
    if (t.pose.sleeping && t.asleep) return;
    if (outOfBounds(t.pose.pos)) rescue(t);
    if (t.pose.sleeping) t.asleep = true;
    else t.stir();
    show(t);
  }

  /** A body of the friend's that this side's engine simulates as well. */
  function readPredicted(t: Tracked): void {
    if (!t.inBackend) return;
    const { id } = t.entity;
    if (t.remoteAsleep) {
      // Shown where its owner says it rests. Its support may differ here, or something pushed it.
      backend.readBody(id, scratch);
      const { pos, rot } = t.rest;
      const away = Math.hypot(scratch.pos[0] - pos[0], scratch.pos[1] - pos[1], scratch.pos[2] - pos[2]);
      const same = scratch.rot[0] * rot[0] + scratch.rot[1] * rot[1] + scratch.rot[2] * rot[2] + scratch.rot[3] * rot[3];
      if (!(away <= PIN_M && Math.abs(same) >= PIN_ROT_DOT)) sync(t);
      return;
    }
    backend.readBody(id, t.pose);
    if (t.pose.sleeping && t.asleep) return;
    if (outOfBounds(t.pose.pos)) {
      // Its owner brings it back. Until then it waits where it was last shown.
      copyInto(t.entity.pos, t.pose.pos);
      copyInto(t.entity.rot, t.pose.rot);
      setVec(t.pose.linvel, 0, 0, 0);
      setVec(t.pose.angvel, 0, 0, 0);
      backend.setVelocity(id, t.pose.linvel, t.pose.angvel);
      backend.setPose(id, t.pose.pos, t.pose.rot);
      return;
    }
    t.asleep = t.pose.sleeping;
    show(t);
  }

  /**
   * The owner's word on a body this side predicts. Its state is one latency old, and so is the body
   * here once it has been set to it: both engines then make the same motion, so the latency is not
   * estimated. `stampMs` only evens out that some packets take longer than others.
   */
  function reconcile(t: Tracked, state: BodyState, stampMs: number): void {
    const { id } = t.entity;
    if (state.sleeping) {
      const { pos, rot } = t.rest;
      const known =
        t.remoteAsleep &&
        pos[0] === state.pos[0] && pos[1] === state.pos[1] && pos[2] === state.pos[2] &&
        rot[0] === state.rot[0] && rot[1] === state.rot[1] && rot[2] === state.rot[2] && rot[3] === state.rot[3];
      if (known) return;
      if (!backend.readBody(id, scratch)) return;
      if (!t.remoteAsleep) t.easing.shift(scratch, state);
      copyInto(state.pos, pos);
      copyInto(state.rot, rot);
      t.remoteAsleep = true;
      sync(t);
      show(t);
      return;
    }
    t.remoteAsleep = false;
    if (!backend.readBody(id, scratch)) return;
    const { pos, rot } = scratch;
    const sinceSec = (clockMs - stampMs) / 1000;
    const dx = state.pos[0] + state.linvel[0] * sinceSec - pos[0];
    const dy = state.pos[1] + state.linvel[1] * sinceSec - pos[1];
    const dz = state.pos[2] + state.linvel[2] * sinceSec - pos[2];
    const k = Math.hypot(dx, dy, dz) > PREDICT_SNAP_M ? 1 : PREDICT_BLEND;
    setVec(corrected.pos, pos[0] + dx * k, pos[1] + dy * k, pos[2] + dz * k);
    const same = rot[0] * state.rot[0] + rot[1] * state.rot[1] + rot[2] * state.rot[2] + rot[3] * state.rot[3];
    const u = same < 0 ? -k : k;
    let len = 0;
    for (let i = 0; i < 4; i++) {
      corrected.rot[i] = rot[i] * (1 - k) + state.rot[i] * u;
      len += corrected.rot[i] * corrected.rot[i];
    }
    len = Math.sqrt(len) || 1;
    for (let i = 0; i < 4; i++) corrected.rot[i] /= len;
    const { angvel } = scratch;
    followSpin(t, state.rot, stampMs, angvel);
    // Neither call may stop it: the pose keeps both velocities.
    backend.setVelocity(id, state.linvel, angvel);
    backend.setPose(id, corrected.pos, corrected.rot);
    copyInto(state.linvel, corrected.linvel);
    t.easing.shift(scratch, corrected);
  }

  /** The spin is not on the wire, but two rotations in a row tell it. Without them `angvel` stays what it is here. */
  function followSpin(t: Tracked, rot: Readonly<QuatTuple>, stampMs: number, angvel: Vec3Tuple): void {
    const { turned } = t;
    const passedMs = stampMs - turned.atMs;
    if (passedMs > STATE_INTERVAL_MS / 2 && passedMs <= SPIN_WITHIN_MS) {
      spinBetween(turned.rot, rot, passedMs / 1000, velocity);
      if (Math.hypot(velocity[0], velocity[1], velocity[2]) <= SPIN_MAX_RPS) {
        for (let i = 0; i < 3; i++) angvel[i] += (velocity[i] - angvel[i]) / 2;
      }
    }
    copyInto(rot, turned.rot);
    turned.atMs = stampMs;
  }

  function sendStates(nowMs: number, dt: number): void {
    if (nowMs < nextSendMs) return;
    const late = nowMs - nextSendMs;
    // After a pause the packet is due now.
    const part = late < dt * 1000 ? late / (dt * 1000) : 0;
    // Keep to the rate on average, without bursts after a pause.
    nextSendMs = Math.max(nextSendMs + STATE_INTERVAL_MS, nowMs);
    if (options.canSend && !options.canSend()) return;
    const { bodies } = packet;
    bodies.length = 0;
    let others = 0;
    let next = -1;
    for (let i = 0; i < list.length; i++) {
      const at = (sendFrom + i) % list.length;
      const t = list[at]!;
      if (!simulates(t)) continue;
      const still = !t.held && t.asleep;
      if (still && t.finalSends <= 0) continue;
      if (!t.held && !t.driven && ++others > MAX_SENT_BODIES) {
        if (next < 0) next = at;
        continue;
      }
      if (still) t.finalSends--;
      let state = statePool[bodies.length];
      if (!state) {
        state = { nid: 0, pos: [0, 0, 0], rot: [0, 0, 0, 1], linvel: [0, 0, 0], sleeping: false };
        statePool.push(state);
      }
      state.nid = t.entity.nid;
      copyInto(t.pose.pos, state.pos);
      copyInto(t.pose.rot, state.rot);
      if (still) setVec(state.linvel, 0, 0, 0);
      else copyInto(t.pose.linvel, state.linvel);
      if (!still) backdate(t, part, state);
      state.sleeping = still;
      bodies.push(state);
    }
    sendFrom = Math.max(0, next);
    if (bodies.length === 0) return;
    packet.seq = seq;
    const packets = options.encodeStates(packet);
    seq = (seq + packets.length) & 0xffff;
    for (const bytes of packets) options.sendState(bytes);
  }

  function step(dtSec: number, nowMs: number): void {
    if (disposed) return;
    const frameMs = frameClock.advance(dtSec, nowMs);
    clockMs = frameMs;
    const dt = Math.min(MAX_STEP_SEC, Math.max(0, dtSec));
    finishSwap();
    notePeerEngines();
    if (list.length === 0) {
      // An empty room costs nothing. What the engine still had to say was about things that are gone.
      backend.drainContacts();
      settleSec = 0;
      return;
    }
    contactBudget = Math.min(MAX_FORWARDED_CONTACTS, contactBudget + dt * MAX_FORWARDED_CONTACTS);

    for (const t of list) {
      if (t.held) {
        // Its speed is what the hand did since the last frame; a hit passes it on.
        if (dt > 0) {
          for (let i = 0; i < 3; i++) t.pose.linvel[i] = (t.pose.pos[i] - t.heldFrom[i]) / dt;
          copyInto(t.pose.pos, t.heldFrom);
        }
        if (t.inBackend) backend.setPose(t.entity.id, t.pose.pos, t.pose.rot);
      } else if (t.driven) {
        glide(t, dt);
      } else if (t.playing && !t.predicted && !simulates(t)) {
        playBack(t, frameMs);
      }
    }

    backend.step(dt);
    // Listeners may add and remove entities here, so this comes before the loop over them.
    contactsNow = 0;
    for (const contact of backend.drainContacts()) onContact(contact);
    if (settleSec > 0) {
      settleSec -= dt;
      if (settleSec <= 0) endSettling();
    }
    for (const t of list) {
      const eased = t.easing.active;
      if (eased) t.easing.step(dt);
      if (simulates(t)) readBack(t);
      else if (t.predicted) readPredicted(t);
      // Also while the body itself rests.
      if (eased) show(t);
    }
    sendStates(frameMs, dt);
    for (const t of list) if (!t.asleep && simulates(t)) t.notePose();
  }

  function applyRemoteStates(incoming: BodyStatePacket, nowMs: number): void {
    if (disposed || incoming.peer_id === localPeerId) return;
    const stampMs = timeline.stamp(incoming.seq, nowMs, incoming.bodies.length >= WORLD_STATE_MAX_BODIES);
    for (const state of incoming.bodies) {
      const entity = store.getByNid(state.nid);
      const t = entity && byId.get(entity.id);
      if (!t || simulates(t) || (!passive && t.owner !== incoming.peer_id)) continue;
      if (nowMs - t.lastHeardMs < SEQ_RESET_MS && t.lastSeq >= 0 && !isNewerSeq(incoming.seq, t.lastSeq)) continue;
      t.lastSeq = incoming.seq;
      t.lastHeardMs = nowMs;
      if (t.predicted) {
        reconcile(t, state, stampMs);
        continue;
      }
      // First packet for a body that was resting here: move there from where it is shown.
      if (t.buffer.size === 0) t.buffer.push(stampMs - STATE_INTERVAL_MS, t.pose);
      t.buffer.push(stampMs, state);
      t.playing = true;
    }
  }

  const unsubscribe = store.subscribe(onChange);
  for (const entity of store.entities()) track(entity);
  applyPhysics(store.physics);

  return {
    get engine() {
      return backend.engine;
    },
    get timeMs() {
      return clockMs;
    },
    step,
    applyRemoteStates,
    grab(id) {
      const t = byId.get(id);
      if (!t) return false;
      if (t.held) return true;
      if (!take(t)) return false;
      t.easing.settle(t.pose);
      t.held = true;
      t.driven = false;
      setVec(t.pose.linvel, 0, 0, 0);
      setVec(t.pose.angvel, 0, 0, 0);
      copyInto(t.pose.pos, t.heldFrom);
      sync(t);
      t.stir();
      return true;
    },
    moveHeld(id, pos, rot) {
      const t = byId.get(id);
      if (!t?.held) return;
      for (let i = 0; i < 3; i++) t.pose.pos[i] = Math.max(-WORLD_BOUNDS_M, Math.min(WORLD_BOUNDS_M, pos[i]));
      copyInto(rot, t.pose.rot);
    },
    release(id, linvel, angvel) {
      const t = byId.get(id);
      if (!t?.held) return;
      t.held = false;
      // Without physics it is put down, not thrown: a later engine must not find a flying piece.
      const still = store.physics.engine === 'none';
      for (let i = 0; i < 3; i++) {
        t.pose.linvel[i] = still ? 0 : linvel[i];
        t.pose.angvel[i] = still ? 0 : angvel[i];
      }
      sync(t);
      t.stir();
    },
    isHeld: (id) => byId.get(id)?.held === true,
    isPeerHeld: (id) => byId.get(id)?.peerHeld === true,
    drive(id, pos, rot, agoMs = 0) {
      const t = byId.get(id);
      if (!t || t.held || t.peerHeld) return false;
      const type = t.entity.body?.type;
      if (type === 'dynamic' || type === 'fixed') return false;
      for (let i = 0; i < 3; i++) if (!Number.isFinite(pos[i])) return false;
      const len = Math.hypot(rot[0], rot[1], rot[2], rot[3]);
      if (!(len > 0) || !Number.isFinite(len)) return false;
      if (t.owner !== localPeerId) {
        if (clockMs - t.lastHeardMs < DRIVE_YIELD_MS || !take(t)) return false;
      }
      const goal = (t.goal ??= { pos: [0, 0, 0], rot: [0, 0, 0, 1], path: new DrivePath(), idleSec: 0 });
      for (let i = 0; i < 3; i++) goal.pos[i] = Math.max(-WORLD_BOUNDS_M, Math.min(WORLD_BOUNDS_M, pos[i]));
      for (let i = 0; i < 4; i++) goal.rot[i] = rot[i] / len;
      const far = Math.hypot(goal.pos[0] - t.pose.pos[0], goal.pos[1] - t.pose.pos[1], goal.pos[2] - t.pose.pos[2]) > SNAP_M;
      // What a hand or the friend moved since does not go on along the old poses.
      if (!t.driven) goal.path.clear();
      if (far) {
        copyInto(goal.pos, t.pose.pos);
        copyInto(goal.rot, t.pose.rot);
        setVec(t.pose.linvel, 0, 0, 0);
        goal.path.reset(goal.pos, goal.rot);
      } else {
        goal.path.push(goal.pos, goal.rot, t.pose.pos, t.pose.rot, agoMs / 1000);
      }
      goal.idleSec = 0;
      t.driven = true;
      t.asleep = false;
      return true;
    },
    snapshot() {
      const velocities: WorldRuntimeSnapshot['velocities'] = [];
      for (const t of list) {
        if (!t.dynamic || !simulates(t) || t.held || t.asleep) continue;
        velocities.push({ id: t.entity.id, linvel: [...t.pose.linvel], angvel: [...t.pose.angvel] });
      }
      return { velocities };
    },
    restore(snapshot) {
      for (const { id, linvel, angvel } of snapshot.velocities) {
        const t = byId.get(id);
        if (!t || !t.inBackend || !simulates(t) || t.held) continue;
        copyInto(linvel, t.pose.linvel);
        copyInto(angvel, t.pose.angvel);
        backend.setVelocity(id, t.pose.linvel, t.pose.angvel);
        t.stir();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      swapToken++;
      unsubscribe();
      pending?.backend.dispose();
      pending = null;
      backend.dispose();
      byId.clear();
      list.length = 0;
    },
  };
}
