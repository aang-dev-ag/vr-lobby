/**
 * Showing elements of the room to the friend. An element says what it looks like and where it stands, and
 * whether the friend sees it; the friend gets it as one more screen that stands in the same spot. They see it,
 * point at it and use it as its owner does (`guest`).
 */
import type * as THREE from 'three';
import type { Placement } from '../protocol/controlMessages.ts';
import type { GuestInput } from './guest.ts';
import { Mirror, type Picture } from './mirror.ts';

export interface Shareable {
  readonly title: string;
  /** The friend sees it. What games and agents put into the room is from the start, until its player turns that off. */
  readonly shared: boolean;
  /** Changes when the picture does. */
  readonly paints: number;
  /** Null until it was painted. */
  picture(): Picture | null;
  /** Where it stands; `size` is its width in metres. */
  placement(): Placement;
  /** It turns to each viewer: to the friend where they stand. */
  readonly turns?: boolean;
  /** The friend uses it. Absent: they only see it. */
  guest?(input: GuestInput): void;
}

/** One element as the screen the friend is sent. */
export interface SharedElement {
  id: string;
  track: MediaStreamTrack;
  forwarded: false;
  mirrored: true;
  label: string;
  width: number;
  height: number;
  placement: Placement;
  /** The friend can press it and type in it. */
  usable?: true;
  /** It turns to whoever looks at it. */
  turns?: true;
}

/** The friend's page hears of moves at most this often. */
const TELL_MS = 100;
/** Of one that turns to each viewer, a turn is told in steps of this. */
const TURN_TOLD_RAD = 0.4;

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
  private toldCount = 0;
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
    // Most of the time nothing is shared, nor was.
    if (this.entries.size === 0 && this.told === '' && !this.anyShared()) return false;
    const list: SharedElement[] = [];
    const kept = new Set<Shareable>();
    for (const element of this.elements()) {
      const picture = element.shared ? element.picture() : null;
      if (!picture) continue;
      let entry = this.entries.get(element);
      if (!entry) {
        // Nobody to see it: no copy is made, which would cost a canvas and a capture for each window.
        if (!this.watched()) continue;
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
      list.push({ id: entry.id, track, forwarded: false, mirrored: true, label: element.title.slice(0, 128), width, height, placement: element.placement(), ...(element.guest ? { usable: true as const } : {}), ...(element.turns ? { turns: true as const } : {}) });
    }
    for (const [element, entry] of this.entries) {
      if (kept.has(element)) continue;
      element.guest?.({ kind: 'cancel' });
      entry.mirror.dispose();
      this.entries.delete(element);
    }
    this.list = list;
    let now = '';
    for (const { id, label, width, height, placement, turns } of list) {
      const { pos, size } = placement;
      // One that turns to each does so on the friend's page itself. A page from before that turns it when it is told.
      const [yaw, pitch] = [placement.yaw, placement.pitch].map((angle) => (turns ? `~${Math.round(angle / TURN_TOLD_RAD)}` : angle));
      // The label comes last but one and its length is said, so that nothing in it reads as a field.
      now += `${id},${width},${height},${pos[0]},${pos[1]},${pos[2]},${yaw},${pitch},${size},${label.length}:${label};`;
    }
    if (now === this.told || (list.length === this.toldCount && nowMs - this.toldMs < TELL_MS)) return false;
    this.told = now;
    this.toldCount = list.length;
    this.toldMs = nowMs;
    return true;
  }

  private anyShared(): boolean {
    for (const element of this.elements()) if (element.shared) return true;
    return false;
  }

  /** The friend uses the screen `id`: only an element that is shared now is reached. */
  guest(id: string, input: GuestInput): boolean {
    for (const [element, entry] of this.entries) {
      if (entry.id !== id) continue;
      if (!element.shared || !element.guest) return false;
      element.guest(input);
      return true;
    }
    return false;
  }

  /** Whether the friend is shown the screen `id` now, and may use it. */
  usable(id: string): boolean {
    for (const [element, entry] of this.entries) if (entry.id === id) return element.shared && element.guest !== undefined;
    return false;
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
