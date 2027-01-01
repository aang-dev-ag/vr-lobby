/**
 * The gizmo: the one handle of everything a player can move (ui/movable.ts). Point at a thing and a knob in
 * a ring appears above it; point at that and it says what can be done. Held with the grip the thing follows
 * the ray, twisting the wrist like a steering wheel turns it around the held point, and the stick forward
 * and back brings it nearer or further while left and right still turn the player. The trigger opens the
 * thing's menu (ui/optionsMenu.ts): who sees it,
 * and what else it can be told. A bare hand and the mouse have one press for both: let go at once it opens
 * the menu, dragged it moves. A thing with a sign (an agent) wears that in place of the knob, and its gizmo
 * may stand without being pointed at. What both players see by nature is remembered in the `PlacementBook`
 * and told to the other; nothing else is. A panel is also taken by the grip anywhere on its face, where the
 * grip does nothing else there (`Movable.face`).
 */
import * as THREE from 'three';
import type { PlacementItem } from '../protocol/controlMessages.ts';
import type { Vec3Tuple } from '../protocol/packets.ts';
import type { SceneGizmos, ScreenButton } from '../scene/types.ts';
import { drawThrough, LAYERS } from '../ui/layers.ts';
import type { GizmoSign, Movable } from '../ui/movable.ts';
import { OptionsMenu } from '../ui/optionsMenu.ts';
import { Tag } from '../ui/tag.ts';
import type { Measure } from '../ui/text.ts';
import type { PlacementBook } from './placements.ts';

type Source = Parameters<SceneGizmos['aim']>[0];
type Hand = Exclude<Source, 'flat'>;
const SOURCES: readonly Source[] = ['left', 'right', 'flat'];
const UP = new THREE.Vector3(0, 1, 0);

/** A gizmo stays this long after the ray has left the thing, for the ray to get to it. */
const LINGER_MS = 1500;
const HANDLE_LIFT_M = 0.14;
const HANDLE_AIM_M = 0.08;
const HANDLE_REACH_M = 0.12;
/** A sign is this wide, and the ring sits this far under its middle. */
const SIGN_M = 0.09;
const SIGN_RING_M = 0.055;
/** A panel's face this near to where the laser ends is what the laser is on. */
const SAME_DIST_M = 0.01;
/** Seen from further than this, a gizmo and its words grow, so that they can still be read and hit. */
const FULL_SIZE_M = 2.5;
/** The words' letters are this tall to the eye from `WORDS_AT_M`, and as large to it from nearer or further: over 1°. */
const WORDS_LETTER_M = 0.024;
const WORDS_AT_M = 1.15;
/** Lower than this it stands on the floor. */
export const FLOOR_SNAP_M = 0.25;
const PUSH_M_PER_SEC = 2;
/** Initial wrist roll ignored before turning begins, so gripping or moving straight never skews an object. */
export const WRIST_DEADZONE_RAD = 0.08;
/** Object yaw per radian of wrist twist past the deadzone. */
export const WRIST_TURN_GAIN = 1.5;
/** Minimum horizontal component squared of the forward ray (~16° from vertical) before roll freezes. */
const POLE_SIN_SQ = 0.08;
/** A notch of the mouse wheel. */
const WHEEL_TURN_RAD = Math.PI / 12;
const MIN_DIST_M = 0.3;
const MAX_DIST_M = 12;
/** How often the other side hears where a thing being carried is. */
const SEND_MS = 66;
/** A pinch or a click this short, that hardly moved, opens the menu in place of moving the thing. */
const TAP_MS = 600;
const TAP_TURN_RAD = 0.05;
const TAP_MOVE_M = 0.06;

const rollFwd = new THREE.Vector3();
const rollUp = new THREE.Vector3();

function wrapAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

/**
 * Gravity-referenced roll around the pointing axis (`-Z`), positive clockwise from the player's view
 * (steering wheel right). Invariant to yaw around world UP; returns null near straight up or down.
 */
export function wristRoll(quaternion: THREE.Quaternion): number | null {
  const fwd = rollFwd.set(0, 0, -1).applyQuaternion(quaternion);
  const horizSq = fwd.x * fwd.x + fwd.z * fwd.z;
  if (horizSq < POLE_SIN_SQ) return null;
  const inv = 1 / Math.sqrt(horizSq);
  const rx = -fwd.z * inv;
  const rz = fwd.x * inv;
  const ux = -rz * fwd.y;
  const uy = rz * fwd.x - rx * fwd.z;
  const uz = rx * fwd.y;
  const up = rollUp.set(0, 1, 0).applyQuaternion(quaternion);
  return Math.atan2(up.x * rx + up.z * rz, up.x * ux + up.y * uy + up.z * uz);
}

/** What the gizmo says, by what points at it. */
export const GIZMO_WORDS = {
  controller: 'Grip: move · Trigger: options',
  hand: 'Pinch: options · Pinch and drag: move',
  mouse: 'Click: options · Drag: move',
} as const;
/** Of what cannot be moved. */
const FIXED_WORDS = { controller: 'Trigger: options', hand: 'Pinch: options', mouse: 'Click: options' } as const;

interface Hold {
  movable: Movable;
  /** Of the gizmo, along the ray. */
  dist: number;
  /** From where the ray held it to the point that is moved, in the thing's yaw-0 frame. */
  offset: THREE.Vector3;
  yaw: number;
  rigYaw: number;
  roll: number | null;
  startRoll: number | null;
  turned: boolean;
  pushing: boolean;
  from: Vec3Tuple;
  sentMs: number;
  /** The button that holds it. */
  button: ScreenButton;
  /** A bare hand or the mouse that has not yet moved: let go now, it was a tap. `open`: its menu was up. */
  tap: { atMs: number; origin: THREE.Vector3; direction: THREE.Vector3; open: boolean } | null;
}

interface Pointer {
  origin: THREE.Vector3;
  direction: THREE.Vector3;
  /** Whose gizmo shows for this pointer, and until when without being pointed at. */
  shown: Movable | null;
  untilMs: number;
  onHandle: boolean;
  onMenu: boolean;
  /** A hand with no controller in it. */
  bare: boolean;
  rayRoll: number | null;
  handRoll: number | null;
  rigYaw: number;
  handle: THREE.Group | null;
  words: { group: THREE.Group; tag: Tag } | null;
}

export interface ArrangerOptions {
  book: PlacementBook;
  /** What can be moved now. */
  movables: () => readonly Movable[];
  /** A player here moved something that both see: `done` once it is put down. */
  moved: (item: PlacementItem, done: boolean) => void;
  /** Where the player's head is, in the room. */
  head: () => THREE.Vector3;
  /** Without a canvas (a test in Node) text is measured roughly. */
  measure?: Measure;
  /** When true, twisting the wrist rotates a held gizmo in the opposite direction. */
  invertWristTurn?: () => boolean;
  /** Lets go of what `movables` holds on to. */
  dispose?: () => void;
}

export class Arranger implements SceneGizmos {
  /** Holds the gizmos and the menu. */
  readonly group = new THREE.Group();
  private readonly pointers: Record<Source, Pointer>;
  private readonly holds = new Map<Source, Hold>();
  private readonly hands: Record<Hand, THREE.Vector3 | null> = { left: null, right: null };
  private readonly knob = new THREE.OctahedronGeometry(0.035);
  private readonly ring = new THREE.TorusGeometry(0.062, 0.006, 6, 24);
  private readonly idle = handleMaterial(0x7dd3fc);
  private readonly lit = handleMaterial(0xffffff);
  private readonly floorMark: THREE.Mesh;
  /** The gizmos that stand with nothing pointing at them, by what they are of. */
  private readonly standing = new Map<string, THREE.Group>();
  /** One sign of each look, made when first worn; what a gizmo wears is a copy of its mesh. */
  private readonly signs = new Map<string, Tag>();
  /** The open menu, and whose it is. */
  private menu: { of: Movable; view: OptionsMenu } | null = null;
  private menuAim: Source | null = null;
  private menuHeld: Source | null = null;
  /** The buttons that are down and were taken here, as `source:button`. */
  private readonly used = new Set<string>();
  private pulled: string | null = null;
  private nowMs = 0;
  private readonly tmp = new THREE.Vector3();
  /** Where the gizmo being drawn is; not `tmp`, which the next thing asked about takes. */
  private readonly spot = new THREE.Vector3();
  /** Scratch of `update`: the keys there are, those a pointer has, and those that stand by themselves. */
  private readonly live = new Set<string>();
  private readonly taken = new Set<string>();
  private readonly stands = new Set<string>();

  constructor(private readonly options: ArrangerOptions) {
    this.group.name = 'arranger';
    // The menu and the words are not in the way of a panel that opens (openSpot.ts).
    this.group.userData.passing = true;
    const pointer = (): Pointer => ({ origin: new THREE.Vector3(), direction: new THREE.Vector3(0, 0, -1), shown: null, untilMs: 0, onHandle: false, onMenu: false, bare: false, rayRoll: null, handRoll: null, rigYaw: 0, handle: null, words: null });
    this.pointers = { left: pointer(), right: pointer(), flat: pointer() };
    // Under what is carried while it stands on the floor.
    this.floorMark = new THREE.Mesh(new THREE.RingGeometry(0.28, 0.32, 40), this.idle);
    this.floorMark.rotation.x = -Math.PI / 2;
    this.floorMark.visible = false;
    this.group.add(this.floorMark);
  }

  /** Puts everything that both see and nobody carries where the record has it. */
  apply(): void {
    for (const movable of this.options.movables()) {
      // The world's entities keep their own places; the record only serves to make them there again.
      if (movable.sharing !== 'both' || movable.grab) continue;
      const item = this.options.book.get(movable.key);
      if (item && !this.holdsKey(movable.key)) movable.moveTo(this.tmp.fromArray(item.pos), item.yaw);
    }
  }

  isHolding(source: Source): boolean {
    return this.holds.has(source) || this.menuHeld === source;
  }

  get busy(): boolean {
    return this.holds.size > 0 || this.menuHeld !== null;
  }

  private holdsKey(key: string): boolean {
    for (const hold of this.holds.values()) if (hold.movable.key === key) return true;
    return false;
  }

  private find(key: string, movables = this.options.movables()): Movable | undefined {
    return movables.find((m) => m.key === key);
  }

  private handleSpot(movable: Movable): THREE.Vector3 {
    const at = movable.top(this.tmp);
    at.y += movable.lift ?? HANDLE_LIFT_M;
    return at;
  }

  private size(spot: THREE.Vector3, from: THREE.Vector3): number {
    return Math.max(1, spot.distanceTo(from) / FULL_SIZE_M);
  }

  private handleDistance(movable: Movable, { origin, direction }: Pointer): number | null {
    const spot = this.handleSpot(movable);
    const radius = HANDLE_AIM_M * this.size(spot, origin);
    const to = spot.sub(origin);
    const along = to.dot(direction);
    return along > 0 && to.lengthSq() - along * along <= radius ** 2 ? along : null;
  }

  /** The gizmo a hand is touching. */
  private inReach(source: Source, movables: readonly Movable[]): Movable | null {
    const hand = source === 'flat' ? null : this.hands[source];
    if (!hand) return null;
    for (const movable of movables) {
      if (this.handleSpot(movable).distanceTo(hand) <= HANDLE_REACH_M) return movable;
    }
    return null;
  }

  /** Decides whose gizmo shows for a pointer, and whether it is on one. */
  private look(p: Pointer, movables: readonly Movable[]): void {
    p.onHandle = false;
    // A gizmo that shows, whichever pointer called it up, is taken by any.
    let best: Movable | null = null;
    let bestDist = Infinity;
    const take = (movable: Movable | null): void => {
      const dist = movable ? this.handleDistance(movable, p) : null;
      if (dist === null || dist >= bestDist) return;
      best = movable;
      bestDist = dist;
    };
    for (const source of SOURCES) take(this.pointers[source].shown);
    for (const movable of movables) if (movable.sign?.().standing) take(movable);
    if (best) p.onHandle = true;
    else {
      for (const movable of movables) {
        const dist = movable.intersect(p.origin, p.direction);
        if (dist === null || dist >= bestDist || dist > MAX_DIST_M) continue;
        best = movable;
        bestDist = dist;
      }
    }
    if (!best) return;
    p.shown = best;
    p.untilMs = this.nowMs + LINGER_MS;
  }

  /** Where the ray meets the menu, moving its one pointer there; null when it does not. */
  private aimMenu(source: Source, p: Pointer): number | null {
    const menu = this.menu;
    if (!menu) return null;
    const dist = menu.view.intersect(p.origin, p.direction);
    if (dist === null && this.menuHeld !== source) {
      if (this.menuAim === source) {
        this.menuAim = null;
        menu.view.clearAim();
      }
      return null;
    }
    // One pointer: what holds it keeps it.
    if (this.menuHeld === null || this.menuHeld === source) {
      this.menuAim = source;
      menu.view.aim(p.origin, p.direction);
    }
    // Its gizmo stays while its menu is pointed at.
    p.shown = menu.of;
    p.untilMs = this.nowMs + LINGER_MS;
    return dist ?? p.origin.distanceTo(menu.view.group.position);
  }

  aim(source: Source, origin: THREE.Vector3, direction: THREE.Vector3, orientation?: THREE.Quaternion, rigYaw?: number): number | null {
    const p = this.pointers[source];
    p.origin.copy(origin);
    p.direction.copy(direction);
    p.rayRoll = orientation ? wristRoll(orientation) : null;
    if (rigYaw !== undefined) p.rigYaw = rigYaw;
    p.onHandle = p.onMenu = false;
    const hold = this.holds.get(source);
    if (hold) return hold.dist;
    const menu = this.aimMenu(source, p);
    if (menu !== null) {
      p.onMenu = true;
      return menu;
    }
    const movables = this.options.movables();
    this.look(p, movables);
    if (this.inReach(source, movables)) return 0;
    return p.onHandle && p.shown ? this.handleDistance(p.shown, p) : null;
  }

  clearAim(source: Source): void {
    const p = this.pointers[source];
    p.onHandle = p.onMenu = false;
    p.rayRoll = null;
    if (this.menuAim === source && this.menuHeld !== source) {
      this.menuAim = null;
      this.menu?.view.clearAim();
    }
  }

  setLocalHand(hand: Hand, position: THREE.Vector3 | null, bare: boolean, quaternion?: THREE.Quaternion | null): void {
    const p = this.pointers[hand];
    p.bare = bare;
    if (!position) {
      this.hands[hand] = null;
      p.handRoll = null;
    } else {
      (this.hands[hand] ??= new THREE.Vector3()).copy(position);
      p.handRoll = quaternion ? wristRoll(quaternion) : null;
    }
  }

  private rollOf(p: Pointer): number | null {
    return p.bare ? (p.handRoll ?? p.rayRoll) : (p.rayRoll ?? p.handRoll);
  }

  private openMenu(movable: Movable): void {
    this.closeMenu();
    const view = new OptionsMenu(movable, this.handleSpot(movable).clone(), this.options.head().clone(), () => this.closeMenu(), this.options.measure);
    this.menu = { of: movable, view };
    this.group.add(view.group);
    movable.opened?.();
  }

  private closeMenu(): void {
    this.menu?.view.dispose();
    this.menu = null;
    this.menuAim = this.menuHeld = null;
    for (const source of SOURCES) this.pointers[source].onMenu = false;
  }

  /** Opens or puts away the menu of the thing `key`, for what does so without a press: a fingertip in its sign. */
  toggleMenu(key: string): void {
    const movable = this.find(key);
    if (!movable || this.holdsKey(key)) return;
    const open = this.menu?.of.key === key;
    this.closeMenu();
    if (!open) this.openMenu(movable);
  }

  /** The key of the thing whose menu is open, or null. */
  get menuFor(): string | null {
    return this.menu?.of.key ?? null;
  }

  press(source: Source, button: ScreenButton): boolean {
    const id = `${source}:${button}`;
    const p = this.pointers[source];
    // A hand that carries something does nothing else.
    if (this.holds.has(source)) {
      this.used.add(id);
      return true;
    }
    if (p.onMenu && this.menu) {
      this.used.add(id);
      if (button === 'right') this.closeMenu();
      else if (this.menuHeld === null) {
        this.menuAim = source;
        this.menu.view.aim(p.origin, p.direction);
        if (this.menu.view.press()) this.menuHeld = source;
      }
      return true;
    }
    const movables = this.options.movables();
    const near = this.inReach(source, movables);
    const movable = near ?? (p.onHandle ? p.shown : null);
    // The list is made anew as things come and go.
    const current = movable && this.find(movable.key, movables);
    if (!current) {
      // Pressed elsewhere: the menu goes, and the press does what it does there.
      this.closeMenu();
      return false;
    }
    // A gizmo that a hand is on was touched open, perhaps: a press there does not put its menu away.
    const open = !near && this.menu?.of.key === current.key;
    const tapOrDrag = source === 'flat' || p.bare;
    this.closeMenu();
    // What cannot be moved only has its menu, for every way of pressing.
    if (button === 'left' && (!tapOrDrag || current.fixed)) {
      this.used.add(id);
      if (!open) this.openMenu(current);
      return true;
    }
    const spot = this.handleSpot(current).clone();
    // The point of the ray that has it, so that nothing jumps as it is taken.
    const along = THREE.MathUtils.clamp(spot.clone().sub(p.origin).dot(p.direction), MIN_DIST_M, MAX_DIST_M);
    const dist = near ? Math.max(MIN_DIST_M, spot.distanceTo(p.origin)) : along;
    // Also for one a hand is on, whose ray does not pass through its gizmo.
    const at = p.origin.clone().addScaledVector(p.direction, dist);
    if (!this.take(source, current, dist, at, button)) return false;
    this.used.add(id);
    if (tapOrDrag) this.holds.get(source)!.tap = { atMs: this.nowMs, origin: p.origin.clone(), direction: p.direction.clone(), open };
    return true;
  }

  /**
   * The grip went down with the laser on a panel, `dist` along the ray: takes the panel whose face is there,
   * to be held as by its gizmo. False when the grip does not move what is there.
   */
  grip(source: Hand, origin: THREE.Vector3, direction: THREE.Vector3, dist: number): boolean {
    const there = (at: number | null): boolean => at !== null && Math.abs(at - dist) < SAME_DIST_M;
    let movable: Movable | undefined;
    for (const m of this.options.movables()) {
      if (!m.face) continue;
      if (there(m.face(origin, direction))) movable ??= m;
      // Something there has its own use for the grip: no panel that crosses it takes the grip from it.
      else if (there(m.intersect(origin, direction))) return false;
    }
    if (!movable) return false;
    const p = this.pointers[source];
    p.origin.copy(origin);
    p.direction.copy(direction);
    this.closeMenu();
    const held = THREE.MathUtils.clamp(dist, MIN_DIST_M, MAX_DIST_M);
    if (!this.take(source, movable, held, origin.clone().addScaledVector(direction, held), 'right')) return false;
    this.used.add(`${source}:right`);
    return true;
  }

  /** `source` takes `movable`, which its ray has at `at`, `dist` along it. */
  private take(source: Source, movable: Movable, dist: number, at: THREE.Vector3, button: ScreenButton): boolean {
    if (this.holdsKey(movable.key) || (movable.grab && !movable.grab())) return false;
    const base = movable.base(new THREE.Vector3());
    const yaw = movable.yaw();
    const offset = base.clone().sub(at).applyAxisAngle(UP, -yaw);
    const p = this.pointers[source];
    const roll = this.rollOf(p);
    const recorded = movable.sharing === 'both' ? this.options.book.get(movable.key)?.from : undefined;
    this.holds.set(source, {
      movable,
      dist,
      offset,
      yaw,
      rigYaw: p.rigYaw,
      roll,
      startRoll: roll,
      turned: false,
      pushing: false,
      from: (recorded ?? base.toArray()) as Vec3Tuple,
      sentMs: -Infinity,
      button,
      tap: null,
    });
    p.shown = movable;
    return true;
  }

  /** The press being handled pulled this thing into the room (null: forget any before it). */
  pull(key: string | null): void {
    this.pulled = key;
  }

  /** The press of `source`'s trigger carries what was pulled, by its gizmo at `point`; false when nothing was. */
  carry(source: Source, origin: THREE.Vector3, point: THREE.Vector3, orientation?: THREE.Quaternion, rigYaw?: number): boolean {
    const movable = this.pulled === null ? undefined : this.find(this.pulled);
    this.pulled = null;
    if (!movable) return false;
    const p = this.pointers[source];
    p.origin.copy(origin);
    p.direction.copy(point).sub(origin).normalize();
    p.rayRoll = orientation ? wristRoll(orientation) : null;
    if (rigYaw !== undefined) p.rigYaw = rigYaw;
    if (!this.take(source, movable, THREE.MathUtils.clamp(origin.distanceTo(point), MIN_DIST_M, MAX_DIST_M), this.handleSpot(movable).clone(), 'left')) return false;
    this.used.add(`${source}:left`);
    return true;
  }

  /** The stick of a hand that carries something (VR: push/pull only; mouse: wheel turns it). */
  stick(source: Source, x: number, y: number, dtSec: number): boolean {
    const hold = this.holds.get(source);
    if (!hold) return false;
    if (source === 'flat') {
      if (x !== 0 || y !== 0) this.moveOff(source, hold);
      hold.yaw += y * WHEEL_TURN_RAD;
      return true;
    }
    if (x === 0 && y === 0) {
      hold.pushing = false;
      return false;
    }
    if (!hold.pushing && Math.abs(y) <= Math.abs(x)) return false;
    hold.pushing = true;
    this.moveOff(source, hold);
    hold.dist = THREE.MathUtils.clamp(hold.dist - y * PUSH_M_PER_SEC * dtSec, MIN_DIST_M, MAX_DIST_M);
    return true;
  }

  release(source: Source, button: ScreenButton): boolean {
    if (!this.used.delete(`${source}:${button}`)) return false;
    if (this.menuHeld === source && button === 'left') {
      this.menuHeld = null;
      this.menu?.view.release();
    } else if (this.holds.get(source)?.button === button) this.letGo(source);
    return true;
  }

  private letGo(source: Source): void {
    const hold = this.holds.get(source);
    if (!hold) return;
    const tapped = hold.tap !== null && this.nowMs - hold.tap.atMs <= TAP_MS;
    if (!hold.tap) this.put(source, hold, true);
    this.holds.delete(source);
    hold.movable.drop?.();
    this.pointers[source].untilMs = this.nowMs + LINGER_MS;
    if (tapped && !hold.tap!.open) this.openMenu(hold.movable);
  }

  releaseAll(): void {
    for (const source of SOURCES) {
      const hold = this.holds.get(source);
      if (hold) hold.tap = hold.tap && { ...hold.tap, atMs: -Infinity };
      this.letGo(source);
    }
    this.closeMenu();
    this.used.clear();
    this.pulled = null;
  }

  /** A bare hand or the mouse meant to move it after all; it goes on from where the thing is. */
  private moveOff(source: Source, hold: Hold): void {
    if (!hold.tap) return;
    hold.tap = null;
    const p = this.pointers[source];
    const { origin, direction } = p;
    hold.movable.base(hold.offset).sub(this.tmp.copy(origin).addScaledVector(direction, hold.dist)).applyAxisAngle(UP, -hold.yaw);
    hold.rigYaw = p.rigYaw;
    hold.roll = hold.startRoll = this.rollOf(p);
    hold.turned = false;
  }

  private applyTurn(p: Pointer, hold: Hold): void {
    const dRig = wrapAngle(p.rigYaw - hold.rigYaw);
    hold.rigYaw = p.rigYaw;
    hold.yaw += dRig;

    const roll = this.rollOf(p);
    if (roll === null) {
      hold.roll = null;
      return;
    }
    if (hold.roll === null) {
      hold.roll = roll;
      if (!hold.turned && hold.startRoll === null) hold.startRoll = roll;
      return;
    }
    const sign = this.options.invertWristTurn?.() ? 1 : -1;
    if (!hold.turned) {
      const fromStart = wrapAngle(roll - (hold.startRoll ?? roll));
      if (Math.abs(fromStart) >= WRIST_DEADZONE_RAD) {
        hold.turned = true;
        const excess = fromStart - Math.sign(fromStart) * WRIST_DEADZONE_RAD;
        hold.yaw += sign * excess * WRIST_TURN_GAIN;
      }
      hold.roll = roll;
      return;
    }
    const dRoll = wrapAngle(roll - hold.roll);
    hold.roll = roll;
    hold.yaw += sign * dRoll * WRIST_TURN_GAIN;
  }

  /** Moves what is held to where the ray has it, and records it. */
  private put(source: Source, hold: Hold, done: boolean): void {
    const p = this.pointers[source];
    const { origin, direction } = p;
    if (hold.tap) {
      const roll = this.rollOf(p);
      const rolled = roll !== null && hold.startRoll !== null && Math.abs(wrapAngle(roll - hold.startRoll)) >= WRIST_DEADZONE_RAD;
      if (!rolled && direction.angleTo(hold.tap.direction) < TAP_TURN_RAD && origin.distanceTo(hold.tap.origin) < TAP_MOVE_M && this.nowMs - hold.tap.atMs <= TAP_MS) return;
      this.moveOff(source, hold);
    }
    this.applyTurn(p, hold);
    const at = origin.clone().addScaledVector(direction, hold.dist);
    const base = at.clone().add(this.tmp.copy(hold.offset).applyAxisAngle(UP, hold.yaw));
    const onFloor = hold.movable.floor === true && base.y < FLOOR_SNAP_M;
    if (onFloor) base.y = 0;
    hold.movable.moveTo(base.clone(), hold.yaw);
    this.floorMark.position.set(base.x, 0.005, base.z);
    this.floorMark.visible = !done && onFloor;
    // Only what both see is recorded and told: where a player keeps their own things stays with them.
    if (hold.movable.sharing !== 'both') return;
    if (!done && this.nowMs - hold.sentMs < SEND_MS) return;
    hold.sentMs = this.nowMs;
    const { book, moved } = this.options;
    const world = hold.movable.grab !== undefined;
    // An entity's way there is told by the world's own messages; the record is for afterwards.
    if (world && !done) return;
    moved(book.set(hold.movable.key, base.toArray(), hold.yaw, world ? hold.from : undefined), done);
  }

  /** Call once a frame. */
  update(nowMs: number): void {
    this.nowMs = nowMs;
    if (this.holds.size === 0) this.floorMark.visible = false;
    const movables = this.options.movables();
    const live = this.live;
    live.clear();
    for (const movable of movables) live.add(movable.key);
    if (this.menu) {
      if (!live.has(this.menu.of.key)) this.closeMenu();
      else this.menu.view.refresh(this.menu.of);
    }
    for (const source of SOURCES) {
      const p = this.pointers[source];
      const hold = this.holds.get(source);
      if (hold) this.put(source, hold, false);
      else if (p.shown) {
        // A still mouse tells of itself only when it moves: what it is on stays, as does the gizmo of an open menu.
        if (p.onHandle || p.onMenu || p.shown.key === this.menu?.of.key) p.untilMs = nowMs + LINGER_MS;
        if (nowMs > p.untilMs || !live.has(p.shown.key)) p.shown = null;
      }
      this.draw(source, p, hold);
    }
    this.drawStanding(movables);
  }

  private drawStanding(movables: readonly Movable[]): void {
    const { taken, stands } = this;
    taken.clear();
    stands.clear();
    for (const source of SOURCES) {
      const of = this.holds.get(source)?.movable ?? this.pointers[source].shown;
      if (of) taken.add(of.key);
    }
    for (const movable of movables) {
      if (taken.has(movable.key) || !movable.sign?.().standing) continue;
      stands.add(movable.key);
      let handle = this.standing.get(movable.key);
      if (!handle) this.standing.set(movable.key, (handle = this.addHandle()));
      this.dress(handle, movable, this.spot.copy(this.handleSpot(movable)), this.options.head(), false, false);
    }
    for (const [key, handle] of this.standing) {
      if (stands.has(key)) continue;
      handle.removeFromParent();
      this.standing.delete(key);
    }
  }

  private addHandle(): THREE.Group {
    const handle = this.makeHandle();
    this.group.add(handle);
    return handle;
  }

  /** Puts a gizmo over `movable`, at `spot`, as it is to look now. */
  private dress(handle: THREE.Group, movable: Movable, spot: THREE.Vector3, from: THREE.Vector3, lit: boolean, held: boolean): void {
    const size = this.size(spot, from);
    const sign = movable.sign?.();
    handle.visible = true;
    handle.position.copy(spot);
    // A sign has no second material to light up, so it grows a little.
    handle.scale.setScalar(sign && lit ? size * 1.2 : size);
    handle.rotation.y = sign || held ? 0 : this.nowMs / 700;
    const material = lit ? this.lit : this.idle;
    const [knob, ring] = handle.children as [THREE.Mesh, THREE.Mesh];
    knob.material = ring.material = material;
    knob.visible = !sign;
    ring.position.y = sign ? -SIGN_RING_M : 0;
    this.wear(handle, sign);
    handle.children[2]?.lookAt(this.options.head());
  }

  private wear(handle: THREE.Group, sign: GizmoSign | undefined): void {
    const look = sign ? `${sign.glyph} ${sign.color}` : '';
    if ((handle.userData.look ?? '') === look) return;
    handle.userData.look = look;
    handle.children[2]?.removeFromParent();
    if (!sign) return;
    let tag = this.signs.get(look);
    if (!tag) {
      tag = new Tag({ size: SIGN_M, px: 128, face: 'disc', layer: LAYERS.arrange, through: true });
      tag.show({ glyph: sign.glyph, color: sign.color });
      this.signs.set(look, tag);
    }
    handle.add(tag.mesh.clone());
  }

  private draw(source: Source, p: Pointer, hold: Hold | undefined): void {
    const shown = hold?.movable ?? p.shown;
    if (!shown) {
      if (p.handle) p.handle.visible = false;
      if (p.words) p.words.group.visible = false;
      return;
    }
    p.handle ??= this.addHandle();
    const spot = this.spot.copy(this.handleSpot(shown));
    const size = this.size(spot, p.origin);
    this.dress(p.handle, shown, spot, p.origin, hold !== undefined || p.onHandle, hold !== undefined);
    if (hold && !shown.sign) p.handle.rotation.y = hold.yaw;

    const say = !hold && p.onHandle && this.menu?.of.key !== shown.key;
    if (say && !p.words) p.words = this.makeWords();
    if (!p.words) return;
    p.words.group.visible = say;
    if (!say) return;
    const far = Math.max(0.8, spot.distanceTo(this.options.head()) / WORDS_AT_M);
    // Above the ring, whatever size either is.
    p.words.group.position.copy(spot).y += 0.05 * size + WORDS_LETTER_M * 1.6 * far;
    p.words.group.scale.setScalar(far);
    p.words.tag.face(this.options.head());
    const by = source === 'flat' ? 'mouse' : p.bare ? 'hand' : 'controller';
    p.words.tag.show({ text: shown.fixed ? FIXED_WORDS[by] : GIZMO_WORDS[by] });
  }

  private makeHandle(): THREE.Group {
    const handle = new THREE.Group();
    const ring = new THREE.Mesh(this.ring, this.idle);
    ring.rotation.x = Math.PI / 2;
    handle.add(new THREE.Mesh(this.knob, this.idle), ring);
    for (const part of handle.children) part.renderOrder = LAYERS.arrange;
    return handle;
  }

  private makeWords(): { group: THREE.Group; tag: Tag } {
    const tag = new Tag({ size: WORDS_LETTER_M, face: 'pill', wrapEm: 40, layer: LAYERS.arrange, through: true });
    const group = new THREE.Group();
    group.add(tag.mesh);
    this.group.add(group);
    return { group, tag };
  }

  dispose(): void {
    this.closeMenu();
    this.options.dispose?.();
    this.group.removeFromParent();
    for (const source of SOURCES) this.pointers[source].words?.tag.dispose();
    for (const sign of this.signs.values()) sign.dispose();
    this.knob.dispose();
    this.ring.dispose();
    this.floorMark.geometry.dispose();
    this.idle.dispose();
    this.lit.dispose();
  }
}

/** Drawn over whatever is in front: a handle that cannot be seen cannot be taken. */
function handleMaterial(color: number): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ color, transparent: true, toneMapped: false });
  drawThrough(material);
  return material;
}
