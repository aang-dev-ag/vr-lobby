/**
 * How the player comes up to an agent's body and touches it (docs/EMBODIED-AGENTS.md §3b): near one, its gizmo stands
 * over it, and a fingertip or a controller's tip put into its sign opens its menu. Knows nothing of the scene.
 */

/** From the player's head, on the floor plan: the gizmo comes, and goes again only further off, so it does not flicker. */
export const NEAR_M = 1.8;
export const FAR_M = 2.2;
/** A tip this near the middle of the sign touches it; it has to get this much further off before it can again. */
export const TOUCH_M = 0.08;
export const LET_GO_M = 0.14;

export interface TouchableBody {
  id: string;
  /** Where its sign is, shown or not. */
  sign: readonly [number, number, number];
  /** Its agent waits for an answer: its gizmo shows from across the room. */
  asking: boolean;
}

type Point = { x: number; y: number; z: number };

export class BodyTouch {
  private readonly near = new Set<string>();
  /** For each tip, the body whose sign it is in. */
  private readonly inside: Array<string | null> = [null, null];

  /**
   * Once a frame. `tips`: what the player can touch with, by hand; null for one that is not tracked. `shown`: the
   * bodies whose gizmo stands. `pressed`: those touched just now, once for each touch.
   */
  update(head: Point, bodies: readonly TouchableBody[], tips: ReadonlyArray<Point | null>): { shown: Set<string>; pressed: string[] } {
    const shown = new Set<string>();
    for (const body of bodies) {
      const dist = Math.hypot(body.sign[0] - head.x, body.sign[2] - head.z);
      if (dist <= NEAR_M) this.near.add(body.id);
      else if (dist > FAR_M) this.near.delete(body.id);
      if (body.asking || this.near.has(body.id)) shown.add(body.id);
    }
    for (const id of this.near) if (!bodies.some((b) => b.id === id)) this.near.delete(id);

    const pressed: string[] = [];
    tips.forEach((tip, hand) => {
      const from = (id: string): number => {
        const b = bodies.find((x) => x.id === id);
        return b && tip && shown.has(id) ? Math.hypot(tip.x - b.sign[0], tip.y - b.sign[1], tip.z - b.sign[2]) : Infinity;
      };
      const held = this.inside[hand];
      if (held !== null && held !== undefined) {
        if (from(held) < LET_GO_M) return;
        this.inside[hand] = null;
      }
      const hit = bodies.find((b) => from(b.id) <= TOUCH_M);
      if (!hit) return;
      this.inside[hand] = hit.id;
      // Both hands in one sign are one touch.
      if (this.inside[1 - hand] !== hit.id) pressed.push(hit.id);
    });
    return { shown, pressed };
  }
}
