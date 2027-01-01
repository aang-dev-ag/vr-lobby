/** What the scene asks of a flat panel in the room that is pressed with a ray. */
import type * as THREE from 'three';

/**
 * A panel in the room that is pressed with a ray (the one the player's agent wrote). The wrist menu goes
 * before it; it goes before everything that can be grabbed, and before the screens behind it (scene/panelStack.ts). It has one pointer, which the
 * scene gives to one hand, or the mouse, at a time.
 */
export interface ScenePanel {
  /** Distance along the ray to the panel, or null; changes nothing. `holding`: this ray's hand holds something on it. */
  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding?: boolean): number | null;
  /** The same, and moves its pointer there, or off it. */
  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null;
  clearAim(): void;
  press(): boolean;
  release(): void;
  /** In the panel's own pixels, positive towards its end. */
  scroll(dy: number): void;
  /** Whether it is drawn over everything where this ray meets it, so that nothing else may take the ray. */
  covers?(origin: THREE.Vector3, direction: THREE.Vector3): boolean;
}
