import * as THREE from 'three';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import type { SceneInteractable } from '../scene/types.ts';
import { distanceToShape, shapeBoundingRadius } from './shapeMath.ts';
import type { WorldEntity, WorldStore } from './types.ts';
import type { WorldRuntime } from './worldRuntime.ts';
import type { WorldView } from './worldView.ts';

type Source = Parameters<SceneInteractable['aim']>[0];
type Hand = Exclude<Source, 'flat'>;

const SOURCES: readonly Source[] = ['left', 'right', 'flat'];
/** A hand this close to a thing's surface takes that thing, whatever its ray points at. */
const REACH_M = 0.08;
const THROW_WINDOW_MS = 100;
/** Faster than anyone throws: above this it is a tracking glitch. */
const MAX_THROW_MPS = 20;
const MAX_THROW_RPS = 40;
/** How quickly something picked up from afar comes to the hand (as the game cartridges do). */
const PULL_RATE = 14;
const FOLLOW_RATE = 30;
/** The mouse carries things at the distance they were picked up, within reason. */
const FLAT_MIN_M = 0.6;
const FLAT_MAX_M = 5;
/** The mouse has to rest on a thing this long to count as pointing at it, not just passing over. */
const POINTED_MS = 200;

/**
 * How fast a hand was moving just before it let go: the slope of its last 100 ms, which evens out
 * tracking noise and the slowing down of an opening hand.
 */
export class ThrowEstimator {
  private static readonly SIZE = 24;
  private readonly times = new Float64Array(ThrowEstimator.SIZE);
  private readonly poses = new Float64Array(ThrowEstimator.SIZE * 7);
  private head = 0;
  private count = 0;

  reset(): void {
    this.count = 0;
  }

  push(nowMs: number, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void {
    const { SIZE } = ThrowEstimator;
    // Several updates in one frame count as one.
    if (this.count > 0 && nowMs <= this.times[(this.head - 1 + SIZE) % SIZE]) return;
    this.times[this.head] = nowMs;
    const o = this.head * 7;
    for (let i = 0; i < 3; i++) this.poses[o + i] = pos[i];
    for (let i = 0; i < 4; i++) this.poses[o + 3 + i] = rot[i];
    this.head = (this.head + 1) % SIZE;
    this.count = Math.min(SIZE, this.count + 1);
  }

  /** m/s and rad/s into the two outputs; zero without enough recent movement to tell. */
  estimate(nowMs: number, linvel: Vec3Tuple, angvel: Vec3Tuple): void {
    linvel[0] = linvel[1] = linvel[2] = 0;
    angvel[0] = angvel[1] = angvel[2] = 0;
    const { SIZE } = ThrowEstimator;
    const { times, poses } = this;
    let n = 0;
    let meanT = 0;
    while (n < this.count) {
      const i = (this.head - 1 - n + SIZE) % SIZE;
      if (nowMs - times[i] > THROW_WINDOW_MS) break;
      meanT += times[i];
      n++;
    }
    if (n < 2) return;
    meanT /= n;
    let spread = 0;
    for (let k = 0; k < n; k++) {
      const i = (this.head - 1 - k + SIZE) % SIZE;
      const t = (times[i] - meanT) / 1000;
      spread += t * t;
      for (let c = 0; c < 3; c++) linvel[c] += t * poses[i * 7 + c];
    }
    for (let c = 0; c < 3; c++) linvel[c] /= spread;

    // Rotation from the oldest to the newest orientation in the window, over its duration.
    const newest = (this.head - 1 + SIZE) % SIZE;
    const oldest = (this.head - n + SIZE) % SIZE;
    const b = newest * 7 + 3;
    const a = oldest * 7 + 3;
    const [ax, ay, az, aw] = [poses[a], poses[a + 1], poses[a + 2], poses[a + 3]];
    const [bx, by, bz, bw] = [poses[b], poses[b + 1], poses[b + 2], poses[b + 3]];
    const x = -bw * ax + bx * aw - by * az + bz * ay;
    const y = -bw * ay + bx * az + by * aw - bz * ax;
    const z = -bw * az - bx * ay + by * ax + bz * aw;
    const w = bw * aw + bx * ax + by * ay + bz * az;
    const s = Math.sqrt(x * x + y * y + z * z);
    if (s > 1e-6) {
      const rate = (2 * Math.atan2(s, Math.abs(w)) * 1000) / (times[newest] - times[oldest]);
      const k = ((w < 0 ? -1 : 1) * rate) / s;
      angvel[0] = x * k;
      angvel[1] = y * k;
      angvel[2] = z * k;
    }
    limit(linvel, MAX_THROW_MPS);
    limit(angvel, MAX_THROW_RPS);
  }
}

function limit(v: Vec3Tuple, most: number): void {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= most) return;
  for (let i = 0; i < 3; i++) v[i] *= most / len;
}

interface HandState {
  tracked: boolean;
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
}

interface Hold {
  id: string;
  /** Pose of the thing in the hand's frame (for the mouse: unused, and its room orientation). */
  offset: THREE.Vector3;
  turn: THREE.Quaternion;
  /** Taken from afar and still on its way to the hand. */
  pulling: boolean;
  /** Mouse only: how far along the ray it is carried. */
  distance: number;
  throwing: ThrowEstimator;
}

export interface WorldInteractOptions {
  store: Pick<WorldStore, 'get' | 'entities' | 'emit' | 'localPeerId'>;
  runtime: Pick<WorldRuntime, 'grab' | 'moveHeld' | 'release' | 'isHeld'>;
  view: Pick<WorldView, 'pick' | 'grabbableNear' | 'objectFor' | 'setHighlighted'>;
  /** The player took this into a hand: whatever else held it on this side (a puppet) no longer does. */
  onGrab?: (id: string) => void;
}

/**
 * Pointing at, picking up and throwing the world's `grabbable` entities, with the same feel as the
 * game cartridges: point and squeeze to pull something to the hand, or reach out and take it. While
 * held it follows the hand; letting go passes on the hand's speed. The mouse carries things on its
 * ray while its button is down; should its release get lost, a second click lets go.
 *
 * Call `update` once per frame before `WorldRuntime.step`.
 */
export class WorldInteract implements SceneInteractable {
  private readonly store: WorldInteractOptions['store'];
  private readonly runtime: WorldInteractOptions['runtime'];
  private readonly view: WorldInteractOptions['view'];
  private readonly onGrab: WorldInteractOptions['onGrab'];

  /** Grabbable entity each source's ray is on. */
  private readonly aims = new Map<Source, string>();
  private readonly holds = new Map<Source, Hold>();
  private readonly hands: Record<Hand, HandState> = {
    left: { tracked: false, pos: new THREE.Vector3(), quat: new THREE.Quaternion() },
    right: { tracked: false, pos: new THREE.Vector3(), quat: new THREE.Quaternion() },
  };
  private readonly flatOrigin = new THREE.Vector3();
  private readonly flatDir = new THREE.Vector3(0, 0, -1);
  private readonly highlighted = new Set<string>();
  private nowMs = 0;
  /** What the mouse is on (grabbable or not), and what it last rested on. */
  private readonly dwell = { id: null as string | null, sinceMs: 0, lastMs: 0 };
  private readonly rested = { id: null as string | null, atMs: -Infinity };

  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly point: Vec3Tuple = [0, 0, 0];
  private readonly pos: Vec3Tuple = [0, 0, 0];
  private readonly rot: QuatTuple = [0, 0, 0, 1];
  private readonly linvel: Vec3Tuple = [0, 0, 0];
  private readonly angvel: Vec3Tuple = [0, 0, 0];

  constructor({ store, runtime, view, onGrab }: WorldInteractOptions) {
    this.onGrab = onGrab;
    this.store = store;
    this.runtime = runtime;
    this.view = view;
    view.setHighlighted(this.highlighted);
  }

  isHolding(source: Source): boolean {
    return this.holds.has(source);
  }

  /** Whether the player has this entity in a hand, or on the mouse. */
  holdsEntity(id: string): boolean {
    for (const hold of this.holds.values()) if (hold.id === id) return true;
    return false;
  }

  /** Entity a source is holding, else reaching for, else pointing at; for "make this bigger". */
  focus(source: Source): string | null {
    return this.holds.get(source)?.id ?? this.inReach(source)?.id ?? this.aims.get(source) ?? null;
  }

  /**
   * What the mouse last rested on, grabbable or not, if that was at `sinceMs` or later (the clock of
   * `update`). To type a request the mouse has to leave the scene, and `focus` is empty by then.
   */
  recentlyPointedAt(sinceMs: number): string | null {
    const { dwell: look, rested } = this;
    const onLook = look.id !== null && look.lastMs - look.sinceMs >= POINTED_MS && look.lastMs >= sinceMs;
    const id = onLook ? look.id : rested.atMs >= sinceMs ? rested.id : null;
    return id !== null && this.store.get(id) ? id : null;
  }

  private noteLook(id: string | null): void {
    const { dwell: look, rested, nowMs } = this;
    if (id !== look.id) {
      if (look.id !== null && nowMs - look.sinceMs >= POINTED_MS) {
        rested.id = look.id;
        rested.atMs = nowMs;
      }
      look.id = id;
      look.sinceMs = nowMs;
    }
    look.lastMs = nowMs;
  }

  /**
   * 0 when the hand can simply take something. While the mouse is carrying, the distance to what it
   * carries (the scene takes null as "not on an object"); a hand that is carrying points at nothing.
   */
  aim(source: Source, origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    this.aims.delete(source);
    if (source === 'flat') {
      this.flatOrigin.copy(origin);
      this.flatDir.copy(direction);
    }
    const hold = this.holds.get(source);
    if (hold) {
      if (source !== 'flat') return null;
      this.noteLook(hold.id);
      return hold.distance;
    }
    if (this.inReach(source)) return 0;
    const hit = this.view.pick(origin, direction);
    if (source === 'flat') this.noteLook(hit?.id ?? null);
    if (!hit || !this.store.get(hit.id)?.grabbable) return null;
    this.aims.set(source, hit.id);
    return hit.distance;
  }

  clearAim(source: Source): void {
    this.aims.delete(source);
  }

  setLocalHand(hand: Hand, position: THREE.Vector3 | null, quaternion: THREE.Quaternion | null): void {
    const state = this.hands[hand];
    state.tracked = position !== null && quaternion !== null;
    if (position && quaternion) {
      state.pos.copy(position);
      state.quat.copy(quaternion);
    }
  }

  press(source: Source): boolean {
    if (this.holds.has(source)) {
      if (source === 'flat') this.release(source);
      else this.use(source);
      return true;
    }
    const near = this.inReach(source);
    const id = near?.id ?? this.aims.get(source);
    const entity = id ? this.store.get(id) : undefined;
    const object = id ? this.view.objectFor(id) : null;
    if (!entity?.grabbable || !object) return false;
    // From one hand to the other: it changes hands without being let go of.
    for (const [other, hold] of this.holds) if (hold.id === entity.id) this.holds.delete(other);
    if (!this.runtime.grab(entity.id)) return false;
    this.onGrab?.(entity.id);

    const hold: Hold = {
      id: entity.id,
      offset: new THREE.Vector3(),
      turn: object.quaternion.clone(),
      pulling: near === null,
      distance: 0,
      throwing: new ThrowEstimator(),
    };
    if (source === 'flat') {
      hold.distance = THREE.MathUtils.clamp(object.position.distanceTo(this.flatOrigin), FLAT_MIN_M, FLAT_MAX_M);
    } else {
      const hand = this.hands[source];
      this.tmpQuat.copy(hand.quat).invert();
      hold.turn.premultiply(this.tmpQuat);
      if (near) {
        hold.offset.copy(object.position).sub(hand.pos).applyQuaternion(this.tmpQuat);
      } else {
        // Just beyond the fingers, further out for bigger things.
        const radius = entity.shape ? shapeBoundingRadius(entity.shape, entity.scale ?? 1) : 0;
        hold.offset.set(0, 0.03, -0.08 - radius);
      }
    }
    this.holds.set(source, hold);
    this.aims.delete(source);
    this.store.emit({ name: 'grab', id: entity.id, peer_id: this.store.localPeerId }, true);
    return true;
  }

  /**
   * The other button of the hand that holds something: the trigger of a thing held by the grip. Where the thing is
   * goes along, since a script's own copy of that, and more so the friend's, is a little old.
   */
  private use(source: Source): void {
    const { id } = this.holds.get(source)!;
    const object = this.view.objectFor(id);
    if (!object || !this.runtime.isHeld(id)) return;
    const { position: p, quaternion: q } = object;
    const data = { x: p.x, y: p.y, z: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w };
    this.store.emit({ name: 'use', id, peer_id: this.store.localPeerId, data }, true);
  }

  release(source: Source): void {
    this.letGo(source, true);
  }

  /** Puts everything down without throwing it (VR session ended, tracking lost). */
  releaseAll(): void {
    for (const source of SOURCES) this.letGo(source, false);
  }

  private letGo(source: Source, thrown: boolean): void {
    const hold = this.holds.get(source);
    if (!hold) return;
    this.holds.delete(source);
    if (!this.runtime.isHeld(hold.id)) return; // The friend took it, or it is gone.
    const { linvel, angvel } = this;
    if (thrown) {
      hold.throwing.estimate(this.nowMs, linvel, angvel);
    } else {
      linvel[0] = linvel[1] = linvel[2] = angvel[0] = angvel[1] = angvel[2] = 0;
    }
    this.runtime.release(hold.id, linvel, angvel);
    const [vx, vy, vz] = linvel;
    this.store.emit({ name: 'release', id: hold.id, peer_id: this.store.localPeerId, data: { vx, vy, vz } }, true);
  }

  /** Moves what is held and refreshes the highlights. */
  update(dtSec: number, nowMs: number): void {
    this.nowMs = nowMs;
    this.highlighted.clear();
    for (const source of SOURCES) {
      const hold = this.holds.get(source);
      if (hold) {
        if (this.runtime.isHeld(hold.id)) this.carry(source, hold, dtSec);
        else this.holds.delete(source);
        continue;
      }
      const id = this.inReach(source)?.id ?? this.aims.get(source);
      if (id) this.highlighted.add(id);
    }
  }

  private carry(source: Source, hold: Hold, dtSec: number): void {
    const object = this.view.objectFor(hold.id);
    if (!object) return;
    const target = this.tmpPos;
    const turn = this.tmpQuat;
    if (source === 'flat') {
      target.copy(this.flatDir).multiplyScalar(hold.distance).add(this.flatOrigin);
      turn.copy(hold.turn);
    } else {
      const hand = this.hands[source];
      if (!hand.tracked) return; // It waits where it is.
      target.copy(hold.offset).applyQuaternion(hand.quat).add(hand.pos);
      turn.copy(hand.quat).multiply(hold.turn);
    }
    // The throw follows the hand itself, not the smoothing below.
    target.toArray(this.pos);
    turn.toArray(this.rot);
    hold.throwing.push(this.nowMs, this.pos, this.rot);
    if (hold.pulling || source === 'flat') {
      const k = 1 - Math.exp(-(hold.pulling && source !== 'flat' ? PULL_RATE : FOLLOW_RATE) * dtSec);
      if (hold.pulling && object.position.distanceTo(target) < 0.02) hold.pulling = false;
      target.lerpVectors(object.position, target, k).toArray(this.pos);
    }
    this.runtime.moveHeld(hold.id, this.pos, this.rot);
  }

  /** The grabbable entity nearest to an empty hand, if within reach. */
  private inReach(source: Source): WorldEntity | null {
    if (source === 'flat' || this.holds.has(source)) return null;
    const hand = this.hands[source];
    if (!hand.tracked) return null;
    hand.pos.toArray(this.point);
    let best: WorldEntity | null = null;
    let bestDist = REACH_M;
    for (const entity of this.view.grabbableNear(this.point, REACH_M)) {
      const d = distanceToShape(this.point, entity.shape!, entity.scale ?? 1, entity.pos, entity.rot);
      if (d >= bestDist) continue;
      bestDist = d;
      best = entity;
    }
    return best;
  }
}

/**
 * Lets several interactables share the scene's one slot; `isHolding` tells that a source is busy carrying something. The nearest thing along a source's ray
 * wins its aim and its press; without an aim each is asked in turn (a hand may be touching
 * something). Whoever took a hand's press keeps that hand until it is released. For the mouse only
 * `isHolding` counts: a click on a cartridge is done with at once.
 */
export function combineInteractables(...list: SceneInteractable[]): SceneInteractable {
  const aimed = new Map<Source, SceneInteractable>();
  const pressed = new Map<Source, SceneInteractable>();
  const holderOf = (source: Source): SceneInteractable | undefined =>
    pressed.get(source) ?? list.find((item) => item.isHolding?.(source));
  const took = (source: Source, item: SceneInteractable): true => {
    if (source !== 'flat') pressed.set(source, item);
    return true;
  };
  const clearOthers = (source: Source, keep: SceneInteractable | null): void => {
    for (const item of list) if (item !== keep) item.clearAim(source);
  };
  return {
    isHolding: (source) => list.some((item) => item.isHolding?.(source)),
    aim(source, origin, direction) {
      aimed.delete(source);
      const holder = holderOf(source);
      if (holder) {
        clearOthers(source, holder);
        const d = holder.aim(source, origin, direction);
        if (d !== null) aimed.set(source, holder);
        return d;
      }
      let best: number | null = null;
      let winner: SceneInteractable | null = null;
      for (const item of list) {
        const d = item.aim(source, origin, direction);
        if (d === null || (best !== null && d >= best)) continue;
        best = d;
        winner = item;
      }
      clearOthers(source, winner);
      if (winner) aimed.set(source, winner);
      return best;
    },
    clearAim(source) {
      aimed.delete(source);
      clearOthers(source, null);
    },
    setLocalHand(hand, position, quaternion) {
      for (const item of list) item.setLocalHand(hand, position, quaternion);
    },
    press(source) {
      const holder = holderOf(source);
      if (holder) return holder.press(source);
      const first = aimed.get(source);
      if (first?.press(source)) return took(source, first);
      for (const item of list) if (item !== first && item.press(source)) return took(source, item);
      return false;
    },
    release(source) {
      pressed.delete(source);
      for (const item of list) item.release(source);
    },
    releaseAll() {
      pressed.clear();
      for (const item of list) item.releaseAll();
    },
  };
}
