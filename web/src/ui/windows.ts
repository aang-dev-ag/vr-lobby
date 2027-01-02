import * as THREE from 'three';
import type { ScenePanel } from './scenePanel.ts';
import { PanelStack } from '../scene/panelStack.ts';
import type { UiContent } from './elements.ts';
import { windowMovable, type Movable } from './movable.ts';
import type { Measure } from './text.ts';
import type { VideoOptions } from './videoPlayer.ts';
import { UiWindow, type Anchor, type UiWindowOptions } from './window.ts';

/** The windows open in the room, and where new ones go. To the scene they are one panel. */

export const MAX_WINDOWS = 8;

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
  /** Turn to face each viewer every frame. Default false: windows stay fixed (following an anchor's yaw when given). */
  billboard?: boolean;
  /** Whether the friend sees it while its player has said nothing about that; left out: as it was, at first not. */
  shared?: boolean;
  /** It shows something of this player's that it did not before: their press to share it no longer counts. */
  askAgain?: boolean;
  /** A player closed it. */
  onClose?: () => void;
  /** The player pressed the background or bar where there is no control. */
  onSelect?: () => void;
}

interface Open {
  window: UiWindow;
  movable: Movable;
  turn: number | null;
  onClose: (() => void) | undefined;
  onSelect: (() => void) | undefined;
}

export class UiWindows implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly open = new Map<string, Open>();
  private readonly stack = new PanelStack(() => [...this.open.values()].map((o) => o.window));
  private readonly head = new THREE.Vector3();

  constructor(
    private readonly measure?: Measure,
    private readonly videos?: VideoOptions,
    /**
     * For sets that stay with the player: their own questions, pickers and settings, with a size of their own
     * where one is given. `approval` for a question only they may answer. `forBoth`: they can be shared after all.
     */
    private readonly own?: { frame?: 'approval'; widthPx?: number; viewPx?: number; fixedHeight?: boolean; metresPerPx?: number; stickToEnd?: boolean; forBoth?: true; resizable?: 'scale' | 'reflow' | false; limits?: NonNullable<UiWindowOptions['limits']> },
    private readonly onLink?: (href: string, label: string) => void,
    private readonly guestWaits?: () => boolean,
    /** The player put the window of this id down elsewhere. */
    private readonly onMoved?: (id: string) => void,
    /** The player pulled the window of this id to another size, which also moves its middle. */
    private readonly onResized?: (id: string) => void,
  ) {
    this.group.name = 'ui-windows';
  }

  has(id: string): boolean {
    return this.open.has(id);
  }

  /** Every window, for showing the shared ones to the friend (share.ts). */
  *elements(): Iterable<UiWindow> {
    for (const { window } of this.open.values()) yield window;
  }

  /** What the player moves them by. */
  movables(): Movable[] {
    return [...this.open.values()].map((o) => o.movable);
  }

  private movableOf(id: string, window: UiWindow): Movable {
    return windowMovable(window, {
      key: `window:${id}`,
      title: () => window.title,
      sharing: { shared: () => window.shared, set: (on) => window.share(on) },
      private: this.own !== undefined && !this.own.forBoth,
      options: () => [{ kind: 'button', id: 'close', label: 'Close', style: 'danger', press: () => this.close(id, true) }],
      ...(this.onMoved ? { moved: () => this.onMoved?.(id) } : {}),
    });
  }

  /** Where a window stands: its middle and its turn about the vertical, in the frame of the windows' parent. */
  poseOf(id: string): { pos: [number, number, number]; yaw: number } | null {
    const group = this.open.get(id)?.window.group;
    if (!group) return null;
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(group.quaternion);
    return { pos: [group.position.x, group.position.y, group.position.z], yaw: Math.atan2(normal.x, normal.z) };
  }

  /** Stands a window where it stood before, as after a reload of the page: it follows nothing and dodges nothing. */
  place(id: string, pos: readonly [number, number, number], yaw: number, billboard = false): boolean {
    const entry = this.open.get(id);
    if (!entry) return false;
    entry.turn = null;
    entry.window.setPose(pos, yaw);
    if (billboard) entry.window.setBillboard(true, this.head);
    entry.window.update(this.head);
    return true;
  }

  /** The size the player gave a window with HTML in it, or null while it is as it opened. */
  sizeOf(id: string): { widthPx: number; viewPx: number } | null {
    return this.open.get(id)?.window.pulledSize ?? null;
  }

  /** Gives a window the size it had before, as after a reload of the page. Its middle stays. */
  resize(id: string, widthPx: number, viewPx: number): void {
    this.open.get(id)?.window.resize(widthPx, viewPx);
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
        onSelect: () => this.open.get(id)?.onSelect?.(),
        onResize: () => this.onResized?.(id),
        ...(this.measure ? { measure: this.measure } : {}),
        ...(this.videos ? { videos: this.videos } : {}),
        ...(this.onLink ? { onLink: this.onLink } : {}),
        ...(this.guestWaits ? { guestWaits: this.guestWaits } : {}),
        ...this.own,
      });
      entry = { window, movable: this.movableOf(id, window), turn: null, onClose: options.onClose, onSelect: options.onSelect };
      this.open.set(id, entry);
      this.group.add(window.group);
    }
    if (options.onClose) entry.onClose = options.onClose;
    if (options.onSelect) entry.onSelect = options.onSelect;
    if (options.askAgain) entry.window.askAgain();
    if (options.shared !== undefined) entry.window.shareByDefault(options.shared);
    entry.window.setContent(content);
    this.head.copy(options.head);
    if (options.anchor) {
      entry.turn = null;
      entry.window.follow(options.anchor, options.head, options.billboard === true);
    } else if (fresh || options.place) {
      const taken = new Set([...this.open.values()].filter((o) => o !== entry).map((o) => o.turn));
      entry.turn = options.place ? TURNS[options.place] : (FREE.find((t) => !taken.has(t)) ?? 0);
      // A tall window hangs no lower than clear of what stands on the game table.
      // An approval is drawn over everything, so it goes where it is asked for and dodges nothing.
      entry.window.openIn(options.head, options.forward, entry.turn, { dodge: this.own?.frame !== 'approval', billboard: options.billboard === true });
    } else if (options.billboard !== undefined) {
      entry.window.setBillboard(options.billboard, options.head);
    }
    entry.window.update(options.head);
    return true;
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
