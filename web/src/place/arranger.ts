/**
 * Moving the things in the room. Point at something near and a handle appears above it; taken by the handle
 * it follows the ray, stands on the floor when it is low, turns with the stick sideways and comes nearer or
 * goes further with the stick forward and back. What was put down is remembered in the `PlacementBook`.
 */
import * as THREE from 'three';
import type { PlacementItem, Vec3Tuple } from '../protocol/packets.ts';
import type { SceneInteractable } from '../scene/lobbyScene.ts';
import { LAYERS } from '../ui/layers.ts';
import type { Movable } from './movables.ts';
import type { PlacementBook } from './placements.ts';

type Source = Parameters<SceneInteractable['aim']>[0];
type Hand = Exclude<Source, 'flat'>;
const SOURCES: readonly Source[] = ['left', 'right', 'flat'];

/** A thing this far along the ray, at most, shows its handle. */
const NEAR_M = 3.5;
/** A handle stays this long after the ray has left the thing, for the ray to get to it. */
const LINGER_MS = 1500;
const HANDLE_LIFT_M = 0.14;
const HANDLE_AIM_M = 0.08;
const HANDLE_REACH_M = 0.12;
/** Lower than this it stands on the floor. */
export const FLOOR_SNAP_M = 0.25;
const TURN_RAD_PER_SEC = 1.8;
const PUSH_M_PER_SEC = 1.5;
/** A notch of the mouse wheel. */
const WHEEL_TURN_RAD = Math.PI / 12;
const MIN_DIST_M = 0.3;
const MAX_DIST_M = 10;
/** How often the other side hears where a thing being carried is. */
const SEND_MS = 66;

interface Hold {
  movable: Movable;
  /** Of the handle, along the ray. */
  dist: number;
  /** From where the ray held it to the point it stands on. */
  offset: THREE.Vector3;
  yaw: number;
  from: Vec3Tuple;
  sentMs: number;
}

interface Pointer {
  origin: THREE.Vector3;
  direction: THREE.Vector3;
  /** Whose handle shows for this pointer, and until when without being pointed at. */
  shown: Movable | null;
  untilMs: number;
  onHandle: boolean;
  handle: THREE.Group | null;
}

export interface ArrangerOptions {
  book: PlacementBook;
  /** What is in the room now. */
  movables: () => readonly Movable[];
  /** A player here moved something: `done` once it is put down. */
  moved: (item: PlacementItem, done: boolean) => void;
}

export class Arranger implements SceneInteractable {
  /** Holds the handles. */
  readonly group = new THREE.Group();
  private readonly pointers: Record<Source, Pointer>;
  private readonly holds = new Map<Source, Hold>();
  private readonly hands: Record<Hand, THREE.Vector3 | null> = { left: null, right: null };
  private readonly knob = new THREE.OctahedronGeometry(0.035);
  private readonly ring = new THREE.TorusGeometry(0.062, 0.006, 6, 24);
  private readonly idle = handleMaterial(0x7dd3fc);
  private readonly lit = handleMaterial(0xffffff);
  private readonly floorMark: THREE.Mesh;
  private nowMs = 0;
  private readonly tmp = new THREE.Vector3();

  constructor(private readonly options: ArrangerOptions) {
    this.group.name = 'arranger';
    const pointer = (): Pointer => ({ origin: new THREE.Vector3(), direction: new THREE.Vector3(0, 0, -1), shown: null, untilMs: 0, onHandle: false, handle: null });
    this.pointers = { left: pointer(), right: pointer(), flat: pointer() };
    // Under what is carried while it stands on the floor.
    this.floorMark = new THREE.Mesh(new THREE.RingGeometry(0.28, 0.32, 40), this.idle);
    this.floorMark.rotation.x = -Math.PI / 2;
    this.floorMark.visible = false;
    this.group.add(this.floorMark);
  }

  /** Puts everything that is not being carried where the record has it. */
  apply(): void {
    for (const movable of this.options.movables()) {
      // The world's entities keep their own places; the record only serves to make them there again.
      if (movable.grab) continue;
      const item = this.options.book.get(movable.key);
      if (item && !this.holdsKey(movable.key)) movable.moveTo(this.tmp.fromArray(item.pos), item.yaw);
    }
  }

  isHolding(source: Source): boolean {
    return this.holds.has(source);
  }

  private holdsKey(key: string): boolean {
    for (const hold of this.holds.values()) if (hold.movable.key === key) return true;
    return false;
  }

  /** Every frame, for each pointer, whatever its ray ends up on: decides whose handle shows. */
  look(source: Source, origin: THREE.Vector3, direction: THREE.Vector3): void {
    const p = this.pointers[source];
    p.origin.copy(origin);
    p.direction.copy(direction);
    p.onHandle = false;
    if (this.holds.has(source)) return;
    if (p.shown && this.handleDistance(p.shown, p) !== null) {
      p.onHandle = true;
      p.untilMs = this.nowMs + LINGER_MS;
      return;
    }
    let best: Movable | null = null;
    let bestDist = NEAR_M;
    for (const movable of this.options.movables()) {
      const dist = movable.intersect(origin, direction);
      if (dist === null || dist > bestDist) continue;
      best = movable;
      bestDist = dist;
    }
    if (!best) return;
    p.shown = best;
    p.untilMs = this.nowMs + LINGER_MS;
  }

  private handleSpot(movable: Movable): THREE.Vector3 {
    const at = movable.top(this.tmp);
    at.y += HANDLE_LIFT_M;
    return at;
  }

  private handleDistance(movable: Movable, { origin, direction }: Pointer): number | null {
    const to = this.handleSpot(movable).sub(origin);
    const along = to.dot(direction);
    return along > 0 && to.lengthSq() - along * along <= HANDLE_AIM_M ** 2 ? along : null;
  }

  /** The handle a hand is touching. */
  private inReach(source: Source): Movable | null {
    const hand = source === 'flat' ? null : this.hands[source];
    if (!hand) return null;
    for (const movable of this.options.movables()) {
      if (this.handleSpot(movable).distanceTo(hand) <= HANDLE_REACH_M) return movable;
    }
    return null;
  }

  aim(source: Source, origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    const p = this.pointers[source];
    p.origin.copy(origin);
    p.direction.copy(direction);
    const hold = this.holds.get(source);
    if (hold) return hold.dist;
    if (this.inReach(source)) return 0;
    return p.onHandle && p.shown ? this.handleDistance(p.shown, p) : null;
  }

  clearAim(source: Source): void {
    this.pointers[source].onHandle = false;
  }

  setLocalHand(hand: Hand, position: THREE.Vector3 | null): void {
    if (!position) this.hands[hand] = null;
    else (this.hands[hand] ??= new THREE.Vector3()).copy(position);
  }

  press(source: Source): boolean {
    if (this.holds.has(source)) return true;
    const p = this.pointers[source];
    const near = this.inReach(source);
    const movable = near ?? (p.onHandle ? p.shown : null);
    // The list is made anew as things come and go.
    const current = movable && this.options.movables().find((m) => m.key === movable.key);
    if (!current) return false;
    if (this.holdsKey(current.key) || (current.grab && !current.grab())) return false;
    const handle = this.handleSpot(current).clone();
    const base = current.base(new THREE.Vector3());
    // The point of the ray that has it, so that nothing jumps as it is taken.
    const along = THREE.MathUtils.clamp(handle.sub(p.origin).dot(p.direction), MIN_DIST_M, MAX_DIST_M);
    const dist = near ? Math.max(MIN_DIST_M, this.handleSpot(current).distanceTo(p.origin)) : along;
    const at = near ? this.handleSpot(current).clone() : p.origin.clone().addScaledVector(p.direction, dist);
    this.holds.set(source, {
      movable: current,
      dist,
      offset: base.clone().sub(at),
      yaw: current.yaw(),
      from: (this.options.book.get(current.key)?.from ?? base.toArray()) as Vec3Tuple,
      sentMs: -Infinity,
    });
    p.shown = current;
    return true;
  }

  /** The stick of a hand that carries something (or the mouse wheel); false when it carries nothing. */
  stick(source: Source, x: number, y: number, dtSec: number): boolean {
    const hold = this.holds.get(source);
    if (!hold) return false;
    if (source === 'flat') hold.yaw += y * WHEEL_TURN_RAD;
    // One thing at a time, by which way it is pushed more.
    else if (Math.abs(x) > Math.abs(y)) hold.yaw -= x * TURN_RAD_PER_SEC * dtSec;
    else hold.dist = THREE.MathUtils.clamp(hold.dist - y * PUSH_M_PER_SEC * dtSec, MIN_DIST_M, MAX_DIST_M);
    return true;
  }

  release(source: Source): void {
    const hold = this.holds.get(source);
    if (!hold) return;
    this.put(source, hold, true);
    this.holds.delete(source);
    hold.movable.drop?.();
    this.pointers[source].untilMs = this.nowMs + LINGER_MS;
  }

  releaseAll(): void {
    for (const source of SOURCES) this.release(source);
  }

  /** Moves what is held to where the ray has it, and records it. */
  private put(source: Source, hold: Hold, done: boolean): void {
    const { origin, direction } = this.pointers[source];
    const base = this.tmp.copy(origin).addScaledVector(direction, hold.dist).add(hold.offset);
    if (base.y < FLOOR_SNAP_M) base.y = 0;
    const to = base.clone();
    hold.movable.moveTo(to, hold.yaw);
    this.floorMark.position.set(to.x, 0.005, to.z);
    this.floorMark.visible = !done && to.y === 0;
    if (!done && this.nowMs - hold.sentMs < SEND_MS) return;
    hold.sentMs = this.nowMs;
    const { book, moved } = this.options;
    const world = hold.movable.grab !== undefined;
    // An entity's way there is told by the world's own messages; the record is for afterwards.
    if (world && !done) return;
    moved(book.set(hold.movable.key, to.toArray(), hold.yaw, world ? hold.from : undefined), done);
  }

  /** Call once a frame. */
  update(nowMs: number): void {
    this.nowMs = nowMs;
    if (this.holds.size === 0) this.floorMark.visible = false;
    for (const source of SOURCES) {
      const p = this.pointers[source];
      const hold = this.holds.get(source);
      if (hold) this.put(source, hold, false);
      else if (p.shown && nowMs > p.untilMs) p.shown = null;
      const shown = hold?.movable ?? p.shown;
      if (!shown) {
        if (p.handle) p.handle.visible = false;
        continue;
      }
      if (!p.handle) this.group.add((p.handle = this.makeHandle()));
      p.handle.visible = true;
      p.handle.position.copy(this.handleSpot(shown));
      p.handle.rotation.y = hold ? hold.yaw : nowMs / 700;
      const material = hold || p.onHandle ? this.lit : this.idle;
      for (const part of p.handle.children) (part as THREE.Mesh).material = material;
    }
  }

  private makeHandle(): THREE.Group {
    const handle = new THREE.Group();
    const ring = new THREE.Mesh(this.ring, this.idle);
    ring.rotation.x = Math.PI / 2;
    handle.add(new THREE.Mesh(this.knob, this.idle), ring);
    for (const part of handle.children) part.renderOrder = LAYERS.arrange;
    return handle;
  }

  dispose(): void {
    this.group.removeFromParent();
    this.knob.dispose();
    this.ring.dispose();
    this.floorMark.geometry.dispose();
    this.idle.dispose();
    this.lit.dispose();
  }
}

/** Drawn over whatever is in front: a handle that cannot be seen cannot be taken. */
function handleMaterial(color: number): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({ color, transparent: true, depthTest: false, toneMapped: false });
}
