/**
 * Showing elements of the room to the friend. An element says what it looks like and where it stands, and
 * whether its player shares it; the friend gets it as one more screen that stands in the same spot. They
 * see it and can point at it; only its owner presses it.
 */
import type * as THREE from 'three';
import type { Placement } from '../protocol/packets.ts';
import { roundRect, type Ctx2D } from './draw.ts';
import { fontString } from './fonts.ts';
import { Mirror, type Picture } from './mirror.ts';
import { PALETTE, SPACE, TYPE } from './theme.ts';

export interface Shareable {
  readonly title: string;
  /** Its player asked for the friend to see it. Never the doing of an agent or a program. */
  readonly shared: boolean;
  /** Changes when the picture does. */
  readonly paints: number;
  /** Null until it was painted. */
  picture(): Picture | null;
  /** Where it stands; `size` is its width in metres. */
  placement(): Placement;
}

/** One element as the screen the friend is sent. */
export interface SharedElement {
  id: string;
  track: MediaStreamTrack;
  forwarded: false;
  label: string;
  width: number;
  height: number;
  placement: Placement;
}

/** The friend's page hears of moves at most this often. */
const TELL_MS = 100;

type MirrorOf = (picture: Picture) => Pick<Mirror, 'track' | 'width' | 'height' | 'refresh' | 'dispose'> | null;

interface Entry {
  id: string;
  mirror: NonNullable<ReturnType<MirrorOf>>;
  paints: number;
}

export class SharedElements {
  private readonly entries = new Map<Shareable, Entry>();
  private list: SharedElement[] = [];
  private told = '';
  private toldMs = -Infinity;
  private made = 0;

  constructor(
    private readonly elements: () => Iterable<Shareable>,
    /** Whether a friend is there to see them. */
    private readonly watched: () => boolean = () => true,
    private readonly mirrorOf: MirrorOf = (picture) => Mirror.of(picture),
  ) {}

  /** What the friend is to see now. */
  get screens(): readonly SharedElement[] {
    return this.list;
  }

  /** Call once a frame. True when the friend is to be told: something was shared, moved, resized or taken back. */
  update(nowMs: number): boolean {
    const list: SharedElement[] = [];
    const kept = new Set<Shareable>();
    for (const element of this.elements()) {
      const picture = element.shared ? element.picture() : null;
      if (!picture) continue;
      let entry = this.entries.get(element);
      if (!entry) {
        const mirror = this.mirrorOf(picture);
        if (!mirror) continue;
        // The wire allows 40 characters of `A-Za-z0-9_-`.
        entry = { id: `w-ui${++this.made}`, mirror, paints: -1 };
        this.entries.set(element, entry);
      }
      entry.mirror.refresh(picture, entry.paints !== element.paints, nowMs, this.watched());
      entry.paints = element.paints;
      kept.add(element);
      const { track, width, height } = entry.mirror;
      list.push({ id: entry.id, track, forwarded: false, label: element.title.slice(0, 128), width, height, placement: element.placement() });
    }
    for (const [element, entry] of this.entries) {
      if (kept.has(element)) continue;
      entry.mirror.dispose();
      this.entries.delete(element);
    }
    this.list = list;
    const now = JSON.stringify(list.map(({ id, label, width, height, placement }) => [id, label, width, height, placement]));
    const before = this.told || '[]';
    const sameOnes = list.length === (JSON.parse(before) as unknown[]).length;
    if (now === before || (sameOnes && nowMs - this.toldMs < TELL_MS)) return false;
    this.told = now;
    this.toldMs = nowMs;
    return true;
  }

  /** Puts a dot where the friend points on the screen `id`; false when it is none of these. */
  placeDot(dot: THREE.Object3D, id: string, u: number, v: number): boolean {
    const shown = this.list.find((s) => s.id === id);
    if (!shown) return false;
    const { pos, yaw, pitch, size } = shown.placement;
    const x = (u - 0.5) * size;
    const y = (0.5 - v) * size * (shown.height / shown.width);
    const z = 0.015;
    // Turned as a screen is: first tilted, then turned.
    const up = y * Math.cos(pitch) - z * Math.sin(pitch);
    const out = y * Math.sin(pitch) + z * Math.cos(pitch);
    dot.position.set(pos[0] + x * Math.cos(yaw) + out * Math.sin(yaw), pos[1] + up, pos[2] - x * Math.sin(yaw) + out * Math.cos(yaw));
    return true;
  }

  dispose(): void {
    for (const entry of this.entries.values()) entry.mirror.dispose();
    this.entries.clear();
    this.list = [];
  }
}

/** The size of the switch in a frame's bar. */
export const SHARE_SWITCH_PX = { w: 210, h: 84 } as const;

/** The switch every shareable element has: who sees it, and pressing changes that. */
export function drawShareSwitch(ctx: Ctx2D, x: number, y: number, shared: boolean, over: boolean): void {
  roundRect(ctx, x, y, SHARE_SWITCH_PX.w, SHARE_SWITCH_PX.h, SPACE.radius);
  ctx.fillStyle = shared ? PALETTE.accent : PALETTE.button;
  ctx.fill();
  ctx.strokeStyle = over ? PALETTE.ink : PALETTE.line;
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.font = fontString(TYPE.label);
  ctx.fillStyle = shared ? PALETTE.panel : PALETTE.ink;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(shared ? 'Shared' : 'Private', x + SHARE_SWITCH_PX.w / 2, y + SHARE_SWITCH_PX.h / 2);
  ctx.textAlign = 'left';
}
