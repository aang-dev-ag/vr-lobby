import type { Vec3Tuple } from '../../protocol/packets.ts';
import { LOBBY, PORTAL_TAG, PORTAL_TO_PREFIX, cleanRoomName, roomIdOf } from '../rooms/roomIds.ts';
import {
  AUDIO_ZONE_MAX_GAIN, AUDIO_ZONE_MAX_PRIORITY, AUDIO_ZONE_MIN_PRIORITY, AUDIO_ZONE_PROFILES, AUDIO_ZONE_TARGETS,
  type AudioZoneProfile, type AudioZoneTarget, type EntitySpec,
} from '../types.ts';

/**
 * Objects to try out: a few plain things made of ordinary entities, so that physics, grabbing and the
 * sharing with the friend are what they are for anything else in the room. `at` is the point a thing
 * stands on, the middle of its underside: what goes on a table is put at the table's height.
 *
 * Like the window components, their arguments only ever grow at the end (docs/UI-COMPONENTS.md, "Rules of the library").
 */

export const PROTOTYPE_TAG = 'proto';
export const TABLE_HEIGHT_M = 0.75;

const clamp = (n: number | undefined, or: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n === undefined || !Number.isFinite(n) ? or : n));
const colour = (c: string | undefined, or: string): string => (c && /^#[0-9a-fA-F]{6}$/.test(c) ? c.toLowerCase() : or);
const above = (at: Vec3Tuple, x: number, y: number, z: number): Vec3Tuple => [at[0] + x, at[1] + y, at[2] + z];

/** Alternating with the first, so that one block of a stack can be told from the next. */
function shade(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const part = (shift: number): string => Math.round(((n >> shift) & 255) * 0.65).toString(16).padStart(2, '0');
  return `#${part(16)}${part(8)}${part(0)}`;
}

export function ball(at: Vec3Tuple, color?: string, radius?: number): EntitySpec[] {
  const r = clamp(radius, 0.06, 0.02, 0.5);
  return [
    {
      pos: above(at, 0, r, 0),
      shape: { kind: 'sphere', size: [r] },
      material: { color: colour(color, '#ef4444'), roughness: 0.5 },
      body: { type: 'dynamic', mass: 0.3, restitution: 0.8 },
      grabbable: true,
    },
  ];
}

export function block(at: Vec3Tuple, color?: string, size?: number): EntitySpec[] {
  const s = clamp(size, 0.1, 0.02, 1);
  return [
    {
      pos: above(at, 0, s / 2, 0),
      shape: { kind: 'box', size: [s, s, s] },
      material: { color: colour(color, '#3b82f6'), roughness: 0.7 },
      body: { type: 'dynamic', mass: 0.3, friction: 0.8 },
      grabbable: true,
    },
  ];
}

export function table(at: Vec3Tuple, width?: number, color?: string): EntitySpec[] {
  const w = clamp(width, 0.8, 0.3, 2);
  const d = w * 0.65;
  const top = 0.04;
  const leg = TABLE_HEIGHT_M - top;
  const material = { color: colour(color, '#8b5a2b'), roughness: 0.8 };
  const part = (pos: Vec3Tuple, size: number[]): EntitySpec => ({ pos, shape: { kind: 'box', size }, material, body: { type: 'fixed' } });
  return [
    part(above(at, 0, TABLE_HEIGHT_M - top / 2, 0), [w, top, d]),
    ...[-1, 1].flatMap((x) => [-1, 1].map((z) => part(above(at, x * (w / 2 - 0.05), leg / 2, z * (d / 2 - 0.05)), [0.05, leg, 0.05]))),
  ];
}

export function tower(at: Vec3Tuple, blocks?: number, color?: string): EntitySpec[] {
  const n = Math.round(clamp(blocks, 5, 1, 12));
  const first = colour(color, '#f59e0b');
  const colors = [first, shade(first)];
  const size = 0.08;
  return Array.from({ length: n }, (_, i) => ({
    pos: above(at, 0, size / 2 + i * size, 0),
    shape: { kind: 'box' as const, size: [size, size, size] },
    material: { color: colors[i % 2]!, roughness: 0.7 },
    body: { type: 'dynamic' as const, mass: 0.2, friction: 0.8, restitution: 0.1 },
    grabbable: true,
  }));
}

/** In a row from left to right: push the first and they fall one after the other. */
export function dominoes(at: Vec3Tuple, count?: number, color?: string): EntitySpec[] {
  const n = Math.round(clamp(count, 10, 2, 30));
  const material = { color: colour(color, '#e2e8f0'), roughness: 0.6 };
  const step = 0.065;
  return Array.from({ length: n }, (_, i) => ({
    pos: above(at, (i - (n - 1) / 2) * step, 0.06, 0),
    shape: { kind: 'box' as const, size: [0.016, 0.12, 0.06] },
    material,
    body: { type: 'dynamic' as const, mass: 0.08, friction: 0.6 },
    grabbable: true,
  }));
}

/** Skittles in a triangle, its point towards the players (+z). */
export function pins(at: Vec3Tuple, rows?: number, color?: string): EntitySpec[] {
  const n = Math.round(clamp(rows, 3, 1, 5));
  const material = { color: colour(color, '#f8fafc'), roughness: 0.4 };
  const gap = 0.11;
  return Array.from({ length: n }, (_, row) =>
    Array.from({ length: row + 1 }, (_, i) => ({
      pos: above(at, (i - row / 2) * gap, 0.09, -row * gap),
      shape: { kind: 'cylinder' as const, size: [0.028, 0.18] },
      material,
      body: { type: 'dynamic' as const, mass: 0.12, friction: 0.6 },
      grabbable: true,
    })),
  ).flat();
}

export function lamp(at: Vec3Tuple, color?: string): EntitySpec[] {
  const glow = colour(color, '#fde68a');
  const metal = { color: '#334155', metalness: 0.6, roughness: 0.4 };
  return [
    { pos: above(at, 0, 0.012, 0), shape: { kind: 'cylinder', size: [0.07, 0.024] }, material: metal, body: { type: 'fixed' } },
    { pos: above(at, 0, 0.174, 0), shape: { kind: 'cylinder', size: [0.01, 0.3] }, material: metal },
    { pos: above(at, 0, 0.37, 0), shape: { kind: 'sphere', size: [0.06] }, material: { color: glow, emissive: glow } },
  ];
}

/** A post with words above it. */
export function sign(at: Vec3Tuple, text: string, color?: string): EntitySpec[] {
  const height = 0.9;
  return [
    {
      pos: above(at, 0, height / 2, 0),
      shape: { kind: 'cylinder', size: [0.022, height] },
      material: { color: '#475569', roughness: 0.7 },
      body: { type: 'fixed' },
      label: { text: text.slice(0, 200) || 'Sign', size: 0.08, color: colour(color, '#eaf3fc') },
    },
  ];
}

/** Upright, facing along z: a ring and a disc lie flat as they are made. */
const UPRIGHT: [number, number, number, number] = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
/** The middle of a portal above the point it stands on, and how far from it a head is inside (rooms/roomsPage.ts). */
export const PORTAL_CENTRE_M = 1.05;
export const PORTAL_RADIUS_M = 0.8;

/**
 * A ring to step through into another room, with the room's name on it. `to` is the room's name, or "Lobby";
 * a room that is not there yet is made by going. Null where the name has nothing to make a room's id of.
 */
export function portal(at: Vec3Tuple, to: string, color?: string): EntitySpec[] | null {
  const room = /^lobby$/i.test(to.trim()) ? LOBBY : roomIdOf(to);
  if (room === null) return null;
  const glow = colour(color, '#7dd3fc');
  const tags = [PORTAL_TAG, `${PORTAL_TO_PREFIX}${room}`];
  const pos = above(at, 0, PORTAL_CENTRE_M, 0);
  return [
    { pos, rot: [...UPRIGHT], shape: { kind: 'torus', size: [PORTAL_RADIUS_M, 0.05] }, material: { color: glow, emissive: glow, roughness: 0.4 }, tags },
    {
      pos,
      rot: [...UPRIGHT],
      shape: { kind: 'cylinder', size: [PORTAL_RADIUS_M - 0.05, 0.01] },
      material: { color: glow, emissive: glow, opacity: 0.3 },
      label: { text: cleanRoomName(to, room), size: 0.12, color: '#eaf3fc' },
      tags,
    },
  ];
}

/** What the frames are tagged with, so that the next one is hung beside those there are. */
export const PHOTO_TAG = 'photo';
const PHOTO_W_M = 0.4;
const FRAME_M = 0.02;

/**
 * A picture in a frame, hung in the air: `picture` is the hash of an image the room holds, `aspect` its width
 * over its height, `yaw` which way it faces in degrees (0: towards +z, where the players start).
 */
export function photo(at: Vec3Tuple, picture: string, aspect?: number, width?: number, caption?: string, color?: string, yaw?: number): EntitySpec[] {
  const ratio = clamp(aspect, 4 / 3, 0.2, 5);
  const w = clamp(width, PHOTO_W_M, 0.1, 2);
  const h = w / ratio;
  const turn = (clamp(yaw, 0, -360, 360) * Math.PI) / 180;
  const rot: [number, number, number, number] = [0, Math.sin(turn / 2), 0, Math.cos(turn / 2)];
  /** In front of the backing, along the way it faces. */
  const out = (d: number): Vec3Tuple => above(at, Math.sin(turn) * d, h / 2 + FRAME_M, Math.cos(turn) * d);
  const words = caption?.trim().slice(0, 120);
  return [
    {
      pos: out(0),
      rot,
      shape: { kind: 'box', size: [w + 2 * FRAME_M, h + 2 * FRAME_M, 0.02] },
      material: { color: colour(color, '#1f2937'), roughness: 0.6 },
      ...(words ? { label: { text: words, size: 0.035, color: '#eaf3fc' } } : {}),
      tags: [PHOTO_TAG],
    },
    { pos: out(0.013), rot, shape: { kind: 'box', size: [w, h, 0.006] }, material: { texture: picture, roughness: 1 }, tags: [PHOTO_TAG] },
  ];
}

export const AUDIO_ZONE_TAG = 'audio-zone';
const ZONE_COLORS: Readonly<Record<AudioZoneProfile, string>> = {
  normal: '#94a3b8',
  muffled: '#6366f1',
  reverb: '#38bdf8',
  cathedral: '#a78bfa',
  underwater: '#06b6d4',
  echo: '#f59e0b',
  radio: '#22c55e',
  bright: '#fde047',
};
const isZoneProfile = (value: string): value is AudioZoneProfile => (AUDIO_ZONE_PROFILES as readonly string[]).includes(value);
const isZoneTarget = (value: string): value is AudioZoneTarget => (AUDIO_ZONE_TARGETS as readonly string[]).includes(value);

/**
 * A standing audio zone with a translucent region and a floor marker. Accepts `'quiet'` and `'mute'`/`'silent'`
 * shorthands as `profile`; unknown profile strings fall back to `'normal'`.
 */
export function audioZone(
  at: Vec3Tuple,
  profile?: string,
  gain?: number,
  radius?: number,
  height?: number,
  label?: string,
  color?: string,
  shape?: string,
  priority?: number,
  targets?: readonly string[],
  muteMic?: boolean,
): EntitySpec[] {
  const key = (profile ?? 'normal').trim().toLowerCase();
  let resolvedProfile: AudioZoneProfile = 'normal';
  let defaultGain = 1;
  let defaultColor = ZONE_COLORS.normal;
  if (key === 'quiet') {
    resolvedProfile = 'muffled';
    defaultGain = 0.2;
    defaultColor = ZONE_COLORS.muffled;
  } else if (key === 'mute' || key === 'silent') {
    resolvedProfile = 'muffled';
    defaultGain = 0;
    defaultColor = '#64748b';
  } else if (isZoneProfile(key)) {
    resolvedProfile = key;
    defaultColor = ZONE_COLORS[key];
  }
  const r = clamp(radius, 1.2, 0.2, 10);
  const h = clamp(height, 2.4, 0.4, 10);
  const glow = colour(color, defaultColor);
  const kind = shape === 'box' || shape === 'sphere' ? shape : 'cylinder';
  const validTargets = targets?.filter(isZoneTarget);
  const prio = priority !== undefined && Number.isFinite(priority) ? Math.round(clamp(priority, 0, AUDIO_ZONE_MIN_PRIORITY, AUDIO_ZONE_MAX_PRIORITY)) : 0;
  const words = label?.trim().slice(0, 200);
  const volumeShape = kind === 'box' ? { kind: 'box' as const, size: [r * 2, h, r * 2] } : kind === 'sphere' ? { kind: 'sphere' as const, size: [r] } : { kind: 'cylinder' as const, size: [r, h] };
  const volumeY = kind === 'sphere' ? r : h / 2;
  const marker: EntitySpec =
    kind === 'box'
      ? { pos: above(at, 0, 0.01, 0), shape: { kind: 'box', size: [r * 2, 0.02, r * 2] }, material: { color: glow, emissive: glow, opacity: 0.45 }, tags: [AUDIO_ZONE_TAG] }
      : { pos: above(at, 0, 0.015, 0), shape: { kind: 'torus', size: [r, 0.018] }, material: { color: glow, emissive: glow, opacity: 0.65 }, tags: [AUDIO_ZONE_TAG] };
  return [
    {
      pos: above(at, 0, volumeY, 0),
      shape: volumeShape,
      material: { color: glow, emissive: glow, opacity: 0.14, roughness: 0.4 },
      audio_zone: {
        profile: resolvedProfile,
        gain: clamp(gain, defaultGain, 0, AUDIO_ZONE_MAX_GAIN),
        ...(prio !== 0 ? { priority: prio } : {}),
        ...(validTargets && validTargets.length > 0 ? { targets: validTargets } : {}),
        ...(muteMic !== undefined ? { mute_mic: muteMic } : {}),
      },
      ...(words ? { label: { text: words, size: 0.08, color: '#eaf3fc' } } : {}),
      tags: [AUDIO_ZONE_TAG],
    },
    marker,
  ];
}
