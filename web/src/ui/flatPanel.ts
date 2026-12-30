import * as THREE from 'three';
import type { ScenePanel } from './scenePanel.ts';
import { Surface, type SurfaceOptions } from './surface.ts';

/**
 * How a flat panel in the room answers to a pointer, the same for all of them: the ray becomes a place
 * in canvas pixels; what is there is lit; a press is held on it and does what it says when it is let go
 * over the same thing; what is held (a slider, the bar, a grip) follows the pointer, also beyond the edges.
 *
 * A panel says what its canvas is, what is where on it and what pressing does. `Part` names a thing on
 * it, the same from one painting to the next.
 */

/** A place on the canvas, and how far along the ray it is. */
export interface Aim {
  x: number;
  y: number;
  dist: number;
}

export interface Ray {
  origin: THREE.Vector3;
  direction: THREE.Vector3;
}

/** What holds the pointer from a press until it is let go, in place of the panel's `activate`. */
export interface Grip<Part> {
  /** The pointer moved; `at` may be beyond the edges. Returns how far along the ray it is held. */
  move(at: Aim | null, ray: Ray | null): number;
  /** Let go; `over`: what the pointer is on now. */
  release?(over: Part | null): void;
}

export abstract class FlatPanel<Part extends string | number> implements ScenePanel {
  readonly group = new THREE.Group();
  protected readonly surface: Surface;
  /** Paint again: something of the picture changed. */
  protected dirty = true;
  protected over: Part | null = null;
  private held: { part: Part; grip: Grip<Part> | null; dropped: boolean; guest?: true } | null = null;
  protected lastDist = 1;
  /** Where the pointer was last seen on the canvas. */
  private aimed: Aim | null = null;

  constructor(options: SurfaceOptions = {}) {
    this.surface = new Surface(options);
    this.group.add(this.surface.mesh);
  }

  /** The canvas's size in pixels now; the panel shows it whole. */
  protected abstract canvasSize(): { w: number; h: number };
  /** What is at `x`,`y`; null where a press does nothing and is not taken. */
  protected abstract partAt(x: number, y: number): Part | null;
  /** It was pressed and let go on `part`. */
  protected abstract activate(part: Part): void;

  /** What follows the owner's own pointer; the friend's grip does not. */
  private get ownGrip(): Grip<Part> | null {
    return this.held?.guest ? null : (this.held?.grip ?? null);
  }

  /** `part` was pressed: what follows the pointer until it is let go, or null for something that just is pressed. */
  protected grab(_part: Part, _at: Aim): Grip<Part> | null {
    return null;
  }

  /** What is being pressed, unless it was dropped. */
  protected get pressed(): Part | null {
    return this.held && !this.held.dropped ? this.held.part : null;
  }

  /** Something else came under the press: letting go does nothing. What is held goes on. */
  protected dropPress(): void {
    if (this.held) this.held.dropped = true;
  }

  get widthM(): number {
    return this.surface.size.w;
  }

  get heightM(): number {
    return this.surface.size.h;
  }

  get paints(): number {
    return this.surface.paints;
  }

  /** Its canvas, for a page that shows it flat and passes its own pointer in through `pointAt`. */
  get canvas(): HTMLCanvasElement | null {
    return this.surface.element;
  }

  /** Where a ray meets the panel's plane, also beyond its edges. */
  private beyond(origin: THREE.Vector3, direction: THREE.Vector3): Aim | null {
    const hit = this.surface.hit(origin, direction);
    if (!hit) return null;
    const { w, h } = this.canvasSize();
    return { x: hit.u * w, y: hit.v * h, dist: hit.dist };
  }

  private within(origin: THREE.Vector3, direction: THREE.Vector3): Aim | null {
    const at = this.beyond(origin, direction);
    if (!at) return null;
    const { w, h } = this.canvasSize();
    return at.x >= 0 && at.x <= w && at.y >= 0 && at.y <= h ? at : null;
  }

  private setOver(part: Part | null): void {
    if (part === this.over) return;
    this.over = part;
    this.dirty = true;
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding = false): number | null {
    if (!this.group.visible) return null;
    if (holding && this.ownGrip) return this.lastDist;
    return this.within(origin, direction)?.dist ?? null;
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    const grip = this.ownGrip;
    if (grip) {
      this.lastDist = grip.move(this.beyond(origin, direction), { origin, direction });
      return this.lastDist;
    }
    const at = this.group.visible ? this.within(origin, direction) : null;
    if (at) this.lastDist = at.dist;
    this.aimed = at;
    this.setOver(at ? this.partAt(at.x, at.y) : null);
    return at?.dist ?? null;
  }

  /** The same as `aim`, for a pointer that is on the canvas itself, as a mouse on the page; null: off it. */
  pointAt(at: { x: number; y: number } | null): void {
    const aim = at && { ...at, dist: this.lastDist };
    const grip = this.ownGrip;
    if (grip) {
      grip.move(aim, null);
      return;
    }
    this.aimed = aim;
    this.setOver(aim ? this.partAt(aim.x, aim.y) : null);
  }

  clearAim(): void {
    this.aimed = null;
    this.setOver(null);
  }

  /** What is on the canvas changed: what lies under a pointer that did not move may be something else now. */
  protected repoint(): void {
    if (this.aimed && !this.ownGrip) this.setOver(this.partAt(this.aimed.x, this.aimed.y));
  }

  /** Something is held that follows the pointer, also beyond the edges. */
  get gripped(): boolean {
    return !!this.ownGrip;
  }

  press(): boolean {
    // The owner takes the panel back from the friend.
    if (this.held?.guest) this.guestCancel();
    const part = this.over;
    if (part === null || !this.aimed) return false;
    this.held = { part, grip: null, dropped: false };
    this.held.grip = this.grab(part, this.aimed);
    this.dirty = true;
    return true;
  }

  release(): void {
    const was = this.held;
    if (!was || was.guest) return;
    this.held = null;
    this.dirty = true;
    if (was.grip) was.grip.release?.(this.over);
    // A button does what it says when the trigger is let go over it, and only as long as it is still that button.
    else if (!was.dropped && was.part === this.over) this.activate(was.part);
  }

  scroll(_dy: number): void {}

  // --- The friend's pointer (guest.ts). It holds only while the owner holds nothing, and lights nothing.

  /** Their press at `x`,`y`; false when the owner holds something or nothing is there. */
  protected guestPress(x: number, y: number, allowed: (part: Part) => boolean): boolean {
    if (this.held) return false;
    const part = this.partAt(x, y);
    if (part === null || !allowed(part)) return false;
    this.held = { part, grip: null, dropped: false, guest: true };
    this.held.grip = this.grab(part, { x, y, dist: this.lastDist });
    this.dirty = true;
    return true;
  }

  protected guestMove(x: number, y: number): void {
    if (this.held?.guest) this.held.grip?.move({ x, y, dist: this.lastDist }, null);
  }

  protected guestRelease(x: number, y: number): void {
    const was = this.held;
    if (!was?.guest) return;
    this.held = null;
    this.dirty = true;
    const part = this.partAt(x, y);
    if (was.grip) was.grip.release?.(part);
    else if (!was.dropped && was.part === part) this.activate(was.part);
  }

  /** Their press ends and does nothing. */
  guestCancel(): void {
    if (!this.held?.guest) return;
    this.held.dropped = true;
    this.held = null;
    this.dirty = true;
  }

  dispose(): void {
    this.surface.dispose();
    this.group.removeFromParent();
  }
}
