/**
 * The gizmo: the one handle of everything a player can move (ui/movable.ts). Point at a thing and a knob in
 * a ring appears above it; point at that and it says what can be done. Held with the trigger (a pinch, the
 * mouse) the thing follows the ray, the stick forward and back bringing it nearer or further and sideways
 * turning it; a thing that faces its player keeps doing that. The grip (a short pinch, a right click) opens
 * the thing's menu (ui/optionsMenu.ts): who sees it, and what else it can be told. What both players see by
 * nature is remembered in the `PlacementBook` and told to the other; nothing else is.
 */
import * as THREE from 'three';
import type { PlacementItem, Vec3Tuple } from '../protocol/packets.ts';
import type { SceneGizmos, ScreenButton } from '../scene/lobbyScene.ts';
import { LAYERS } from '../ui/layers.ts';
import type { Movable } from '../ui/movable.ts';
import { OptionsMenu } from '../ui/optionsMenu.ts';
import { Tag } from '../ui/tag.ts';
import type { Measure } from '../ui/text.ts';
import type { PlacementBook } from './placements.ts';

type Source = Parameters<SceneGizmos['aim']>[0];
type Hand = Exclude<Source, 'flat'>;
const SOURCES: readonly Source[] = ['left', 'right', 'flat'];
const UP = new THREE.Vector3(0, 1, 0);

/** A thing this far along the ray, at most, shows its gizmo; a flat thing that faces its player, further. */
const NEAR_M = 3.5;
const FACING_NEAR_M = 12;
/** A gizmo stays this long after the ray has left the thing, for the ray to get to it. */
const LINGER_MS = 1500;
const HANDLE_LIFT_M = 0.14;
const HANDLE_AIM_M = 0.08;
const HANDLE_REACH_M = 0.12;
/** Seen from further than this, a gizmo and its words grow, so that they can still be read and hit. */
const FULL_SIZE_M = 2.5;
/** The words' letters are this tall to the eye from `WORDS_AT_M`, and as large to it from nearer or further: over 1°. */
const WORDS_LETTER_M = 0.024;
const WORDS_AT_M = 1.15;
/** Lower than this it stands on the floor. */
export const FLOOR_SNAP_M = 0.25;
const TURN_RAD_PER_SEC = 1.8;
const PUSH_M_PER_SEC = 2;
/** A notch of the mouse wheel. */
const WHEEL_TURN_RAD = Math.PI / 12;
const WHEEL_PUSH_M = 0.2;
const MIN_DIST_M = 0.3;
const MAX_DIST_M = 12;
/** How often the other side hears where a thing being carried is. */
const SEND_MS = 66;
/** A pinch this short, of a hand that hardly moved, opens the menu in place of moving the thing. */
const TAP_MS = 600;
const TAP_TURN_RAD = 0.05;
const TAP_MOVE_M = 0.06;

/** What the gizmo says, by what points at it. */
export const GIZMO_WORDS = {
  controller: 'Trigger: move · Grip: options',
  hand: 'Pinch and drag: move · Pinch: options',
  mouse: 'Drag: move · Right click: options',
} as const;

interface Hold {
  movable: Movable;
  /** Of the gizmo, along the ray. */
  dist: number;
  /** From where the ray held it to the point that is moved; for a facing thing, as turned by no yaw. */
  offset: THREE.Vector3;
  yaw: number;
  from: Vec3Tuple;
  sentMs: number;
  /** A bare hand that has not yet moved: let go now, it was a tap. */
  tap: { atMs: number; origin: THREE.Vector3; direction: THREE.Vector3 } | null;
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
  /** The open menu, and whose it is. */
  private menu: { of: Movable; view: OptionsMenu } | null = null;
  private menuAim: Source | null = null;
  private menuHeld: Source | null = null;
  /** The buttons that are down and were taken here, as `source:button`. */
  private readonly used = new Set<string>();
  private pulled: string | null = null;
  private nowMs = 0;
  private readonly tmp = new THREE.Vector3();

  constructor(private readonly options: ArrangerOptions) {
    this.group.name = 'arranger';
    // The menu and the words are not in the way of a panel that opens (openSpot.ts).
    this.group.userData.passing = true;
    const pointer = (): Pointer => ({ origin: new THREE.Vector3(), direction: new THREE.Vector3(0, 0, -1), shown: null, untilMs: 0, onHandle: false, onMenu: false, bare: false, handle: null, words: null });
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

  private find(key: string): Movable | undefined {
    return this.options.movables().find((m) => m.key === key);
  }

  private handleSpot(movable: Movable): THREE.Vector3 {
    const at = movable.top(this.tmp);
    at.y += HANDLE_LIFT_M;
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
  private inReach(source: Source): Movable | null {
    const hand = source === 'flat' ? null : this.hands[source];
    if (!hand) return null;
    for (const movable of this.options.movables()) {
      if (this.handleSpot(movable).distanceTo(hand) <= HANDLE_REACH_M) return movable;
    }
    return null;
  }

  /** Decides whose gizmo shows for a pointer, and whether it is on one. */
  private look(p: Pointer): void {
    p.onHandle = false;
    // A gizmo that shows, whichever pointer called it up, is taken by any.
    let best: Movable | null = null;
    let bestDist = Infinity;
    for (const source of SOURCES) {
      const shown = this.pointers[source].shown;
      const dist = shown ? this.handleDistance(shown, p) : null;
      if (dist === null || dist >= bestDist) continue;
      best = shown;
      bestDist = dist;
    }
    if (best) p.onHandle = true;
    else {
      for (const movable of this.options.movables()) {
        const dist = movable.intersect(p.origin, p.direction);
        if (dist === null || dist >= bestDist || dist > (movable.faces ? FACING_NEAR_M : NEAR_M)) continue;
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

  aim(source: Source, origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    const p = this.pointers[source];
    p.origin.copy(origin);
    p.direction.copy(direction);
    p.onHandle = p.onMenu = false;
    const hold = this.holds.get(source);
    if (hold) return hold.dist;
    const menu = this.aimMenu(source, p);
    if (menu !== null) {
      p.onMenu = true;
      return menu;
    }
    this.look(p);
    if (this.inReach(source)) return 0;
    return p.onHandle && p.shown ? this.handleDistance(p.shown, p) : null;
  }

  clearAim(source: Source): void {
    const p = this.pointers[source];
    p.onHandle = p.onMenu = false;
    if (this.menuAim === source && this.menuHeld !== source) {
      this.menuAim = null;
      this.menu?.view.clearAim();
    }
  }

  setLocalHand(hand: Hand, position: THREE.Vector3 | null, bare: boolean): void {
    if (!position) this.hands[hand] = null;
    else {
      (this.hands[hand] ??= new THREE.Vector3()).copy(position);
      this.pointers[hand].bare = bare;
    }
  }

  private openMenu(movable: Movable): void {
    this.closeMenu();
    const view = new OptionsMenu(movable, this.handleSpot(movable).clone(), this.options.head().clone(), () => this.closeMenu(), this.options.measure);
    this.menu = { of: movable, view };
    this.group.add(view.group);
  }

  private closeMenu(): void {
    this.menu?.view.dispose();
    this.menu = null;
    this.menuAim = this.menuHeld = null;
    for (const source of SOURCES) this.pointers[source].onMenu = false;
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
    const near = this.inReach(source);
    const movable = near ?? (p.onHandle ? p.shown : null);
    // The list is made anew as things come and go.
    const current = movable && this.find(movable.key);
    if (!current) {
      // Pressed elsewhere: the menu goes, and the press does what it does there.
      this.closeMenu();
      return false;
    }
    if (button === 'right') {
      this.used.add(id);
      const again = this.menu?.of.key === current.key;
      this.closeMenu();
      if (!again) this.openMenu(current);
      return true;
    }
    this.closeMenu();
    const spot = this.handleSpot(current).clone();
    // The point of the ray that has it, so that nothing jumps as it is taken.
    const along = THREE.MathUtils.clamp(spot.clone().sub(p.origin).dot(p.direction), MIN_DIST_M, MAX_DIST_M);
    const dist = near ? Math.max(MIN_DIST_M, spot.distanceTo(p.origin)) : along;
    const at = near ? spot : p.origin.clone().addScaledVector(p.direction, dist);
    if (!this.take(source, current, dist, at)) return false;
    this.used.add(id);
    if (p.bare && source !== 'flat') this.holds.get(source)!.tap = { atMs: this.nowMs, origin: p.origin.clone(), direction: p.direction.clone() };
    return true;
  }

  /** `source` takes `movable`, which its ray has at `at`, `dist` along it. */
  private take(source: Source, movable: Movable, dist: number, at: THREE.Vector3): boolean {
    if (this.holdsKey(movable.key) || (movable.grab && !movable.grab())) return false;
    const base = movable.base(new THREE.Vector3());
    const yaw = movable.yaw();
    const offset = base.clone().sub(at);
    if (movable.faces) offset.applyAxisAngle(UP, -yaw);
    const recorded = movable.sharing === 'both' ? this.options.book.get(movable.key)?.from : undefined;
    this.holds.set(source, { movable, dist, offset, yaw, from: (recorded ?? base.toArray()) as Vec3Tuple, sentMs: -Infinity, tap: null });
    this.pointers[source].shown = movable;
    return true;
  }

  /** The press being handled pulled this thing into the room (null: forget any before it). */
  pull(key: string | null): void {
    this.pulled = key;
  }

  /** The press of `source`'s trigger carries what was pulled, by its gizmo at `point`; false when nothing was. */
  carry(source: Source, origin: THREE.Vector3, point: THREE.Vector3): boolean {
    const movable = this.pulled === null ? undefined : this.find(this.pulled);
    this.pulled = null;
    if (!movable) return false;
    const p = this.pointers[source];
    p.origin.copy(origin);
    p.direction.copy(point).sub(origin).normalize();
    if (!this.take(source, movable, THREE.MathUtils.clamp(origin.distanceTo(point), MIN_DIST_M, MAX_DIST_M), this.handleSpot(movable).clone())) return false;
    this.used.add(`${source}:left`);
    return true;
  }

  /** The stick of a hand that carries something (or the mouse wheel); false when it carries nothing. */
  stick(source: Source, x: number, y: number, dtSec: number): boolean {
    const hold = this.holds.get(source);
    if (!hold) return false;
    const faces = hold.movable.faces === true;
    if (x !== 0 || y !== 0) this.moveOff(source, hold);
    const push = (by: number): void => void (hold.dist = THREE.MathUtils.clamp(hold.dist + by, MIN_DIST_M, MAX_DIST_M));
    if (source === 'flat') {
      if (faces) push(-y * WHEEL_PUSH_M);
      else hold.yaw += y * WHEEL_TURN_RAD;
    }
    // One thing at a time, by which way it is pushed more.
    else if (Math.abs(x) <= Math.abs(y)) push(-y * PUSH_M_PER_SEC * dtSec);
    else if (!faces) hold.yaw -= x * TURN_RAD_PER_SEC * dtSec;
    return true;
  }

  release(source: Source, button: ScreenButton): boolean {
    if (!this.used.delete(`${source}:${button}`)) return false;
    if (button !== 'left') return true;
    if (this.menuHeld === source) {
      this.menuHeld = null;
      this.menu?.view.release();
    } else this.letGo(source);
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
    if (tapped) this.openMenu(hold.movable);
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

  /** A bare hand meant to move it after all; it goes on from where the thing is. */
  private moveOff(source: Source, hold: Hold): void {
    if (!hold.tap) return;
    hold.tap = null;
    const { origin, direction } = this.pointers[source];
    hold.movable.base(hold.offset).sub(this.tmp.copy(origin).addScaledVector(direction, hold.dist));
    if (hold.movable.faces) hold.offset.applyAxisAngle(UP, -hold.yaw);
  }

  /** Moves what is held to where the ray has it, and records it. */
  private put(source: Source, hold: Hold, done: boolean): void {
    const { origin, direction } = this.pointers[source];
    if (hold.tap) {
      if (direction.angleTo(hold.tap.direction) < TAP_TURN_RAD && origin.distanceTo(hold.tap.origin) < TAP_MOVE_M && this.nowMs - hold.tap.atMs <= TAP_MS) return;
      this.moveOff(source, hold);
    }
    const at = origin.clone().addScaledVector(direction, hold.dist);
    const base = at.clone();
    if (hold.movable.faces) {
      // It turns to its player, and what of it the ray holds stays under the ray.
      const head = this.options.head();
      base.add(this.tmp.copy(hold.offset).applyAxisAngle(UP, hold.yaw));
      hold.yaw = Math.atan2(head.x - base.x, head.z - base.z);
      base.copy(at).add(this.tmp.copy(hold.offset).applyAxisAngle(UP, hold.yaw));
    } else {
      base.add(hold.offset);
      if (base.y < FLOOR_SNAP_M) base.y = 0;
    }
    hold.movable.moveTo(base.clone(), hold.yaw);
    this.floorMark.position.set(base.x, 0.005, base.z);
    this.floorMark.visible = !done && !hold.movable.faces && base.y === 0;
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
    const live = new Set(this.options.movables().map((m) => m.key));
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
  }

  private draw(source: Source, p: Pointer, hold: Hold | undefined): void {
    const shown = hold?.movable ?? p.shown;
    if (!shown) {
      if (p.handle) p.handle.visible = false;
      if (p.words) p.words.group.visible = false;
      return;
    }
    if (!p.handle) this.group.add((p.handle = this.makeHandle()));
    const spot = this.handleSpot(shown);
    const size = this.size(spot, p.origin);
    p.handle.visible = true;
    p.handle.position.copy(spot);
    p.handle.scale.setScalar(size);
    p.handle.rotation.y = hold ? hold.yaw : this.nowMs / 700;
    const material = hold || p.onHandle ? this.lit : this.idle;
    for (const part of p.handle.children) (part as THREE.Mesh).material = material;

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
    p.words.tag.show({ text: GIZMO_WORDS[source === 'flat' ? 'mouse' : p.bare ? 'hand' : 'controller'] });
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
    const tag = new Tag({ size: WORDS_LETTER_M, face: 'pill', wrapEm: 40, layer: LAYERS.arrange });
    // Like the knob, over whatever is in front.
    tag.mesh.material.depthTest = false;
    const group = new THREE.Group();
    group.add(tag.mesh);
    this.group.add(group);
    return { group, tag };
  }

  dispose(): void {
    this.closeMenu();
    this.group.removeFromParent();
    for (const source of SOURCES) this.pointers[source].words?.tag.dispose();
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
