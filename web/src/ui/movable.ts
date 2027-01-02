/**
 * What a player can move, and what the menu of its gizmo offers. This is the one interface for all of it:
 * furniture, the agent world's scenery, windows, screens. The gizmo (place/arranger.ts) and its menu
 * (optionsMenu.ts) are the only handle and the only place for such settings; a thing that can be moved
 * implements this, and draws no handle or bar of its own.
 */
import * as THREE from 'three';
import { soundOptions } from './soundOptions.ts';
import type { TagGlyph } from './tag.ts';
import type { ThingOption } from './thingOption.ts';
import type { UiWindow } from './window.ts';

export type { ThingOption };

/**
 * Who sees a thing. `both`: the two players see it by nature, and where it stands is recorded and told to
 * the other (place/placements.ts). `seen`: both see it too, but its place is told and kept by whatever it is
 * (a puppet). Otherwise it is one player's, who shows it or not: nothing but their gizmo's menu calls `set`,
 * never an agent or a program.
 */
export type Sharing = 'both' | 'seen' | { shared(): boolean; set(on: boolean): void };

/** What a gizmo wears where a thing has something to say for itself, such as an agent to talk to. */
export interface GizmoSign {
  glyph: TagGlyph;
  color: string;
  /** The gizmo shows now although nothing points at the thing. */
  standing: boolean;
}

export interface Movable {
  /** Unlike that of all else there is; for a thing of `both` also its name in the record of placements. */
  readonly key: string;
  /** Said at the top of its menu. */
  readonly title: string;
  readonly sharing: Sharing;
  /** The player's alone, and stays so: its menu has no switch for sharing. */
  readonly private?: boolean;
  /** Cannot be moved, such as a friend's screen: any press on its gizmo opens its menu. */
  readonly fixed?: boolean;
  /**
   * Floor-standing things whose `base()` sits on `y = 0`: dragged below `FLOOR_SNAP_M`, they snap to `y = 0`
   * and show the floor ring.
   */
  readonly floor?: boolean;
  /** How far along the ray it is, or null. */
  intersect(origin: THREE.Vector3, direction: THREE.Vector3): number | null;
  /**
   * A panel: how far along the ray its face is, where the grip anywhere on it moves it as on its gizmo. Null
   * off the face, and where the grip does something there itself (a screen whose mouse it clicks). Not given
   * by what is moved by its gizmo only.
   */
  face?(origin: THREE.Vector3, direction: THREE.Vector3): number | null;
  /** The middle of its top, above which its gizmo stands. */
  top(out: THREE.Vector3): THREE.Vector3;
  /** How far above `top` the gizmo stands; a little where this is not given. */
  readonly lift?: number;
  sign?(): GizmoSign;
  /** Its menu has just been opened. */
  opened?(): void;
  /** The point `moveTo` moves: what it stands on, or the middle of a flat thing. */
  base(out: THREE.Vector3): THREE.Vector3;
  /** Its turn about the vertical. */
  yaw(): number;
  /** Taken into a hand; false when it cannot be now. A thing with this keeps its own place (the world's entities). */
  grab?(): boolean;
  moveTo(base: THREE.Vector3, yaw: number): void;
  /** Let go. */
  drop?(): void;
  options?(): readonly ThingOption[];
}

export interface WindowMovable {
  key: string;
  title: () => string;
  sharing: Sharing;
  private?: boolean;
  options: () => readonly ThingOption[];
  /** The player moved it. */
  moved?: () => void;
}

/** A window of the player's in the room (window.ts), moved by its gizmo. */
export function windowMovable(window: UiWindow, of: WindowMovable): Movable {
  let moved = false;
  return {
    key: of.key,
    get title() {
      return of.title();
    },
    sharing: of.sharing,
    ...(of.private ? { private: true } : {}),
    intersect: (origin, direction) => window.intersect(origin, direction),
    face: (origin, direction) => window.intersect(origin, direction),
    top: (out) => out.set(0, window.heightM / 2, 0).applyQuaternion(window.group.quaternion).add(window.group.position),
    base: (out) => out.copy(window.group.position),
    yaw: () => new THREE.Euler().setFromQuaternion(window.group.quaternion, 'YXZ').y,
    grab() {
      moved = false;
      window.take();
      return true;
    },
    moveTo(to, yaw) {
      moved = true;
      // Its lower edge stays above the floor.
      window.group.position.set(to.x, Math.max(to.y, window.heightM / 2), to.z);
      window.group.rotation.set(0, yaw, 0);
    },
    drop() {
      window.putDown(moved);
      if (moved) of.moved?.();
    },
    options() {
      const isShared = !of.private && (of.sharing === 'both' || of.sharing === 'seen' || of.sharing.shared());
      const scrollOption: readonly ThingOption[] = isShared
        ? [{ kind: 'toggle', id: 'shared-scroll', label: 'Shared scroll', value: window.sharedScroll, set: (on) => window.setSharedScroll(on) }]
        : [];
      // A video from an address brings its own sound; every window that shows one has its mute and volume here.
      const video = window.videoSound;
      return [...scrollOption, ...(video ? soundOptions(video, (patch) => window.setVideoSound(patch), 1) : []), ...of.options()];
    },
  };
}
