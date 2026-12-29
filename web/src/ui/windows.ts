import * as THREE from 'three';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import { openSpot } from '../scene/openSpot.ts';
import { PanelStack } from '../scene/panelStack.ts';
import type { UiContent } from './elements.ts';
import type { Measure } from './text.ts';
import type { VideoOptions } from './videoPlayer.ts';
import { UiWindow, type Anchor } from './window.ts';

/** The windows open in the room, and where new ones go. To the scene they are one panel. */

export const MAX_WINDOWS = 8;
const DISTANCE_M = 1.15;
const BELOW_EYES_M = 0.1;
/** A tall window hangs no lower than this below the eyes, clear of what stands on the game table. */
const LOWEST_BELOW_EYES_M = 0.4;

export type Place = 'front' | 'left' | 'right';
/** Turns from straight ahead, positive to the player's right. */
const TURNS: Record<Place, number> = { front: 0, right: 0.66, left: -0.66 };
/** Where windows with no wish of their own open, in the order they come: off the middle, where the screen is. */
const FREE = [0.66, -0.66, 1.32, -1.32, 0, 1.98, -1.98, 2.64];

export interface ShowOptions {
  /** Where the player's head is and where it looks, in the frame of the windows' parent. */
  head: THREE.Vector3;
  forward: THREE.Vector3;
  place?: Place;
  /** Stands above a thing and goes with it. */
  anchor?: Anchor;
  /** The player closed it. */
  onClose?: () => void;
}

interface Open {
  window: UiWindow;
  turn: number | null;
  onClose: (() => void) | undefined;
}

export class UiWindows implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly open = new Map<string, Open>();
  private readonly stack = new PanelStack(() => [...this.open.values()].map((o) => o.window));
  private readonly head = new THREE.Vector3();
  private readonly tmp = new THREE.Vector3();

  constructor(
    private readonly measure?: Measure,
    private readonly videos?: VideoOptions,
  ) {
    this.group.name = 'ui-windows';
  }

  has(id: string): boolean {
    return this.open.has(id);
  }

  /** Every window, for showing those its player shares to the friend (share.ts). */
  *elements(): Iterable<UiWindow> {
    for (const { window } of this.open.values()) yield window;
  }

  list(): Array<{ id: string; title: string }> {
    return [...this.open].map(([id, o]) => ({ id, title: o.window.title }));
  }

  /**
   * Opens a window, or gives the one with this id new content: that one stays where it is unless
   * a place or a thing is named. Returns false when there are as many as there can be.
   */
  show(id: string, content: UiContent, options: ShowOptions): boolean {
    let entry = this.open.get(id);
    const fresh = !entry;
    if (!entry) {
      if (this.open.size >= MAX_WINDOWS) return false;
      const window = new UiWindow({
        onClose: () => this.close(id, true),
        ...(this.measure ? { measure: this.measure } : {}),
        ...(this.videos ? { videos: this.videos } : {}),
      });
      entry = { window, turn: null, onClose: options.onClose };
      this.open.set(id, entry);
      this.group.add(window.group);
    }
    if (options.onClose) entry.onClose = options.onClose;
    entry.window.setContent(content);
    this.head.copy(options.head);
    if (options.anchor) {
      entry.turn = null;
      entry.window.follow(options.anchor, options.head);
    } else if (fresh || options.place) {
      const taken = new Set([...this.open.values()].filter((o) => o !== entry).map((o) => o.turn));
      entry.turn = options.place ? TURNS[options.place] : (FREE.find((t) => !taken.has(t)) ?? 0);
      this.place(entry.window, entry.turn, options.head, options.forward);
    }
    entry.window.update(options.head);
    return true;
  }

  private place(window: UiWindow, turn: number, head: THREE.Vector3, forward: THREE.Vector3): void {
    const flat = Math.hypot(forward.x, forward.z);
    const x = flat > 1e-3 ? forward.x / flat : 0;
    const z = flat > 1e-3 ? forward.z / flat : -1;
    const floor = head.y - LOWEST_BELOW_EYES_M;
    const y = Math.max(head.y - BELOW_EYES_M, floor + window.heightM / 2);
    const spot = openSpot(window.group, { head, forward, turn, distance: DISTANCE_M, y, width: window.widthM, height: window.heightM });
    const cos = Math.cos(spot.turn);
    const sin = Math.sin(spot.turn);
    this.tmp.set(head.x + (x * cos - z * sin) * spot.distance, y, head.z + (x * sin + z * cos) * spot.distance);
    window.placeAt(this.tmp, head, floor);
  }

  close(id: string, byPlayer = false): boolean {
    const entry = this.open.get(id);
    if (!entry) return false;
    this.stack.release();
    this.stack.clearAim();
    this.open.delete(id);
    entry.window.dispose();
    if (byPlayer) entry.onClose?.();
    return true;
  }

  /** Once a frame. */
  update(head: THREE.Vector3): void {
    this.head.copy(head);
    for (const { window } of this.open.values()) window.update(head);
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding = false): number | null {
    return this.stack.intersect(origin, direction, holding);
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    return this.stack.aim(origin, direction);
  }

  clearAim(): void {
    this.stack.clearAim();
  }

  press(): boolean {
    return this.stack.press();
  }

  release(): void {
    this.stack.release();
  }

  scroll(dy: number): void {
    this.stack.scroll(dy);
  }

  dispose(): void {
    for (const id of [...this.open.keys()]) this.close(id);
    this.group.removeFromParent();
  }
}
