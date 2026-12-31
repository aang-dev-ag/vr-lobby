import * as THREE from 'three';
import { defaultMeasure, fontString } from './fonts.ts';
import { LAYERS } from './layers.ts';
import { Surface } from './surface.ts';
import { PALETTE, SPACE, TYPE, WINDOW_M, WINDOW_PX, type Font } from './theme.ts';

/**
 * A short thing in view that follows the head: a rounded box with a few lines, drawn through whatever
 * stands in between, that fades as it goes. Captions, the talk strip and notices are each one. Where they
 * sit is decided here, so that they never lie over each other: each keeps above the ones ranked under it.
 */

const tanDeg = (deg: number): number => Math.tan(THREE.MathUtils.degToRad(deg));

/**
 * `distance` from the head, level; the middle of it `below` eye level. `metres` per logical pixel.
 * `rank`: it moves up, out of the way of what is shown with a lower one.
 */
export const HUD_SLOTS = {
  /** That the player is being listened to. */
  talk: { name: 'agent-talk', rank: 0, distance: 0.9, below: 0.9 * tanDeg(33.4), layer: LAYERS.hud, metres: 0.32 / 512 },
  /** A short message of the page. */
  notice: { name: 'ui-notices', rank: 1, distance: 1.1, below: 1.1 * tanDeg(23), layer: LAYERS.hud, metres: WINDOW_M / WINDOW_PX },
  /** What an agent says: longer to read, so further, nearer eye level, and with letters 36 mm high. */
  caption: { name: 'agent-caption', rank: 2, distance: 1.2, below: 0.22, layer: LAYERS.caption, metres: 0.036 / TYPE.body.size },
} as const;

export type HudKind = keyof typeof HUD_SLOTS;

/** Inside the box, beside the words. */
export const HUD_PAD = 28;
/** Over how long the last of it fades away. */
export const HUD_FADE_MS = 500;
const FOLLOW_RATE = 6;
/** Between the upper edge of something and what stands above it. */
const CLEAR_M = 0.05;
/** How much a bar grows from silence to full, in pixels. */
const METER_REACH = 37;
/** How high each bar of a level meter goes, from the left. */
const BARS = [0.55, 0.8, 1, 0.8, 0.55];

/** Drawn left of the words, around `midY`. `width`: how far it pushes them to the right. */
export interface HudLead {
  width: number;
  draw: (ctx: CanvasRenderingContext2D, midY: number) => void;
}

/** A level meter, `level` 0..1. */
export function meterLead(level: number, color: string): HudLead {
  return {
    width: 72,
    draw: (ctx, midY) => {
      ctx.fillStyle = color;
      BARS.forEach((reach, i) => {
        const h = 7 + level * reach * METER_REACH;
        ctx.beginPath();
        ctx.roundRect(HUD_PAD + i * 11, midY - h / 2, 7, h, 3.5);
        ctx.fill();
      });
    },
  };
}

/** What one shows, in logical pixels. The lines are already broken (ui/text.ts). */
export interface HudCard {
  lines: readonly string[];
  font: Font;
  color?: string;
  /** Words in the middle instead of from the left. */
  center?: boolean;
  lead?: HudLead | undefined;
  /** Of the box; without them it is as large as the words need. */
  width?: number;
  height?: number;
  /** Height of the canvas, with the box in its middle: for a box that changes height often and keeps its texture. */
  frame?: number;
}

/** Something in the room that must not be lain over. */
export interface HudObstacle {
  /** The middle of it. */
  position: { x: number; z: number };
  /** Its width, and the height of its upper edge. */
  width: number;
  top: number;
}

/**
 * How high the middle of an item has to be so that `head` sees it above `obstacle`; `usual` where the obstacle
 * is out of its way. `x`,`z` is where the item stands, `width` and `height` are its size.
 */
export function clearHeight(
  usual: number,
  item: { x: number; z: number; width: number; height: number },
  head: { x: number; y: number; z: number },
  obstacle: HudObstacle | null,
): number {
  if (!obstacle) return usual;
  const cx = item.x - head.x;
  const cz = item.z - head.z;
  const px = obstacle.position.x - head.x;
  const pz = obstacle.position.z - head.z;
  const itemDist = Math.hypot(cx, cz);
  const obstacleDist = Math.max(0.1, Math.hypot(px, pz));
  const apart = Math.abs(Math.atan2(cx * pz - cz * px, cx * px + cz * pz));
  if (apart > Math.atan(item.width / 2 / itemDist) + Math.atan(obstacle.width / 2 / obstacleDist)) return usual;
  // The obstacle's edge as seen from the head, carried over to where the item stands.
  const edge = head.y + ((obstacle.top - head.y) * itemDist) / obstacleDist;
  return Math.max(usual, edge + CLEAR_M + item.height / 2);
}

/** All there are, to keep each other clear. */
const panels: HudPanel[] = [];

export class HudPanel {
  readonly group = new THREE.Group();
  private readonly slot: (typeof HUD_SLOTS)[HudKind];
  private surface: Surface | null = null;
  /** Size of the box in metres. */
  private width = 0;
  private height = 0;
  /** Where the head was when it was last placed. */
  private readonly head = new THREE.Vector3();
  private readonly target = new THREE.Vector3();
  private readonly item = { x: 0, z: 0, width: 0, height: 0 };
  private readonly inTheWay: HudObstacle;

  /** `density`: canvas pixels for a logical one. */
  constructor(
    kind: HudKind,
    private density = 1,
  ) {
    this.slot = HUD_SLOTS[kind];
    this.group.name = this.slot.name;
    this.group.userData.passing = true;
    this.group.visible = false;
    this.inTheWay = { position: this.group.position, width: 0, top: 0 };
    panels.push(this);
  }

  setDensity(density: number): void {
    this.density = density;
  }

  get visible(): boolean {
    return this.group.visible;
  }

  /** Call when what it shows has changed; `key` says what that is. False when there is no canvas to draw on. */
  paint(key: string, card: HudCard): boolean {
    this.surface ??= this.build();
    const { lines, font, lead } = card;
    const measure = defaultMeasure();
    const leadWidth = lead?.width ?? 0;
    const w = card.width ?? Math.ceil(Math.max(...lines.map((s) => measure(s, font)))) + leadWidth + HUD_PAD * 2;
    const h = card.height ?? lines.length * font.line + HUD_PAD * 1.4;
    const frame = card.frame ?? h;
    const d = this.density;
    const painted = this.surface.paint(key, w * d, frame * d, (ctx) => {
      ctx.save();
      ctx.scale(d, d);
      ctx.fillStyle = PALETTE.panel;
      ctx.beginPath();
      ctx.roundRect(0, (frame - h) / 2, w, h, SPACE.panelRadius);
      ctx.fill();
      lead?.draw(ctx, frame / 2);
      ctx.font = fontString(font);
      ctx.textAlign = card.center ? 'center' : 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = card.color ?? PALETTE.ink;
      const x = card.center ? (w + leadWidth) / 2 : HUD_PAD + leadWidth;
      lines.forEach((s, i) => ctx.fillText(s, x, frame / 2 + (i - (lines.length - 1) / 2) * font.line));
      ctx.restore();
    });
    if (painted) {
      this.width = w * this.slot.metres;
      this.height = h * this.slot.metres;
      this.surface.resize(this.width, frame * this.slot.metres);
    }
    return this.surface.picture !== null;
  }

  /**
   * Once a frame for one that comes along with the head; the first frame puts it in place. `forward` may look
   * up or down: it stays at its height. `leftMs`: how much longer it is there.
   */
  follow(head: THREE.Vector3, forward: THREE.Vector3, dtSec: number, leftMs: number, obstacle: HudObstacle | null = null): void {
    const appearing = !this.group.visible;
    const { distance, below } = this.slot;
    const flat = Math.hypot(forward.x, forward.z);
    const x = flat > 1e-3 ? forward.x / flat : 0;
    const z = flat > 1e-3 ? forward.z / flat : -1;
    this.head.copy(head);
    this.target.set(head.x + x * distance, head.y - below, head.z + z * distance);
    this.target.y = this.clearOf(this.target, obstacle);
    this.group.position.lerp(this.target, appearing ? 1 : 1 - Math.exp(-FOLLOW_RATE * dtSec));
    this.settle(leftMs);
  }

  /** Once a frame for one that stays where it appeared, so that it can be looked away from. It only moves up, out of the way. */
  stay(leftMs: number, obstacle: HudObstacle | null = null): void {
    this.group.position.y = this.clearOf(this.group.position, obstacle);
    this.settle(leftMs);
  }

  hide(): void {
    this.group.visible = false;
  }

  /** Hides it and gives back its texture. */
  release(): void {
    this.hide();
    this.surface?.dispose();
    this.surface = null;
  }

  /** What one ranked above it has to keep clear of. */
  get obstacle(): HudObstacle {
    this.inTheWay.width = this.width;
    this.inTheWay.top = this.group.position.y + this.height / 2;
    return this.inTheWay;
  }

  dispose(): void {
    this.release();
    this.group.removeFromParent();
    const at = panels.indexOf(this);
    if (at >= 0) panels.splice(at, 1);
  }

  private settle(leftMs: number): void {
    if (!this.surface) return;
    this.group.lookAt(this.head);
    this.surface.setOpacity(Math.min(1, leftMs / HUD_FADE_MS));
    this.group.visible = true;
  }

  /** The height at which it lies over nothing under it, `at.y` or higher. */
  private clearOf(at: THREE.Vector3, obstacle: HudObstacle | null): number {
    const item = this.item;
    item.x = at.x;
    item.z = at.z;
    item.width = this.width;
    item.height = this.height;
    let y = clearHeight(at.y, item, this.head, obstacle);
    for (const other of panels) {
      if (other.slot.rank >= this.slot.rank || !other.group.visible) continue;
      y = Math.max(y, clearHeight(at.y, item, this.head, other.obstacle));
    }
    return y;
  }

  private build(): Surface {
    const surface = new Surface({ overlay: this.slot.layer });
    this.group.add(surface.mesh);
    return surface;
  }
}
