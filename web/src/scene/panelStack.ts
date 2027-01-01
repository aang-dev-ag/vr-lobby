import type * as THREE from 'three';
import type { ScenePanel } from '../ui/scenePanel.ts';

/**
 * Several panels as the one the scene knows: the pointer goes to the nearest one a ray meets, and stays with
 * the one it holds something on until that is let go.
 */
export class PanelStack implements ScenePanel {
  private aimed: ScenePanel | null = null;
  private held: ScenePanel | null = null;

  /** `front`: drawn over everything, so it takes the pointer wherever a ray meets it, however near the rest is. */
  constructor(
    private readonly panels: () => readonly ScenePanel[],
    private readonly front?: ScenePanel,
    private readonly onPress?: (panel: ScenePanel) => void,
  ) {}

  private nearest(origin: THREE.Vector3, direction: THREE.Vector3, holding: boolean): { panel: ScenePanel; dist: number } | null {
    if (this.held && holding) {
      const dist = this.held.intersect(origin, direction, true);
      return dist === null ? null : { panel: this.held, dist };
    }
    const over = this.front?.intersect(origin, direction, false) ?? null;
    if (over !== null) return { panel: this.front!, dist: over };
    let best: { panel: ScenePanel; dist: number } | null = null;
    for (const panel of this.panels()) {
      const dist = panel.intersect(origin, direction, false);
      if (dist !== null && (!best || dist < best.dist)) best = { panel, dist };
    }
    return best;
  }

  /** Whether what is drawn over everything is under this ray: then nothing else may take it, a gizmo neither. */
  covers(origin: THREE.Vector3, direction: THREE.Vector3): boolean {
    return (this.front?.intersect(origin, direction, false) ?? null) !== null;
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding = false): number | null {
    return this.nearest(origin, direction, holding)?.dist ?? null;
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    const hit = this.nearest(origin, direction, this.held !== null);
    const panel = hit?.panel ?? null;
    if (this.aimed && this.aimed !== panel) this.aimed.clearAim();
    this.aimed = panel;
    return panel ? panel.aim(origin, direction) : null;
  }

  clearAim(): void {
    this.aimed?.clearAim();
    this.aimed = null;
  }

  press(): boolean {
    if (!this.aimed || !this.aimed.press()) return false;
    this.held = this.aimed;
    this.onPress?.(this.aimed);
    return true;
  }

  release(): void {
    this.held?.release();
    this.held = null;
  }

  scroll(dy: number): void {
    (this.held ?? this.aimed)?.scroll(dy);
  }
}

/**
 * Distance along the ray to `panel` where it is what the player sees there, or null. A screen that stands nearer hides
 * it and so takes the ray, except from what is drawn over everything.
 */
export function panelInSight(
  panel: ScenePanel | null,
  screens: { hitTest(origin: THREE.Vector3, direction: THREE.Vector3): { distance: number } | null },
  origin: THREE.Vector3,
  direction: THREE.Vector3,
): number | null {
  const dist = panel?.intersect(origin, direction) ?? null;
  if (dist === null || panel?.covers?.(origin, direction)) return dist;
  const screen = screens.hitTest(origin, direction);
  return screen && screen.distance < dist ? null : dist;
}
