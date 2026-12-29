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
  private held: { part: Part; grip: Grip<Part> | null; dropped: boolean } | null = null;
  protected lastDist = 1;
  /** Where the pointer was last seen on the canvas. */
  private aimed: Aim | null = null;
  private readonly tmp = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();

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
    if (holding && this.held?.grip) return this.lastDist;
    return this.within(origin, direction)?.dist ?? null;
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    const grip = this.held?.grip;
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
    const grip = this.held?.grip;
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
    if (this.aimed && !this.held?.grip) this.setOver(this.partAt(this.aimed.x, this.aimed.y));
  }

  /** Something is held that follows the pointer, also beyond the edges. */
  get gripped(): boolean {
    return !!this.held?.grip;
  }

  press(): boolean {
    const part = this.over;
    if (part === null || !this.aimed) return false;
    this.held = { part, grip: null, dropped: false };
    this.held.grip = this.grab(part, this.aimed);
    this.dirty = true;
    return true;
  }

  release(): void {
    const was = this.held;
    this.held = null;
    if (!was) return;
    this.dirty = true;
    if (was.grip) was.grip.release?.(this.over);
    // A button does what it says when the trigger is let go over it, and only as long as it is still that button.
    else if (!was.dropped && was.part === this.over) this.activate(was.part);
  }

  scroll(_dy: number): void {}

  /**
   * Takes the panel by the place `at`: it is carried at the distance it was taken at, upright, and turned
   * to whoever carries it. The group's middle has to be the middle of the panel.
   */
  protected carry(at: Aim): Grip<Part> {
    const { w, h } = this.canvasSize();
    const size = this.surface.size;
    const x = (at.x / w - 0.5) * size.w;
    const y = (0.5 - at.y / h) * size.h;
    return {
      move: (_at, ray) => {
        if (!ray) return at.dist;
        const grab = this.tmp.copy(ray.origin).addScaledVector(ray.direction, at.dist);
        this.group.position.copy(grab);
        this.group.lookAt(ray.origin.x, grab.y, ray.origin.z);
        this.group.updateMatrixWorld(true);
        const right = this.tmpRight.setFromMatrixColumn(this.group.matrixWorld, 0).normalize();
        this.group.position.addScaledVector(right, -x);
        this.group.position.y -= y;
        return at.dist;
      },
    };
  }

  dispose(): void {
    this.surface.dispose();
    this.group.removeFromParent();
  }
}
