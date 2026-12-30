import type { RigPose } from '../avatar/spatialTemplate.ts';
import type { Placement } from '../screen/layout.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { Handedness } from '../xr/hands.ts';
import type { MenuTarget } from '../xr/wristMenu.ts';
import type * as THREE from 'three';

export type ScreenId = 'local' | 'remote';

export interface ScreenHit {
  /** Whose screen. */
  screen: ScreenId;
  /** Which of theirs. */
  id: string;
  /** 0..1 from the screen's left edge. */
  u: number;
  /** 0..1 from the screen's top edge. */
  v: number;
}

export type ScreenButton = 'left' | 'right';

/** View state carried across a live code update so the player does not jump. */
export interface SceneViewState {
  rigPose: RigPose;
  previewPitch: number;
  previewHeight: number;
}

export interface SceneHandoff {
  xrSession: XRSession | null;
  view: SceneViewState;
}

export interface LobbySceneCallbacks {
  onFrame: (dtSec: number, nowMs: number, xrFrame: XRFrame | null, binding: XRWebGLBinding | null) => void;
  /** After the frame is drawn, with the time the page spent on it and the headset's refresh rate if it says. */
  onFrameDone?: (timeMs: number, cpuMs: number, refreshHz: number | null) => void;
  onXRVisibilityChange?: (state: XRVisibilityState) => void;
  onXRSessionChange?: (active: boolean) => void;
  onXRStatus?: (message: string, level: 'info' | 'warn' | 'error') => void;
  onXRReset?: () => void;
  /** The local laser / mouse pointer moved onto, across, or off (null) a virtual screen. */
  onScreenPointer?: (hit: ScreenHit | null) => void;
  onScreenButton?: (hit: ScreenHit, button: ScreenButton, down: boolean) => void;
  /** `dy` is in wheel notches; positive scrolls the content up. */
  onScreenScroll?: (hit: ScreenHit, dy: number) => void;
  /** The player resized one of their screens. */
  onScreenPlaced?: (id: string, placement: Placement, done: boolean) => void;
  /** The player pressed something on their wrist menu. */
  onWristMenu?: (target: MenuTarget) => void;
  /** The face button that is held to talk to the player's agent (see xr/talkButton.ts). */
  onTalkButton?: (side: Handedness, down: boolean, aimed: ScreenHit | null) => void;
}

/**
 * Things in the room other than the screens that can be pointed at and grabbed (the game
 * cartridges). The scene feeds it rays, hand poses and button presses; it takes priority over
 * a screen when it is nearer along the ray.
 */
export interface SceneInteractable {
  /** Distance along the ray to what `source` is now pointing at, or null. */
  aim(source: Handedness | 'flat', origin: THREE.Vector3, direction: THREE.Vector3): number | null;
  clearAim(source: Handedness | 'flat'): void;
  /** World pose of a tracked hand / controller grip, or nulls when it is not tracked. */
  setLocalHand(hand: Handedness, position: THREE.Vector3 | null, quaternion: THREE.Quaternion | null): void;
  /** A button went down; true when the interactable used it. */
  press(source: Handedness | 'flat'): boolean;
  release(source: Handedness | 'flat'): void;
  releaseAll(): void;
  isHolding?(source: Handedness | 'flat'): boolean;
}

/**
 * The handles of what a player can move, and their menus (place/arranger.ts). They are drawn over what is
 * behind them, so they also go before the panels, the screens and what can be grabbed; only the wrist
 * menu goes before them.
 */
export interface SceneGizmos {
  /** Each frame, for each pointer: how far along its ray a gizmo or its menu takes it, or null. */
  aim(source: Handedness | 'flat', origin: THREE.Vector3, direction: THREE.Vector3, orientation?: THREE.Quaternion, rigYaw?: number): number | null;
  /** The pointer is on something else, or gone. */
  clearAim(source: Handedness | 'flat'): void;
  /** `bare`: a hand with no controller in it. */
  setLocalHand(hand: Handedness, position: THREE.Vector3 | null, bare: boolean, quaternion?: THREE.Quaternion | null): void;
  /** A button went down; true when it was used. One pressed elsewhere puts an open menu away. */
  press(source: Handedness | 'flat', button: ScreenButton): boolean;
  /** True when its press had been used. */
  release(source: Handedness | 'flat', button: ScreenButton): boolean;
  releaseAll(): void;
  /** The grip with the laser on a panel, `dist` along the ray: true when that took the panel. */
  grip(source: Handedness, origin: THREE.Vector3, direction: THREE.Vector3, dist: number): boolean;
  /** `source` carries something, or holds something on a menu. */
  isHolding(source: Handedness | 'flat'): boolean;
  readonly busy: boolean;
  /**
   * The stick of a hand that carries something: in VR, only forward/back pushes are consumed to bring it
   * nearer or further (sideways returns false so the turning stick still turns the player). On `'flat'`,
   * mouse wheel notches in `y` rotate it.
   */
  stick(source: Handedness | 'flat', x: number, y: number, dtSec: number): boolean;
  /** The press being handled pulled the thing `key` into the room (null: forget any before it). */
  pull(key: string | null): void;
  /** `source` carries what was pulled, by its gizmo at `point`; false when nothing was. */
  carry(source: Handedness | 'flat', origin: THREE.Vector3, point: THREE.Vector3, orientation?: THREE.Quaternion, rigYaw?: number): boolean;
}

export type { ScenePanel };
