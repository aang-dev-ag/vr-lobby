/**
 * Where screens stand in the room. Pure math: a placement is what one player moves, what is remembered
 * between visits and what the friend is sent, so both see each screen in the same spot.
 */
import type { Placement } from '../protocol/packets.ts';

export type { Placement };

export const DEFAULT_SIZE_M = 1.92;
export const MIN_SIZE_M = 0.4;
export const MAX_SIZE_M = 6;
/** Screens stay within this of the room's middle, so none can be lost. */
export const ROOM_LIMIT_M = 9;
export const HEIGHT_LIMIT_M: readonly [number, number] = [0.1, 5];
/** Screens a player can have at once; the protocol carries no more. */
export const MAX_SCREENS = 16;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export function clampPlacement(p: Placement): Placement {
  return {
    pos: [
      clamp(p.pos[0], -ROOM_LIMIT_M, ROOM_LIMIT_M),
      clamp(p.pos[1], HEIGHT_LIMIT_M[0], HEIGHT_LIMIT_M[1]),
      clamp(p.pos[2], -ROOM_LIMIT_M, ROOM_LIMIT_M),
    ],
    yaw: Number.isFinite(p.yaw)
      ? Math.abs(p.yaw) <= Math.PI
        ? p.yaw
        : Math.atan2(Math.sin(p.yaw), Math.cos(p.yaw))
      : 0,
    pitch: clamp(p.pitch, -1.3, 1.3),
    size: clamp(p.size, MIN_SIZE_M, MAX_SIZE_M),
  };
}

/** The point screens beyond the first are arranged around: between the two seats. */
const HUB_Z = 1.5;

/**
 * Where a screen stands until its owner moves it. `side` is -1 for the left (the host's) and 1 for the
 * right (the guest's); `index` counts that player's screens. The first is where the one screen always
 * was; the next goes above it, and further pairs go round towards that side.
 */
export function defaultPlacement(side: -1 | 1, index: number, conversational: boolean, eyeHeight: number): Placement {
  const x = side * (conversational ? 1.25 : 1.05);
  const z = conversational ? -0.55 : -0.35;
  const y = eyeHeight + (conversational ? 0.04 : 0);
  const column = Math.floor(index / 2);
  const above = index % 2 === 1;
  const up = above ? { y: y + 1.26, pitch: 0.32 } : { y, pitch: 0 };
  if (column === 0) {
    return { pos: [x, up.y, z], yaw: -side * (conversational ? 0.36 : 0.14), pitch: up.pitch, size: DEFAULT_SIZE_M };
  }
  const radius = Math.hypot(x, z - HUB_Z);
  const angle = Math.atan2(x, HUB_Z - z) + side * column * 0.82;
  return clampPlacement({
    pos: [radius * Math.sin(angle), up.y, HUB_Z - radius * Math.cos(angle)],
    yaw: -angle,
    pitch: up.pitch,
    size: DEFAULT_SIZE_M,
  });
}

/** Turns a screen at `pos` to face a head at `head`. */
export function facing(pos: readonly number[], head: readonly number[]): { yaw: number; pitch: number } {
  const dx = head[0] - pos[0];
  const dy = head[1] - pos[1];
  const dz = head[2] - pos[2];
  return { yaw: Math.atan2(dx, dz), pitch: clamp(-Math.atan2(dy, Math.hypot(dx, dz)), -1.3, 1.3) };
}

/** One press of a tilt button. */
export const TILT_STEP_RAD = Math.PI / 24;
/** Room under a screen for the strip that says whether it takes clicks. */
const FLOOR_GAP_M = 0.2;

/**
 * A screen `heightM` tall tilted one step, `up` to face more upwards. It turns about its bottom edge, and
 * lands on whole steps, so upright is always reachable.
 */
export function tilted(p: Placement, up: boolean, heightM: number): Placement {
  const pitch = clamp((Math.round(p.pitch / TILT_STEP_RAD) + (up ? -1 : 1)) * TILT_STEP_RAD, -1.3, 1.3);
  // How far the middle is from the bottom edge: upwards, and towards the screen's front.
  const rise = (heightM / 2) * (Math.cos(pitch) - Math.cos(p.pitch));
  const lean = (heightM / 2) * (Math.sin(pitch) - Math.sin(p.pitch));
  const pos: Placement['pos'] = [p.pos[0] + lean * Math.sin(p.yaw), p.pos[1] + rise, p.pos[2] + lean * Math.cos(p.yaw)];
  return clampPlacement({ ...p, pos, pitch });
}

/** Lifts a screen so that what is under it stays out of the floor. */
export function aboveFloor(p: Placement, heightM: number): Placement {
  const lowest = (heightM / 2) * Math.cos(p.pitch) + FLOOR_GAP_M;
  return p.pos[1] >= lowest ? p : clampPlacement({ ...p, pos: [p.pos[0], lowest, p.pos[2]] });
}

/** The width a picture of shape `aspect` (width / height) gets when its corner is dragged to (x, y) from its centre. */
export function resizedWidth(x: number, y: number, aspect: number): number {
  return clamp(2 * Math.max(Math.abs(x), Math.abs(y) * aspect), MIN_SIZE_M, MAX_SIZE_M);
}

export function isPlacement(value: unknown): value is Placement {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  const finite = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100;
  return Array.isArray(p.pos) && p.pos.length === 3 && p.pos.every(finite) && finite(p.yaw) && finite(p.pitch) && finite(p.size);
}

/** What is remembered of one screen between visits, by its id. */
export interface ScreenPrefs {
  shared: boolean;
  /** Null until it was moved or resized: it stands in its default place. */
  placement: Placement | null;
}

export const DEFAULT_PREFS: ScreenPrefs = { shared: true, placement: null };

export function readScreenPrefs(stored: string): Map<string, ScreenPrefs> {
  const prefs = new Map<string, ScreenPrefs>();
  try {
    const raw: unknown = JSON.parse(stored);
    if (!raw || typeof raw !== 'object') return prefs;
    for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
      const e = entry as { shared?: unknown; placement?: unknown } | null;
      if (!e) continue;
      prefs.set(id, { shared: e.shared !== false, placement: isPlacement(e.placement) ? clampPlacement(e.placement) : null });
    }
  } catch {
    // nothing stored, or not by this build
  }
  return prefs;
}

export function writeScreenPrefs(prefs: ReadonlyMap<string, ScreenPrefs>): string {
  return JSON.stringify(Object.fromEntries(prefs));
}
