/**
 * How the player comes up to an agent's body and touches it (docs/EMBODIED-AGENTS.md §3b): near one, a talk icon is
 * shown over it, and a fingertip or a controller's tip put into the icon presses it. Knows nothing of the scene.
 */

/** From the player's head, on the floor plan: the icon comes, and goes again only further off, so it does not flicker. */
export const NEAR_M = 1.8;
export const FAR_M = 2.2;
/** A tip this near the middle of the icon touches it; it has to get this much further off before it can again. */
export const TOUCH_M = 0.08;
export const LET_GO_M = 0.14;

/** `talk`: press to open its conversation. `open`: it is open, press to put it away. `asks`: it waits for an answer. */
export type IconKind = 'talk' | 'open' | 'asks';

export interface TouchableBody {
  id: string;
  /** Where its icon is, shown or not. */
  icon: readonly [number, number, number];
  asking: boolean;
  open: boolean;
}

type Point = { x: number; y: number; z: number };

export class BodyTouch {
  private readonly near = new Set<string>();
  /** For each tip, the body whose icon it is in. */
  private readonly inside: Array<string | null> = [null, null];

  /**
   * Once a frame. `tips`: what the player can touch with, by hand; null for one that is not tracked. `pressed`:
   * the bodies touched just now, once for each touch.
   */
  update(head: Point, bodies: readonly TouchableBody[], tips: ReadonlyArray<Point | null>): { icons: Map<string, IconKind>; pressed: string[] } {
    const icons = new Map<string, IconKind>();
    for (const body of bodies) {
      const dist = Math.hypot(body.icon[0] - head.x, body.icon[2] - head.z);
      if (dist <= NEAR_M) this.near.add(body.id);
      else if (dist > FAR_M) this.near.delete(body.id);
      // One that asks is worth seeing from across the room.
      if (body.asking) icons.set(body.id, 'asks');
      else if (this.near.has(body.id)) icons.set(body.id, body.open ? 'open' : 'talk');
    }
    for (const id of this.near) if (!bodies.some((b) => b.id === id)) this.near.delete(id);

    const pressed: string[] = [];
    tips.forEach((tip, hand) => {
      const from = (id: string): number => {
        const b = bodies.find((x) => x.id === id);
        return b && tip && icons.has(id) ? Math.hypot(tip.x - b.icon[0], tip.y - b.icon[1], tip.z - b.icon[2]) : Infinity;
      };
      const held = this.inside[hand];
      if (held !== null && held !== undefined) {
        if (from(held) < LET_GO_M) return;
        this.inside[hand] = null;
      }
      const hit = bodies.find((b) => from(b.id) <= TOUCH_M);
      if (!hit) return;
      this.inside[hand] = hit.id;
      // Both hands in one icon are one touch.
      if (this.inside[1 - hand] !== hit.id) pressed.push(hit.id);
    });
    return { icons, pressed };
  }
}
